// Runs workers/estaco-friends.mjs against the local emulator, with Google sign-in faked.
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert');
const { test, before, beforeEach, after } = require('node:test');
const { initializeTestEnvironment } = require('@firebase/rules-unit-testing');
const { doc, getDoc, setDoc, getDocs, collection } = require('firebase/firestore');

const PROJECT = 'demo-estaco-worker';
const realFetch = global.fetch;
let env, worker, secrets;
let createdAt = () => Date.now();

before(async () => {
  env = await initializeTestEnvironment({ projectId: PROJECT });
  worker = (await import(path.join(__dirname, '..', 'workers', 'estaco-friends.mjs'))).default;
  secrets = {
    FIREBASE_SERVICE_ACCOUNT_EMAIL: 'test@example.com',
    FIREBASE_PRIVATE_KEY: crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
  global.fetch = (url, options = {}) => {
    url = String(url);
    if (url.startsWith('https://oauth2.googleapis.com')) return Response.json({ access_token: 'owner' });
    if (url.startsWith('https://identitytoolkit.googleapis.com')) {
      const { idToken } = JSON.parse(options.body);
      return idToken === 'bad' ? Response.json({}, { status: 400 })
        : Response.json({ users: [{ localId: idToken, createdAt: String(createdAt()) }] });
    }
    if (url.startsWith('https://firestore.googleapis.com')) {
      const toEmulator = (value) => value?.replaceAll('estaco-add3c', PROJECT);
      return realFetch(toEmulator(url.replace('https://firestore.googleapis.com', 'http://127.0.0.1:8080')),
        { ...options, body: toEmulator(options.body) });
    }
    return realFetch(url, options);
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
const ids = (p) => admin(async (db) => (await getDocs(collection(db, p))).docs.map((d) => d.id).sort());

async function call(me, body) {
  const response = await worker.fetch(new Request('https://worker.test', {
    method: 'POST', headers: { Authorization: `Bearer ${me}` }, body: JSON.stringify(body),
  }), secrets);
  return { status: response.status, ...await response.json() };
}

beforeEach(async () => {
  createdAt = () => Date.now();
  await env.clearFirestore();
  for (const name of ['alice', 'bob', 'mallory', 'zed']) {
    await seed(`users/${name}`, { name: 'made-up', NotificationsCounter: 0 });
    await seed(`usernames/${name}`, { name });
  }
  await seed('users/alice/OwnPosts/a1', { postId: 'a1', postTimestamp: new Date(1000) });
  await seed('users/bob/OwnPosts/b1', { postId: 'b1', postTimestamp: new Date(2000) });
  await seed('friendRequests/r1', { from: 'bob', to: 'alice' });
  await seed('users/alice/ReferralLinks/abc', { linkId: 'abc', referrerUid: 'alice', active: true });
});

test('accepting a request connects both people and fills both feeds', async () => {
  assert.strictEqual((await call('alice', { action: 'accept', fromUid: 'bob' })).status, 200);
  assert.deepStrictEqual((await read('friends/alice')).friendsList, ['bob']);
  assert.deepStrictEqual((await read('friends/bob')).friends, [{ uid: 'alice', name: 'alice' }]);
  assert.deepStrictEqual(await ids('users/alice/feed'), ['b1']);
  assert.deepStrictEqual(await ids('users/bob/feed'), ['a1']);
  assert.deepStrictEqual(await ids('friendRequests'), []);
});

test('nobody can accept a request that was never sent', async () => {
  assert.strictEqual((await call('mallory', { action: 'accept', fromUid: 'alice' })).status, 404);
  assert.strictEqual((await call('bob', { action: 'accept', fromUid: 'alice' })).status, 404);
  assert.strictEqual(await read('friends/alice'), undefined);
});

test('a blocked person cannot be accepted, and the friend limit holds', async () => {
  await seed('friends/alice', { friends: [], friendsList: Array.from({ length: 30 }, (_, i) => `f${i}`) });
  assert.strictEqual((await call('alice', { action: 'accept', fromUid: 'bob' })).error, 'friend-limit');
  await seed('users/bob/BlockedUsers/alice', {});
  assert.strictEqual((await call('alice', { action: 'accept', fromUid: 'bob' })).error, 'blocked');
});

test('blocking removes the friendship and both feeds, even with an outdated name', async () => {
  await seed('friends/alice', { friends: [{ uid: 'bob', name: 'old-name' }, { uid: 'zed', name: 'zed' }], friendsList: ['bob', 'zed'] });
  await seed('friends/bob', { friends: [{ uid: 'alice', name: 'alice' }], friendsList: ['alice'] });
  await seed('users/alice/feed/b1', { postId: 'b1' });
  await seed('users/bob/feed/a1', { postId: 'a1' });
  assert.strictEqual((await call('alice', { action: 'remove', friendUid: 'bob', block: true })).status, 200);
  assert.deepStrictEqual((await read('friends/alice')).friendsList, ['zed']);
  assert.deepStrictEqual((await read('friends/alice')).friends, [{ uid: 'zed', name: 'zed' }]);
  assert.deepStrictEqual((await read('friends/bob')).friends || [], []);
  assert.deepStrictEqual(await ids('users/alice/feed'), []);
  assert.deepStrictEqual(await ids('users/bob/feed'), []);
  assert.deepStrictEqual(await ids('users/alice/BlockedUsers'), ['bob']);
  assert.deepStrictEqual(await ids('BlockedUsers'), ['alice_bob']);
});

test('a new account joins through a referral link', async () => {
  assert.strictEqual((await call('zed', { action: 'referral', linkId: 'abc' })).connected, true);
  assert.deepStrictEqual((await read('friends/alice')).friendsList, ['zed']);
  assert.deepStrictEqual(await ids('users/zed/feed'), ['a1']);
});

test('if the referrer is full, the new account sends a request instead', async () => {
  await seed('friends/alice', { friends: [], friendsList: Array.from({ length: 15 }, (_, i) => `f${i}`) });
  assert.strictEqual((await call('zed', { action: 'referral', linkId: 'abc' })).connected, false);
  assert.strictEqual((await read('friendRequests/zed_alice')).from, 'zed');
  assert.strictEqual((await read('users/alice')).NotificationsCounter, 1);
  assert.strictEqual((await read('users/alice')).name, 'made-up');
});

test('referrals need a live link and a new account, and sign-in is required', async () => {
  assert.strictEqual((await call('zed', { action: 'referral', linkId: 'nope' })).status, 404);
  createdAt = () => Date.now() - 2 * 60 * 60 * 1000;
  assert.strictEqual((await call('mallory', { action: 'referral', linkId: 'abc' })).error, 'not-a-new-account');
  assert.strictEqual((await call('bad', { action: 'accept', fromUid: 'bob' })).status, 401);
  assert.strictEqual((await call('alice', { action: 'accept', fromUid: 'alice' })).status, 400);
});

test('a reaction notification needs a real reaction, and counts once', async () => {
  await seed('friends/alice', { friendsList: ['bob'] });
  await seed('posts/p1', { authorId: 'alice', content: 'hello', reactions: { bob: { type: 'like' } } });
  const notify = { action: 'notify', type: 'reaction', postId: 'p1' };
  assert.strictEqual((await call('bob', notify)).sent, true);
  await call('bob', notify);
  const sent = await read('users/alice/notifications/reaction_p1_bob');
  assert.strictEqual(sent.reactorName, 'bob');
  assert.strictEqual((await read('users/alice')).NotificationsCounter, 1);
  assert.strictEqual((await call('mallory', notify)).status, 403);
  await seed('posts/p1', { authorId: 'alice', reactions: {} });
  assert.strictEqual((await call('bob', notify)).sent, false);
  assert.strictEqual(await read('users/alice/notifications/reaction_p1_bob'), undefined);
});

test('a friend request notification needs a real request', async () => {
  const notify = { action: 'notify', type: 'friend_request', toUid: 'alice' };
  assert.strictEqual((await call('mallory', notify)).status, 404);
  assert.strictEqual((await call('bob', notify)).sent, true);
  assert.strictEqual((await read('users/alice/notifications/request_bob')).requesterName, 'bob');
});

test('a username can only be used once, whatever the capitals', async () => {
  const register = (me, name) => call(me, { action: 'register', name });
  assert.strictEqual((await register('new1', 'Alice')).error, 'name-taken');
  assert.strictEqual((await register('new1', 'two words')).error, 'bad-name');
  assert.strictEqual((await register('new1', '')).error, 'bad-name');
  assert.strictEqual((await register('new1', 'Théo')).status, 200);
  assert.strictEqual((await read('usernames/new1')).name, 'Théo');
  assert.strictEqual((await register('new1', 'other')).error, 'already-registered');
  assert.strictEqual((await register('new2', 'THÉO')).error, 'name-taken');
});

test('two people asking for the same name at once: only one gets it', async () => {
  const results = await Promise.all(['new1', 'new2'].map((me) => call(me, { action: 'register', name: 'sam' })));
  assert.deepStrictEqual(results.map((r) => r.status).sort(), [200, 409]);
});
