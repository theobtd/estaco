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

// Comments are added by the estaco-comment Worker, which also sends the notifications
async function sendComment(postId, content, taggedUserUids = []) {
  const idToken = await firebase.auth().currentUser.getIdToken();
  const response = await fetch('https://estaco-comment.tdgbertrand.workers.dev', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${idToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ postId, content, taggedUserUids })
  });
  if (!response.ok) throw new Error(`Comment failed: ${response.status} ${await response.text()}`);
}

// Tells the Worker something happened. A lost notification never blocks the action
function notify(type, details) {
  return friendsAction('notify', { type, ...details })
    .catch((error) => console.warn('Notification not sent:', error.message));
}

// Usernames are unique, which only the Worker can guarantee
function registerUsername(name) {
  return friendsAction('register', { name });
}
