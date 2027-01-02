// estaco-post: uploads the media, creates the post and fills the friends' feeds.
// Paste into the Cloudflare Worker "estaco-post".
// Secrets: FIREBASE_API_KEY (as before), plus FIREBASE_SERVICE_ACCOUNT_EMAIL and
// FIREBASE_PRIVATE_KEY, used for tags: checking friendships and notifying.
// The post itself is written with the user's own login, so the database and
// storage rules apply to it.

const PROJECT_ID = 'estaco-add3c';
const WEB_API_KEY = 'AIzaSyB1txjASKb_6VPhKBpQh_Y3hoPHsNWwZ_0'; // public, same as in the site
const ROOT = `projects/${PROJECT_ID}/databases/(default)/documents`;
const API = 'https://firestore.googleapis.com/v1/';
const BUCKET = `${PROJECT_ID}.firebasestorage.app`;

const WORKER = 'estaco-post';
const MAX_CONTENT = 10000; // HTML, the app limits the visible text to 500
const MAX_TAGS = 30;
const MB = 1024 * 1024;
const MAX_SIZE = { image: 20 * MB, video: 100 * MB, thumbnail: 5 * MB };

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
  (await db.get(`usernames/${user.localId}`))?.fields?.name?.stringValue || 'Unknown User';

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

function idList(form, field) {
  let value;
  try { value = JSON.parse(form.get(field) || '[]'); } catch { throw new Refused(400, 'bad-list'); }
  if (!Array.isArray(value)) throw new Refused(400, 'bad-list');
  return [...new Set(value.filter(isId))];
}

function checkFile(file, kind, type) {
  if (typeof file === 'string' || !file.type.startsWith(`${kind}/`) || file.type === 'image/svg+xml') {
    throw new Refused(400, 'bad-media-type');
  }
  if (file.size > MAX_SIZE[type]) throw new Refused(413, 'media-too-large');
}

async function upload(file, path, idToken) {
  const url = `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o`;
  const response = await fetch(`${url}?name=${encodeURIComponent(path)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': file.type },
    body: await file.arrayBuffer(),
  });
  if (!response.ok) throw new Error(`Upload ${response.status}: ${await response.text()}`);
  const data = await response.json();
  return `${url}/${encodeURIComponent(path)}?alt=media&token=${data.downloadTokens}`;
}

async function handle(request, env, user) {
  const me = user.localId;
  const form = await request.formData();
  const content = form.get('content');
  if (typeof content !== 'string' || !content || content.length > MAX_CONTENT) throw new Refused(400, 'bad-content');

  const media = form.get('media');
  const mediaType = form.get('mediaType');
  const thumbnail = form.get('thumbnail');
  if (media) {
    if (mediaType !== 'image' && mediaType !== 'video') throw new Refused(400, 'bad-media-type');
    checkFile(media, mediaType, mediaType);
    if (thumbnail) checkFile(thumbnail, 'image', 'thumbnail');
  }

  const db = firestore(user.idToken);
  const friends = await friendsOf(db, me);
  // Anyone who is not a friend is ignored, whatever the app sent
  const tagged = idList(form, 'taggedUserUids').filter((uid) => friends.includes(uid));
  if (tagged.length > MAX_TAGS) throw new Refused(400, 'bad-list');
  const limited = form.get('visibility') !== 'all';
  const recipients = limited ? idList(form, 'selectedFriendUids').filter((uid) => friends.includes(uid)) : friends;

  if (tagged.length > 1) {
    // Friend lists are private, so this one check needs the service account
    const admin = firestore(await adminToken(env));
    for (const uid of tagged) {
      const theirs = await friendsOf(admin, uid);
      if (!tagged.every((other) => other === uid || theirs.includes(other))) throw new Refused(400, 'tagged-not-friends');
    }
  }

  const postId = `${Date.now()}_${newId().slice(0, 8)}`;
  let mediaUrl = null;
  let thumbnailUrl = null;
  if (media) {
    const fileName = `${postId}_${media.name.replace(/[^A-Za-z0-9._-]/g, '_').slice(-60)}`;
    mediaUrl = await upload(media, `${mediaType}s/${me}/${fileName}`, user.idToken);
    if (thumbnail) thumbnailUrl = await upload(thumbnail, `thumbnails/${me}/${fileName}`, user.idToken);
  }

  const myName = await nameOf(db, user);
  const fields = {
    postId: text(postId), authorId: text(me), authorName: text(myName), content: text(content),
    timestamp: time(), reactions: { mapValue: { fields: {} } },
    mediaOrientation: text(form.get('mediaOrientation') === 'vertical' ? 'vertical' : 'horizontal'),
  };
  if (mediaUrl && mediaType === 'image') fields.photoURL = text(mediaUrl);
  if (mediaUrl && mediaType === 'video') {
    fields.videoURL = text(mediaUrl);
    fields.thumbnailURL = thumbnailUrl ? text(thumbnailUrl) : { nullValue: null };
  }
  // A post for selected friends can only be read by them and the people tagged
  if (limited) fields.visibleTo = list([...new Set([me, ...recipients, ...tagged])]);

  const writes = [
    set(`posts/${postId}`, fields),
    set(`users/${me}/OwnPosts/${postId}`, { postId: text(postId), postTimestamp: time() }),
  ];
  for (const uid of new Set([me, ...recipients])) {
    writes.push(set(`users/${uid}/feed/${postId}`, {
      postId: text(postId), postTimestamp: time(), authorId: text(me), CommentsVisible: { booleanValue: false },
    }));
  }
  await db.commit(writes);

  // Only the service account may create notifications
  if (tagged.length) {
    try {
      const admin = firestore(await adminToken(env));
      const notices = [];
      for (const uid of tagged) {
        notices.push(set(`users/${uid}/notifications/tag_${postId}`, {
          type: text('tag'), taggerId: text(me), taggerName: text(myName), postId: text(postId),
          timestamp: time(), message: text(`${myName} tagged you.`),
        }));
        // The red badge. Skipped if the profile is gone, or nobody would be notified
        if (await admin.get(`users/${uid}`)) {
          notices.push({
            update: { name: `${ROOT}/users/${uid}`, fields: {} },
            updateMask: { fieldPaths: [] },
            updateTransforms: [{ fieldPath: 'NotificationsCounter', increment: { integerValue: '1' } }],
            currentDocument: { exists: true },
          });
        }
      }
      await admin.commit(notices);
    } catch (error) {
      // The post is already published: do not tell the app it failed
      log('tag-notification-failed', { uid: me, postId, message: error.message });
    }
  }
  log('post-created', { uid: me, postId, media: media ? mediaType : 'none', recipients: recipients.length, tagged: tagged.length, limited });
  return { success: true, postId, thumbnailURL: thumbnailUrl };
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
