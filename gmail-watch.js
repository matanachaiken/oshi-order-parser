import { google } from 'googleapis';
import 'dotenv/config';

const auth = new google.auth.GoogleAuth({
  keyFile: './credentials.json',
  scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
  clientOptions: {
    subject: 'shippingrequests@oshi.com'
  }
});

export async function startGmailWatch() {
  const gmail = google.gmail({ version: 'v1', auth });

  const res = await gmail.users.watch({
    userId: 'shippingrequests@oshi.com',
    requestBody: {
      topicName: `projects/${process.env.GOOGLE_PROJECT_ID}/topics/gmail-orders`,
      labelIds: ['INBOX'],
      labelFilterAction: 'include'
    }
  });

  console.log('Watch registered, expires:', new Date(+res.data.expiration));
  console.log('Initial historyId:', res.data.historyId);
  return res.data;
}

startGmailWatch();