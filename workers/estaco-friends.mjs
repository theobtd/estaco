// estaco-friends: the ONLY thing allowed to change friend lists, and the one that
// sends reaction and friend request notifications and registers usernames.
// Paste into a Cloudflare Worker named "estaco-friends".
// Secrets (same values as estaco-comment):
//   FIREBASE_SERVICE_ACCOUNT_EMAIL, FIREBASE_PRIVATE_KEY
// The service account bypasses the database rules, so every action checks
// for itself who is asking and whether they may do it.

const PROJECT_ID = 'estaco-add3c';
const WEB_API_KEY = 'AIzaSyB1txjASKb_6VPhKBpQh_Y3hoPHsNWwZ_0'; // public, same as in the site
const ROOT = `projects/${PROJECT_ID}/databases/(default)/documents`;
const API = 'https://firestore.googleapis.com/v1/';

const MAX_FRIENDS_ACCEPT = 30;   // same limits as before
const MAX_FRIENDS_REFERRAL = 15;
const NEW_ACCOUNT_MS = 60 * 60 * 1000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

class Refused extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

const log = (event, details = {}) => console.log(JSON.stringify({ worker: 'estaco-friends', event, ...details }));

const reply = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'POST') return reply({ error: 'method-not-allowed' }, 405);
    try {
      const user = await signedInUser(request, env);
      const body = await request.json().catch(() => ({}));
      const db = await database(env);
      log('request', { uid: user.localId, action: body.action });
      if (body.action === 'accept') return reply(await accept(db, user.localId, uid(body.fromUid, user)));
      if (body.action === 'remove') return reply(await remove(db, user.localId, uid(body.friendUid, user), body.block === true));
      if (body.action === 'referral') return reply(await referral(db, user, body.linkId));
      if (body.action === 'notify' && body.type === 'reaction') return reply(await reactionNotice(db, user.localId, body.postId));
      if (body.action === 'notify' && body.type === 'friend_request') return reply(await requestNotice(db, user.localId, uid(body.toUid, user)));
      if (body.action === 'register') return reply(await register(db, user.localId, body.name));
      throw new Refused(400, 'unknown-action');
    } catch (error) {
      if (error instanceof Refused) {
        log('refused', { reason: error.code });
        return reply({ error: error.code }, error.status);
      }
      console.error('estaco-friends:', error);
      return reply({ error: 'server-error' }, 500);
    }
  },
};

function uid(value, me) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value) || value === me.localId) {
    throw new Refused(400, 'bad-user');
  }
  return value;
}

async function signedInUser(request, env) {
  const header = request.headers.get('Authorization') || '';
  if (!header.startsWith('Bearer ')) throw new Refused(401, 'not-signed-in');
  const response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_API_KEY || WEB_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: header.slice(7) }),
  });
  const data = await response.json();
  if (!response.ok || !data.users?.[0]) throw new Refused(401, 'not-signed-in');
  return data.users[0];
}

// ---------- actions ----------

async function accept(db, me, from) {
  const requests = await db.requests(from, me);
  if (requests.length === 0) throw new Refused(404, 'no-request');
  if (await blockedEitherWay(db, me, from)) throw new Refused(403, 'blocked');
  if ((await friendCount(db, me)) >= MAX_FRIENDS_ACCEPT) throw new Refused(409, 'friend-limit');

  const reverse = await db.requests(me, from);
  await db.commit([
    ...addFriend(me, from, await nameOf(db, from)),
    ...addFriend(from, me, await nameOf(db, me)),
    ...[...requests, ...reverse].map((doc) => ({ delete: doc.name })),
  ]);
  await fillFeeds(db, me, from);
  return { connected: true };
}

async function remove(db, me, other, block) {
  // Unfriend first, so that the blocked person loses access straight away
  for (let attempt = 1; ; attempt++) {
    try {
      const writes = [...await dropFriend(db, me, other), ...await dropFriend(db, other, me)];
      if (writes.length) await db.commit(writes);
      break;
    } catch (error) {
      if (attempt >= 3) throw error; // someone else changed a list at the same time
    }
  }

  const writes = [];
  for (const [author, reader] of [[me, other], [other, me]]) {
    for (const post of await db.ownPosts(author)) {
      writes.push({ delete: `${ROOT}/users/${reader}/feed/${post.name.split('/').pop()}` });
    }
  }
  for (const doc of [...await db.requests(me, other), ...await db.requests(other, me)]) {
    writes.push({ delete: doc.name });
  }
  if (block) {
    const blockedAt = { timestampValue: new Date().toISOString() };
    writes.push(set(`users/${me}/BlockedUsers/${other}`, { blockedUserId: text(other), blockedAt }));
    writes.push(set(`BlockedUsers/${me}_${other}`, { blockerId: text(me), blockedId: text(other), blockedAt }));
  }
  await db.commit(writes);
  return { removed: true };
}

