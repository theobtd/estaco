// estaco-comment: adds a comment, updates comment counters and sends notifications.
// Paste into the Cloudflare Worker "estaco-comment".
// Secrets: FIREBASE_SERVICE_ACCOUNT_EMAIL, FIREBASE_PRIVATE_KEY
// The service account bypasses the database rules, so this Worker checks
// for itself that the commenter is allowed to see the post.

const PROJECT_ID = 'estaco-add3c';
const WEB_API_KEY = 'AIzaSyB1txjASKb_6VPhKBpQh_Y3hoPHsNWwZ_0'; // public, same as in the site
const ROOT = `projects/${PROJECT_ID}/databases/(default)/documents`;
const API = 'https://firestore.googleapis.com/v1/';

const WORKER = 'estaco-comment';
const MAX_CONTENT = 2000;
const MAX_TAGS = 30;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

class Refused extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

const reply = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

// Shows up in Cloudflare's logs. Never put content, names or tokens in here.
const log = (event, details = {}) => console.log(JSON.stringify({ worker: WORKER, event, ...details }));

async function signedInUser(request, env) {
  const header = request.headers.get('Authorization') || '';
  if (!header.startsWith('Bearer ')) throw new Refused(401, 'not-signed-in');
  const idToken = header.slice(7);
  const response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_API_KEY || WEB_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken }),
  });
  const data = await response.json();
  if (!response.ok || !data.users?.[0]) throw new Refused(401, 'not-signed-in');
  return { ...data.users[0], idToken };
}

// ---------- Firestore ----------

const text = (value) => ({ stringValue: value });
const time = () => ({ timestampValue: new Date().toISOString() });
const list = (values) => ({ arrayValue: { values: values.map(text) } });
const set = (path, fields) => ({ update: { name: `${ROOT}/${path}`, fields } });
const strings = (value) => (value?.arrayValue?.values || []).map((entry) => entry.stringValue);
const newId = () => crypto.randomUUID().replaceAll('-', '');
const isId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

function firestore(token) {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const call = async (path, body) => {
    const response = await fetch(API + path, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Firestore ${response.status}: ${await response.text()}`);
    return response.json();
  };
  return {
    get: (path) => call(`${ROOT}/${path}`),
    commit: (writes) => call(`${ROOT}:commit`, { writes }),
  };
}

const friendsOf = async (db, uid) => strings((await db.get(`friends/${uid}`))?.fields?.friendsList);
const nameOf = async (db, user) =>
  (await db.get(`usernames/${user.localId}`))?.fields?.name?.stringValue || user.displayName || 'Unknown User';

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'POST') return reply({ error: 'method-not-allowed' }, 405);
    let uid;
    try {
      const user = await signedInUser(request, env);
      uid = user.localId;
      return reply(await handle(request, env, user));
    } catch (error) {
      if (error instanceof Refused) {
        log('refused', { uid, reason: error.code });
        return reply({ error: error.code }, error.status);
      }
      console.error(JSON.stringify({ worker: WORKER, event: 'error', uid, message: error.message }));
      return reply({ error: 'server-error' }, 500);
    }
  },
};

async function handle(request, env, user) {
  const me = user.localId;
  const { postId, content, taggedUserUids = [] } = await request.json().catch(() => ({}));
  if (!isId(postId)) throw new Refused(400, 'bad-post');
  if (typeof content !== 'string' || !content.trim() || content.length > MAX_CONTENT) throw new Refused(400, 'bad-content');
  if (!Array.isArray(taggedUserUids) || taggedUserUids.length > MAX_TAGS) throw new Refused(400, 'bad-tags');

  const db = firestore(await adminToken(env));
  const post = (await db.get(`posts/${postId}`))?.fields;
  const author = post?.authorId?.stringValue;
  if (!author) throw new Refused(404, 'post-not-found');

  const authorFriends = await friendsOf(db, author);
  const only = post.visibleTo && strings(post.visibleTo);
  const canSee = (uid) => uid === author || (authorFriends.includes(uid) && (!only || only.includes(uid)));
  if (!canSee(me)) throw new Refused(403, 'cannot-see-post');

  // Only people who can see the post can be tagged in it
  const tagged = [...new Set(taggedUserUids.filter(isId))].filter((uid) => uid !== me && canSee(uid));
  const myName = await nameOf(db, user);
  const commentId = newId();
  const comment = {
    authorId: text(me), authorName: text(myName), content: text(content),
    timestamp: time(), taggedUserUids: list(tagged),
  };
  const writes = [{ ...set(`posts/${postId}/comments/${commentId}`, comment), currentDocument: { exists: false } }];

  const increment = (path, field) => ({
    update: { name: `${ROOT}/${path}`, fields: {} },
    updateMask: { fieldPaths: [] },
    updateTransforms: [{ fieldPath: field, increment: { integerValue: '1' } }],
    currentDocument: { exists: true },
  });

  // Comment counter on the feed entry of everyone in the conversation
  const myFriends = await friendsOf(db, me);
  const audience = new Set([author, me, ...tagged, ...myFriends.filter(canSee)]);
  for (const uid of audience) {
    if (await db.get(`users/${uid}/feed/${postId}`)) writes.push(increment(`users/${uid}/feed/${postId}`, 'CommentsCounter'));
  }

  const notify = async (uid, fields) => {
    writes.push(set(`users/${uid}/notifications/${newId()}`, { ...fields, postId: text(postId), timestamp: time() }));
    if (await db.get(`users/${uid}`)) writes.push(increment(`users/${uid}`, 'NotificationsCounter'));
  };
  // The author gets one notification: the tag one if they are tagged
  if (me !== author && !tagged.includes(author)) {
    await notify(author, {
      type: text('comment'), reactorId: text(me), reactorName: text(myName),
      message: text(`${myName} commented on your post.`), commentContent: text(content),
    });
  }
  for (const uid of tagged) {
    await notify(uid, {
      type: text('comment_tag'), commenterId: text(me), commenterName: text(myName),
      message: text(`${myName} tagged you in a comment.`),
    });
  }

  await db.commit(writes); // all or nothing
  log('comment-added', { uid: me, postId, tagged: tagged.length, ignoredTags: taggedUserUids.length - tagged.length });
  return { success: true, commentId };
}

// ---------- service account ----------

async function adminToken(env) {
  const base64Url = (data) => btoa(data).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64Url(JSON.stringify({
    iss: env.FIREBASE_SERVICE_ACCOUNT_EMAIL,
    sub: env.FIREBASE_SERVICE_ACCOUNT_EMAIL,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  }))}`;
  const pem = env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n').replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), (c) => c.charCodeAt(0)),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned));
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${unsigned}.${base64Url(String.fromCharCode(...new Uint8Array(signature)))}`,
  });
  const data = await response.json();
  if (!data.access_token) throw new Error(`Google auth failed: ${data.error_description || data.error}`);
  return data.access_token;
}
