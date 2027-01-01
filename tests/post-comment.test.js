// Runs the post and comment Workers against the emulators, with Google sign-in faked.
// The post Worker writes with the user's login, so the real rules apply to it.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert');
const { test, before, beforeEach, after } = require('node:test');
const { initializeTestEnvironment } = require('@firebase/rules-unit-testing');
const { doc, getDoc, setDoc, getDocs, deleteDoc, collection } = require('firebase/firestore');

const PROJECT = 'demo-estaco-worker';
const realFetch = global.fetch;
const root = (file) => path.join(__dirname, '..', file);
let env, postWorker, commentWorker, secrets;

// The emulators accept unsigned tokens: this is how they know who is writing
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = (uid) => `${b64({ alg: 'none' })}.${b64({
  sub: uid, user_id: uid, aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`,
  iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, firebase: {},
})}.`;

before(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT,
    firestore: { rules: fs.readFileSync(root('firestore.rules'), 'utf8') },
    storage: { rules: fs.readFileSync(root('storage.rules'), 'utf8') },
  });
  postWorker = (await import(root('workers/estaco-post.mjs'))).default;
  commentWorker = (await import(root('workers/estaco-comment.mjs'))).default;
  secrets = {
    FIREBASE_SERVICE_ACCOUNT_EMAIL: 'test@example.com',
    FIREBASE_PRIVATE_KEY: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
  const rename = (value) => typeof value === 'string' ? value.replaceAll('estaco-add3c', PROJECT) : value;
  global.fetch = (url, options = {}) => {
    url = String(url);
    if (url.startsWith('https://oauth2.googleapis.com')) return Response.json({ access_token: 'owner' });
    if (url.startsWith('https://identitytoolkit.googleapis.com')) {
      const { idToken } = JSON.parse(options.body);
      const uid = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url')).sub;
      return Response.json({ users: [{ localId: uid }] });
    }
    url = rename(url)
      .replace('https://firestore.googleapis.com', 'http://127.0.0.1:8080')
      .replace('https://firebasestorage.googleapis.com', 'http://127.0.0.1:9199');
    return realFetch(url, { ...options, body: rename(options.body) });
  };
});
after(async () => { global.fetch = realFetch; await env.cleanup(); });

const admin = async (fn) => {
  let result;
  await env.withSecurityRulesDisabled(async (context) => { result = await fn(context.firestore()); });
  return result;
};
const seed = (p, data) => admin((db) => setDoc(doc(db, p), data));
const read = (p) => admin(async (db) => (await getDoc(doc(db, p))).data());
const all = (p) => admin(async (db) => (await getDocs(collection(db, p))).docs.map((d) => d.data()));

beforeEach(async () => {
  await env.clearFirestore();
  const friends = { alice: ['bob', 'carol', 'dan'], bob: ['alice', 'carol'], carol: ['alice', 'bob'], dan: ['alice'], mallory: [] };
  for (const [name, friendsList] of Object.entries(friends)) {
    await seed(`users/${name}`, { name, NotificationsCounter: 0 });
    await seed(`usernames/${name}`, { name });
    await seed(`friends/${name}`, { friendsList });
  }
});

async function publish(me, fields) {
  const form = new FormData();
  for (const [key, value] of Object.entries({ content: 'hi', visibility: 'all', ...fields })) {
    if (Array.isArray(value) && value[0] instanceof Blob) form.append(key, ...value);
    else form.append(key, Array.isArray(value) ? JSON.stringify(value) : value);
  }
  const response = await postWorker.fetch(new Request('https://worker.test', {
    method: 'POST', headers: { Authorization: `Bearer ${token(me)}` }, body: form,
  }), secrets);
  return { status: response.status, ...await response.json() };
}
async function comment(me, body) {
  const response = await commentWorker.fetch(new Request('https://worker.test', {
    method: 'POST', headers: { Authorization: `Bearer ${token(me)}` }, body: JSON.stringify(body),
  }), secrets);
  return { status: response.status, ...await response.json() };
}

test('a post reaches friends only, with its author taken from the login', async () => {
  const result = await publish('alice', { authorId: 'bob', taggedUserUids: ['bob', 'mallory'] });
  assert.strictEqual(result.status, 200, result.error);
  assert.strictEqual((await read(`posts/${result.postId}`)).authorId, 'alice');
  for (const name of ['alice', 'bob', 'carol', 'dan']) assert.ok(await read(`users/${name}/feed/${result.postId}`), name);
  assert.strictEqual(await read(`users/mallory/feed/${result.postId}`), undefined);
  assert.strictEqual((await all('users/bob/notifications')).length, 1);
  assert.strictEqual((await all('users/mallory/notifications')).length, 0);
});

test('a post for selected friends ignores strangers and records who may read it', async () => {
  const result = await publish('alice', { visibility: 'limited', selectedFriendUids: ['bob', 'mallory'] });
  assert.deepStrictEqual((await read(`posts/${result.postId}`)).visibleTo, ['alice', 'bob']);
  assert.strictEqual(await read(`users/mallory/feed/${result.postId}`), undefined);
  assert.strictEqual((await comment('carol', { postId: result.postId, content: 'x' })).error, 'cannot-see-post');
});

test('tagged people must be friends with each other', async () => {
  assert.strictEqual((await publish('alice', { taggedUserUids: ['bob', 'carol'] })).status, 200);
  assert.strictEqual((await publish('alice', { taggedUserUids: ['bob', 'dan'] })).error, 'tagged-not-friends');
});

test('being tagged in a post raises the badge, for tagged people only', async () => {
  await seed('users/bob', { name: 'bob', language: 'French', NotificationsCounter: 2 });
  await admin((db) => deleteDoc(doc(db, 'users/carol'))); // a missing profile must not block bob's
  const { status } = await publish('alice', { taggedUserUids: ['bob', 'carol'] });
  assert.strictEqual(status, 200);
  assert.deepStrictEqual(await read('users/bob'), { name: 'bob', language: 'French', NotificationsCounter: 3 });
  assert.strictEqual((await all('users/bob/notifications')).length, 1);
  assert.strictEqual(await read('users/carol'), undefined);
  assert.strictEqual((await read('users/dan')).NotificationsCounter, 0);
});

test('photos and videos are uploaded into the author\'s own folder', async () => {
  const photo = await publish('alice', { mediaType: 'image', media: [new Blob(['x'], { type: 'image/jpeg' }), 'my photo.jpg'] });
  assert.strictEqual(photo.status, 200, photo.error);
  assert.match((await read(`posts/${photo.postId}`)).photoURL, /images%2Falice%2F.*my_photo\.jpg\?alt=media&token=.+/);
  const video = await publish('alice', {
    mediaType: 'video', media: [new Blob(['x'], { type: 'video/mp4' }), 'v.mp4'],
    thumbnail: [new Blob(['x'], { type: 'image/jpeg' }), 'thumbnail.jpg'],
  });
  assert.match(video.thumbnailURL, /thumbnails%2Falice%2F/);
  const bad = await publish('alice', { mediaType: 'image', media: [new Blob(['x'], { type: 'text/html' }), 'x.html'] });
  assert.strictEqual(bad.error, 'bad-media-type');
});

test('comments: counted, notified once, and only from people who can see the post', async () => {
  const { postId } = await publish('alice', {});
  assert.strictEqual((await comment('mallory', { postId, content: 'x' })).status, 403);
  assert.strictEqual((await comment('bob', { postId, content: 'x', taggedUserUids: ['carol', 'mallory'] })).status, 200);
  assert.strictEqual((await comment('bob', { postId, content: 'y' })).status, 200);
  const comments = await all(`posts/${postId}/comments`);
  assert.strictEqual(comments.length, 2);
  assert.strictEqual(comments[0].authorName, 'bob');
  assert.strictEqual((await read(`users/alice/feed/${postId}`)).CommentsCounter, 2);
  assert.strictEqual((await read('users/alice')).NotificationsCounter, 2);
  assert.strictEqual((await read('users/carol')).NotificationsCounter, 1);
  assert.strictEqual((await all('users/mallory/notifications')).length, 0);
});

test('bad input is refused', async () => {
  assert.strictEqual((await comment('bob', { postId: '../users', content: 'x' })).status, 400);
  assert.strictEqual((await comment('bob', { postId: 'gone', content: 'x' })).status, 404);
  assert.strictEqual((await publish('alice', { content: 'x'.repeat(20000) })).error, 'bad-content');
});
