// Friendships are changed by a Cloudflare Worker, never directly by the app.
const FRIENDS_WORKER_URL = 'https://estaco-friends.tdgbertrand.workers.dev';

async function friendsAction(action, details) {
  const idToken = await firebase.auth().currentUser.getIdToken();
  const response = await fetch(FRIENDS_WORKER_URL, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${idToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...details })
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `Friends service error (${response.status})`);
    error.code = body.error;
    throw error;
  }
  return body;
}
