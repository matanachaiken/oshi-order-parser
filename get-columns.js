import 'dotenv/config';

console.log('Board ID:', process.env.MONDAY_BOARD_ID);
console.log('API Key exists:', !!process.env.MONDAY_API_KEY);

const query = `{
  boards(ids: ${process.env.MONDAY_BOARD_ID}) {
    columns { id title }
  }
}`;

try {
  const res = await fetch('https://api.monday.com/v2', {
    method: 'POST',
    headers: {
      'Authorization': process.env.MONDAY_API_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ query })
  });

  const data = await res.json();
  console.log('Response:', JSON.stringify(data, null, 2));
} catch (err) {
  console.error('Error:', err.message);
}