async function referral(db, user, linkId) {
  const me = user.localId;
  // Only for the account that has just been created through the link
  if (!(Date.now() - Number(user.createdAt) < NEW_ACCOUNT_MS)) throw new Refused(403, 'not-a-new-account');
  if (typeof linkId !== 'string' || !linkId) throw new Refused(400, 'bad-link');

  const link = await db.referralLink(linkId);
  if (!link) throw new Refused(404, 'bad-link');
  const referrer = link.name.split('/').slice(-3)[0]; // users/{referrer}/ReferralLinks/{id}
  if (referrer === me) throw new Refused(400, 'bad-link');
  if (await blockedEitherWay(db, me, referrer)) throw new Refused(403, 'blocked');

  const myName = await nameOf(db, me);
  if ((await friendCount(db, referrer)) >= MAX_FRIENDS_REFERRAL) {
    if ((await db.requests(me, referrer)).length === 0) {
      const timestamp = { timestampValue: new Date().toISOString() };
      await db.commit([
        set(`friendRequests/${me}_${referrer}`, { from: text(me), to: text(referrer), fromName: text(myName), timestamp }),
        set(`users/${referrer}/notifications/referral_${me}`, {
          type: text('friend_request'), requesterId: text(me), requesterName: text(myName),
          message: text(`${myName} sent you a friend request.`), timestamp,
        }),
        {
          update: { name: `${ROOT}/users/${referrer}`, fields: {} },
          updateMask: { fieldPaths: [] },
          updateTransforms: [{ fieldPath: 'NotificationsCounter', increment: { integerValue: '1' } }],
        },
      ]);
    }
    return { connected: false };
  }

  await db.commit([
    ...addFriend(me, referrer, await nameOf(db, referrer)),
    ...addFriend(referrer, me, myName),
  ]);
  await fillFeeds(db, me, referrer);
  return { connected: true };
}

// ---------- usernames ----------
// A username is how people add each other, so no two accounts may share one,
// whatever the capitals. A "claim" document per name settles races.

const nameKey = (name) => name.normalize('NFKC').toLowerCase();

async function register(db, me, name) {
  // No spaces or invisible characters
  if (typeof name !== 'string' || !name || name.length > 30 || /[\s\p{C}]/u.test(name)) {
    throw new Refused(400, 'bad-name');
  }
  if (await db.get(`usernames/${me}`)) throw new Refused(409, 'already-registered');

  // Names registered before claims existed have none, so look at all of them
  const key = nameKey(name);
  const taken = (await db.usernames()).some((doc) => nameKey(doc.fields?.name?.stringValue || '') === key);
  if (taken) throw new Refused(409, 'name-taken');

  const claimPath = `usernameClaims/n_${encodeURIComponent(key)}`;
  const claim = await db.get(claimPath);
  // A claim whose account has since been removed can be taken over
  if (claim && await db.get(`usernames/${claim.fields.uid.stringValue}`)) throw new Refused(409, 'name-taken');
  try {
    await db.commit([
      { ...set(claimPath, { uid: text(me) }), currentDocument: claim ? { updateTime: claim.updateTime } : { exists: false } },
      { ...set(`usernames/${me}`, { name: text(name) }), currentDocument: { exists: false } },
    ]);
  } catch (error) {
    if (/ALREADY_EXISTS|FAILED_PRECONDITION/.test(error.message)) throw new Refused(409, 'name-taken');
    throw error;
  }
  return { registered: true };
}

// ---------- notifications ----------
// The app only says what happened. Who it is from, the wording and whether it
// really happened are all decided here.

async function reactionNotice(db, me, postId) {
  if (typeof postId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(postId)) throw new Refused(400, 'bad-post');
  const post = (await db.get(`posts/${postId}`))?.fields;
  const author = post?.authorId?.stringValue;
  if (!author) throw new Refused(404, 'post-not-found');
  if (author === me) return { sent: false };
  const visibleTo = post.visibleTo?.arrayValue?.values?.map((entry) => entry.stringValue);
  const friendsDoc = await db.get(`friends/${author}`);
  const isFriend = friendsDoc?.fields?.friendsList?.arrayValue?.values?.some((entry) => entry.stringValue === me);
  if (!isFriend || (visibleTo && !visibleTo.includes(me))) throw new Refused(403, 'cannot-see-post');

  const reaction = post.reactions?.mapValue?.fields?.[me]?.mapValue?.fields?.type?.stringValue;
  const id = `reaction_${postId}_${me}`;
  if (!reaction) { // the reaction was taken back
    await db.commit([{ delete: `${ROOT}/users/${author}/notifications/${id}` }]);
    return { sent: false };
  }
  const myName = await nameOf(db, me);
  const caption = post.content?.stringValue || '';
  await deliver(db, author, id, {
    type: text('reaction'), reactorId: text(me), reactorName: text(myName), reaction: text(reaction),
    postId: text(postId), postCaption: text(caption.length > 80 ? `${caption.slice(0, 80)}...` : caption),
  });
  return { sent: true };
}

async function requestNotice(db, me, to) {
  if ((await db.requests(me, to)).length === 0) throw new Refused(404, 'no-request');
  if (await blockedEitherWay(db, me, to)) throw new Refused(403, 'blocked');
  const myName = await nameOf(db, me);
  await deliver(db, to, `request_${me}`, {
    type: text('friend_request'), requesterId: text(me), requesterName: text(myName),
    message: text(`${myName} sent you a friend request.`),
  });
  return { sent: true };
}

