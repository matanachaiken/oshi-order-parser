import express from 'express';
import { GoogleGenAI } from '@google/genai';
import { google } from 'googleapis';
import cron from 'node-cron';
import { startGmailWatch } from './gmail-watch.js';
import 'dotenv/config';

const app = express();
app.use(express.json());
const genai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const auth = new google.auth.GoogleAuth({
  keyFile: './credentials.json',
  scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
  clientOptions: {
    subject: 'shippingrequests@oshi.com'
  }
});

let lastHistoryId = process.env.GMAIL_HISTORY_ID ?? null;

// Monday.com webhook verification
app.get('/webhook/order', (req, res) => {
  res.json({ challenge: req.query.challenge });
});

// Monday.com webhook (kept for manual testing)
app.post('/webhook/order', async (req, res) => {
  res.sendStatus(200);

  const event     = req.body.event;
  const itemId    = event?.pulseId;
  const orderBody = event?.columnValues?.order_details?.value;

  if (!itemId || !orderBody) return;

  console.log('New order received via Monday:', orderBody);

  try {
    const parsed = await parseOrder(orderBody);
    console.log('Parsed:', parsed);

    if (parsed.confidence === 'low') {
      console.log('Low confidence — skipping auto-fill');
      return;
    }

    if (!parsed.product || !parsed.quantity) {
      console.log('No product or quantity found — skipping');
      return;
    }

    await updateMondayItem(itemId, parsed);
    console.log('Monday item updated successfully');
  } catch (err) {
    console.error('Error:', err.message);
  }
});

// Gmail push notification handler
app.post('/webhook/email', async (req, res) => {
  res.sendStatus(200);

  try {
    const data = JSON.parse(
      Buffer.from(req.body.message.data, 'base64').toString()
    );

    console.log('Gmail notification received for:', data.emailAddress);

    const emailBody = await fetchLatestEmail(data.historyId);
    if (!emailBody) {
      console.log('No new messages found');
      return;
    }

    console.log('New email received:', emailBody.text);

    const parsed = await parseOrder(emailBody.text);
    console.log('Parsed:', parsed);

    if (parsed.confidence === 'low') {
      console.log('Low confidence — skipping');
      return;
    }

    if (!parsed.product || !parsed.quantity) {
      console.log('No product or quantity found — skipping');
      return;
    }

    await createMondayItem(parsed, emailBody.from);
    console.log('Monday item created successfully');
  } catch (err) {
    console.error('Error:', err.message);
  }
});

// ── Strip HTML tags from email body ───────────────────────
function stripHtml(html) {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// ── Fetch the latest email from Gmail ─────────────────────
async function fetchLatestEmail(historyId) {
  const gmail = google.gmail({ version: 'v1', auth });

  const startId = lastHistoryId ?? historyId;
  console.log('Fetching history from historyId:', startId);

  const history = await gmail.users.history.list({
    userId: 'shippingrequests@oshi.com',
    startHistoryId: startId,
    historyTypes: ['messageAdded']
  });

  if (history.data.historyId) {
    lastHistoryId = history.data.historyId;
    console.log('Updated historyId to:', lastHistoryId);
  }

  const messages = history.data.history?.[0]?.messagesAdded;
  if (!messages?.length) return null;

  const msg = await gmail.users.messages.get({
    userId: 'shippingrequests@oshi.com',
    id: messages[0].message.id,
    format: 'full'
  });

  const headers   = msg.data.payload.headers;
  const from      = headers.find(h => h.name === 'From')?.value;
  const plainPart = msg.data.payload.parts?.find(p => p.mimeType === 'text/plain');
  const htmlPart  = msg.data.payload.parts?.find(p => p.mimeType === 'text/html');
  const part      = plainPart ?? htmlPart ?? msg.data.payload;
  const raw       = Buffer.from(part.body.data ?? '', 'base64url').toString();
  const text      = plainPart ? raw : stripHtml(raw);

  return { from, text };
}

// ── Gemini parses the raw email text ──────────────────────
async function parseOrder(emailText) {
  const response = await genai.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: `You are processing emails for Oshi, a seafood company that sells salmon, whitefish, and other fish products to restaurants.

Your job is to determine if this email is a REAL ORDER REQUEST from a restaurant or customer wanting to purchase Oshi products.

REAL ORDER examples:
- "I would like to order 3 cases of salmon for our restaurant"
- "Can we get 2 boxes of whitefish delivered to Blue Water Cafe?"
- "Please send us 10 lbs of your salmon, this is for Hula's Island Grill"

NOT AN ORDER — return confidence "low" for:
- Spam or promotional emails
- Auto-replies or out of office messages
- General questions like "what are your prices?" or "do you deliver to X?"
- Invoices, receipts, or payment confirmations
- Internal emails or notifications
- Security reports, system notifications, or emails from Google/Microsoft/software services
- Any email that does not clearly request a specific product and quantity from Oshi

Email to analyze:
"""
${emailText}
"""

Return ONLY valid JSON, no extra text:
{
  "restaurant":   string or null,
  "contact_name": string or null,
  "email":        string or null,
  "phone":        string or null,
  "address":      string or null,
  "city":         string or null,
  "state":        string or null,
  "zip":          string or null,
  "product":      string or null,
  "quantity":     number or null,
  "confidence":   "high" or "low"
}`
  });

  const text = response.text.replace(/```json|```/g, '').trim();
  return JSON.parse(text);
}

// ── Creates a new Monday.com item from a Gmail order ──────
async function createMondayItem(order, senderEmail) {
  const columnValues = JSON.stringify({
    "recipient__1":    order.contact_name ?? '',
    "text8__1":        order.email ?? senderEmail ?? '',
    "phone_number__1": order.phone    ?? '',
    "text__1":         order.address  ?? '',
    "text56__1":       order.city     ?? '',
    "text1__1":        order.state    ?? '',
    "text4__1":        order.zip      ?? '',
    "numbers__1":      order.quantity ?? 0,
    "status6__1":      { label: "New" }
  });

  const query = `
    mutation {
      create_item(
        board_id: ${process.env.MONDAY_BOARD_ID},
        item_name: "${order.restaurant ?? 'New Order'}",
        column_values: ${JSON.stringify(columnValues)}
      ) { id }
    }
  `;

  const res = await fetch('https://api.monday.com/v2', {
    method: 'POST',
    headers: {
      'Authorization': process.env.MONDAY_API_KEY,
      'Content-Type':  'application/json'
    },
    body: JSON.stringify({ query })
  });

  const data = await res.json();
  if (data.errors) throw new Error(JSON.stringify(data.errors));
  return data;
}

// ── Updates an existing Monday.com item ───────────────────
async function updateMondayItem(itemId, order) {
  const columnValues = JSON.stringify({
    "recipient__1":    order.contact_name ?? '',
    "text8__1":        order.email        ?? '',
    "phone_number__1": order.phone        ?? '',
    "text__1":         order.address      ?? '',
    "text56__1":       order.city         ?? '',
    "text1__1":        order.state        ?? '',
    "text4__1":        order.zip          ?? '',
    "numbers__1":      order.quantity     ?? 0,
    "status6__1":      { label: "New" }
  });

  const query = `
    mutation {
      change_multiple_column_values(
        board_id: ${process.env.MONDAY_BOARD_ID},
        item_id: ${itemId},
        column_values: ${JSON.stringify(columnValues)}
      ) { id }
    }
  `;

  const res = await fetch('https://api.monday.com/v2', {
    method: 'POST',
    headers: {
      'Authorization': process.env.MONDAY_API_KEY,
      'Content-Type':  'application/json'
    },
    body: JSON.stringify({ query })
  });

  const data = await res.json();
  if (data.errors) throw new Error(JSON.stringify(data.errors));
  return data;
}

// Auto-renew Gmail watch every 6 days
cron.schedule('0 9 */6 * *', async () => {
  console.log('Renewing Gmail watch...');
  try {
    await startGmailWatch();
    console.log('Gmail watch renewed');
  } catch (err) {
    console.error('Failed to renew Gmail watch:', err.message);
  }
});

app.listen(3000, () => console.log('Server running on port 3000'));