// One notification per sender and subject. The badge only goes up for a new one
async function deliver(db, to, id, fields) {
  const path = `users/${to}/notifications/${id}`;
  const isNew = !(await db.get(path));
  const writes = [set(path, { ...fields, timestamp: { timestampValue: new Date().toISOString() } })];
  if (isNew) {
    writes.push({
      update: { name: `${ROOT}/users/${to}`, fields: {} },
      updateMask: { fieldPaths: [] },
      updateTransforms: [{ fieldPath: 'NotificationsCounter', increment: { integerValue: '1' } }],
      currentDocument: { exists: true },
    });
  }
  await db.commit(writes);
}

// ---------- helpers ----------

const text = (value) => ({ stringValue: value });
const set = (path, fields) => ({ update: { name: `${ROOT}/${path}`, fields } });

function addFriend(owner, friend, friendName) {
  return [{
    update: { name: `${ROOT}/friends/${owner}`, fields: {} },
    updateMask: { fieldPaths: [] },
    updateTransforms: [
      { fieldPath: 'friends', appendMissingElements: { values: [{ mapValue: { fields: { uid: text(friend), name: text(friendName) } } }] } },
      { fieldPath: 'friendsList', appendMissingElements: { values: [text(friend)] } },
    ],
  }];
}

// Rewrites both lists without that person, whatever name was stored for them
async function dropFriend(db, owner, friend) {
  const doc = await db.get(`friends/${owner}`);
  if (!doc) return [];
  const friends = (doc.fields?.friends?.arrayValue?.values || [])
    .filter((entry) => entry.mapValue?.fields?.uid?.stringValue !== friend);
  const friendsList = (doc.fields?.friendsList?.arrayValue?.values || [])
    .filter((entry) => entry.stringValue !== friend);
  return [{
    update: { name: doc.name, fields: { friends: { arrayValue: { values: friends } }, friendsList: { arrayValue: { values: friendsList } } } },
    updateMask: { fieldPaths: ['friends', 'friendsList'] },
    currentDocument: { updateTime: doc.updateTime },
  }];
}

async function friendCount(db, owner) {
  const doc = await db.get(`friends/${owner}`);
  return doc?.fields?.friendsList?.arrayValue?.values?.length || 0;
}

// The registered username: unlike the profile, its owner cannot change it
async function nameOf(db, id) {
  const doc = await db.get(`usernames/${id}`);
  const name = doc?.fields?.name?.stringValue;
  if (!name) throw new Refused(404, 'unknown-user');
  return name;
}

async function blockedEitherWay(db, a, b) {
  return Boolean(await db.get(`users/${a}/BlockedUsers/${b}`) || await db.get(`users/${b}/BlockedUsers/${a}`));
}

// Each person gets the other's last 10 posts
async function fillFeeds(db, a, b) {
  const writes = [];
  for (const [author, reader] of [[a, b], [b, a]]) {
    for (const post of await db.ownPosts(author, 10)) {
      const postId = post.name.split('/').pop();
      const fields = { postId: text(postId), authorId: text(author), postTimestamp: post.fields.postTimestamp };
      writes.push({ ...set(`users/${reader}/feed/${postId}`, fields), updateMask: { fieldPaths: Object.keys(fields) } });
    }
  }
  if (writes.length) await db.commit(writes);
}

// ---------- Firestore with the service account ----------

async function database(env) {
  const headers = { Authorization: `Bearer ${await adminToken(env)}`, 'Content-Type': 'application/json' };

  const call = async (path, body) => {
    const response = await fetch(API + path, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Firestore ${response.status}: ${await response.text()}`);
    return response.json();
  };

  const equals = (field, value) => ({ fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value } });
  const runQuery = async (parent, structuredQuery) =>
    (await call(`${parent}:runQuery`, { structuredQuery })).filter((row) => row.document).map((row) => row.document);

  return {
    get: (path) => call(`${ROOT}/${path}`),
    usernames: () => runQuery(ROOT, { from: [{ collectionId: 'usernames' }] }),
    async commit(writes) {
      for (let i = 0; i < writes.length; i += 400) await call(`${ROOT}:commit`, { writes: writes.slice(i, i + 400) });
    },
    requests: (from, to) => runQuery(ROOT, {
      from: [{ collectionId: 'friendRequests' }],
      where: { compositeFilter: { op: 'AND', filters: [equals('from', text(from)), equals('to', text(to))] } },
    }),
    ownPosts: (author, limit) => runQuery(`${ROOT}/users/${author}`, {
      from: [{ collectionId: 'OwnPosts' }],
      ...(limit && { orderBy: [{ field: { fieldPath: 'postTimestamp' }, direction: 'DESCENDING' }], limit }),
    }),
    async referralLink(linkId) {
      const [link] = await runQuery(ROOT, {
        from: [{ collectionId: 'ReferralLinks', allDescendants: true }],
        where: { compositeFilter: { op: 'AND', filters: [equals('linkId', text(linkId)), equals('active', { booleanValue: true })] } },
        limit: 1,
      });
      return link;
    },
  };
}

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
