// Tests for firestore.rules, run against a local emulator (never your real data).
// "app" tests are things Estaco does today: they must keep working.
// "blocked" tests are things nobody should be able to do.
const fs = require('node:fs');
const path = require('node:path');
const { test, before, beforeEach, after, describe } = require('node:test');
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const {
  doc, getDoc, setDoc, addDoc, updateDoc, deleteDoc, getDocs, collection, collectionGroup,
  query, where, limit, writeBatch, increment,
} = require('firebase/firestore');

let env;
let alice, bob, mallory, visitor; // alice and bob are friends; mallory is a stranger

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-estaco',
    firestore: { rules: fs.readFileSync(path.join(__dirname, '..', 'firestore.rules'), 'utf8') },
  });
});
after(() => env.cleanup());

beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const seed = (p, data) => setDoc(doc(db, p), data);
    for (const name of ['alice', 'bob', 'mallory']) {
      await seed(`users/${name}`, { name, email: `${name}@example.com`, NotificationsCounter: 0 });
      await seed(`usernames/${name}`, { name });
    }
    await seed('friends/alice', { friends: [{ uid: 'bob', name: 'bob' }], friendsList: ['bob'] });
    await seed('friends/bob', { friends: [{ uid: 'alice', name: 'alice' }], friendsList: ['alice'] });
    await seed('posts/p1', { authorId: 'alice', content: 'hi', reactions: {} });
    await seed('users/alice/OwnPosts/p1', { postId: 'p1', postTimestamp: 1 });
    await seed('users/bob/feed/p1', { postId: 'p1', postTimestamp: 1 });
    await seed('users/alice/notifications/n1', { type: 'reaction', reactorId: 'bob', postId: 'p1' });
    await seed('users/alice/BlockedUsers/x', { blockedUserId: 'x' });
    await seed('users/alice/ReferralLinks/abc', { linkId: 'abc', referrerUid: 'alice', active: true });
    await seed('friendRequests/r1', { from: 'mallory', to: 'alice' });
    await seed('ContactRequests/c1', { email: 'someone@example.com' });
    await seed('RequestedAccountDeletion/bob', { uid: 'bob', email: 'bob@example.com' });
    await seed('ReportedUsers/mallory', { reportedBy: 'alice', reportedUserId: 'mallory' });
    await seed('BlockedUsers/b1', { blockerId: 'alice', blockedId: 'mallory' });
  });
  alice = env.authenticatedContext('alice').firestore();
  bob = env.authenticatedContext('bob').firestore();
  mallory = env.authenticatedContext('mallory').firestore();
  visitor = env.unauthenticatedContext().firestore();
});

describe('app: sign up and contact', () => {
  test('a visitor checks whether a username is taken', () =>
    assertSucceeds(getDocs(query(collection(visitor, 'usernames'), where('name', '==', 'zed'), limit(1)))));

  test('a new account creates its profile, but registers no name itself', async () => {
    const zed = env.authenticatedContext('zed').firestore();
    await assertSucceeds(setDoc(doc(zed, 'users/zed'), { name: 'zed' }));
    await assertFails(setDoc(doc(zed, 'usernames/zed'), { name: 'alice' }));
    await assertFails(setDoc(doc(zed, 'usernameClaims/n_zed'), { uid: 'zed' }));
    await assertFails(updateDoc(doc(zed, 'users/zed'), { name: 'alice' }));
    await assertSucceeds(updateDoc(doc(zed, 'users/zed'), { language: 'French' }));
  });

  test('referral signup: look up the link, then create the profile', async () => {
    const zed = env.authenticatedContext('zed').firestore();
    await assertSucceeds(getDocs(query(collectionGroup(visitor, 'ReferralLinks'),
      where('linkId', '==', 'abc'), where('active', '==', true), limit(1))));
    await assertFails(getDocs(collectionGroup(visitor, 'ReferralLinks')));
    await assertSucceeds(setDoc(doc(zed, 'users/zed'), { name: 'zed' }));
  });

  test('a visitor sends a contact message', () =>
    assertSucceeds(addDoc(collection(visitor, 'ContactRequests'), { email: 'a@b.c' })));
});

describe('app: everyday actions', () => {
  test('publish a post into friends\' feeds (what the post Worker does)', async () => {
    const batch = writeBatch(alice);
    batch.set(doc(alice, 'posts/p2'), { authorId: 'alice' });
    batch.set(doc(alice, 'users/alice/OwnPosts/p2'), { postId: 'p2' });
    batch.set(doc(alice, 'users/bob/feed/p2'), { postId: 'p2' });
    await assertSucceeds(batch.commit());
  });

  test('react to a friend\'s post', () =>
    assertSucceeds(updateDoc(doc(bob, 'posts/p1'), { reactions: { bob: { type: 'like' } } })));

  test('manage my own notifications and badge', async () => {
    await assertSucceeds(updateDoc(doc(alice, 'users/alice'), { NotificationsCounter: 0 }));
    await assertSucceeds(deleteDoc(doc(alice, 'users/alice/notifications/n1')));
  });

  test('delete my own post everywhere', async () => {
    await assertSucceeds(deleteDoc(doc(alice, 'users/alice/OwnPosts/p1')));
    await assertSucceeds(deleteDoc(doc(alice, 'posts/p1')));
    const batch = writeBatch(alice);
    batch.delete(doc(alice, 'users/alice/feed/p1'));
    batch.delete(doc(alice, 'users/bob/feed/p1'));
    await assertSucceeds(batch.commit());
  });

  test('see my friend list and delete a request sent to me', async () => {
    await assertSucceeds(getDoc(doc(alice, 'friends/alice')));
    await assertSucceeds(deleteDoc(doc(alice, 'friendRequests/r1')));
  });


  test('unblock, delete a referral link, log activity', async () => {
    await assertSucceeds(deleteDoc(doc(alice, 'users/alice/BlockedUsers/x')));
    await assertSucceeds(deleteDoc(doc(alice, 'users/alice/ReferralLinks/abc')));
    await assertSucceeds(addDoc(collection(alice, 'users/alice/ActivityLog'), { type: 'feed_load' }));
  });

  test('report a user, even one already reported by someone else', async () => {
    const report = { reportedBy: 'bob', reportedUserId: 'mallory' };
    await assertSucceeds(setDoc(doc(bob, 'ReportedUsers/mallory'), report));
    await assertSucceeds(setDoc(doc(bob, 'ReportedUsers/alice'), { ...report, reportedUserId: 'alice' }));
  });

  test('request my account deletion, twice', async () => {
    const request = { uid: 'alice', email: 'alice@example.com' };
    await assertSucceeds(setDoc(doc(alice, 'RequestedAccountDeletion/alice'), request));
    await assertSucceeds(setDoc(doc(alice, 'RequestedAccountDeletion/alice'), request));
  });
});

describe('private user data', () => {
  test('publishing to 40 friends in one batch still works', async () => {
    const batch = writeBatch(alice);
    batch.set(doc(alice, 'posts/big'), { authorId: 'alice' });
    for (let i = 0; i < 40; i++) batch.set(doc(alice, `users/friend${i}/feed/big`), { postId: 'big' });
    await assertSucceeds(batch.commit());
  });


  test('nobody can create, change or count notifications for someone else', async () => {
    await assertFails(addDoc(collection(bob, 'users/alice/notifications'), { type: 'reaction', reactorId: 'bob' }));
    await assertFails(updateDoc(doc(bob, 'users/alice/notifications/n1'), { reactorName: 'x' }));
    await assertFails(deleteDoc(doc(bob, 'users/alice/notifications/n1')));
    await assertFails(updateDoc(doc(bob, 'users/alice'), { NotificationsCounter: 1 }));
  });

  test('join a conversation, check a block, manage my own requests and links', async () => {
    await assertSucceeds(updateDoc(doc(mallory, 'users/bob/feed/p1'), { CommentsVisible: true }));
    await assertSucceeds(getDoc(doc(mallory, 'users/alice/BlockedUsers/mallory')));
    await assertSucceeds(getDocs(query(collection(alice, 'friendRequests'), where('to', '==', 'alice'))));
    await assertSucceeds(addDoc(collection(alice, 'friendRequests'), { from: 'alice', to: 'mallory' }));
    await assertSucceeds(setDoc(doc(alice, 'users/alice/ReferralLinks/z'), { referrerUid: 'alice', active: true }));
  });

  test('a stranger cannot read other people\'s private data', async () => {
    for (const name of ['feed', 'notifications', 'OwnPosts', 'BlockedUsers', 'ReferralLinks', 'ActivityLog']) {
      await assertFails(getDocs(collection(mallory, `users/alice/${name}`)));
    }
    await assertFails(getDocs(collection(mallory, 'friendRequests')));
    await assertFails(getDocs(query(collection(mallory, 'friendRequests'), where('to', '==', 'alice'))));
  });

  test('a stranger cannot write into other people\'s data', async () => {
    await assertFails(updateDoc(doc(mallory, 'users/alice'), { name: 'x' }));
    await assertFails(updateDoc(doc(mallory, 'users/alice'), { NotificationsCounter: 999 }));
    await assertFails(setDoc(doc(mallory, 'users/alice/OwnPosts/x'), { postId: 'x' }));
    await assertFails(setDoc(doc(mallory, 'users/alice/feed/p1'), { postId: 'p1' }));
    await assertFails(deleteDoc(doc(mallory, 'users/bob/feed/p1')));
    await assertFails(addDoc(collection(mallory, 'users/alice/notifications'), { type: 'reaction', reactorId: 'bob' }));
    await assertFails(addDoc(collection(mallory, 'users/alice/notifications'), { type: 'spam' }));
    await assertFails(setDoc(doc(mallory, 'users/alice/BlockedUsers/bob'), {}));
    await assertFails(setDoc(doc(mallory, 'users/mallory/ReferralLinks/q'), { referrerUid: 'alice', active: true }));
    await assertFails(addDoc(collection(mallory, 'friendRequests'), { from: 'bob', to: 'alice' }));
    await assertFails(setDoc(doc(mallory, 'somethingElse/x'), { a: 1 }));
  });
});

describe('posts and comments', () => {
  test('a friend reads the post and its comments', async () => {
    await assertSucceeds(getDoc(doc(bob, 'posts/p1')));
    await assertSucceeds(getDocs(collection(bob, 'posts/p1/comments')));
  });

  test('a deleted post reads as not found, not as an error', () =>
    assertSucceeds(getDoc(doc(bob, 'posts/gone'))));

  test('a friend can change and remove their own reaction', async () => {
    await assertSucceeds(updateDoc(doc(bob, 'posts/p1'), { reactions: { bob: { type: 'love' } } }));
    await assertSucceeds(updateDoc(doc(bob, 'posts/p1'), { reactions: {} }));
  });

  test('the author updates reactions and comment count', () =>
    assertSucceeds(updateDoc(doc(alice, 'posts/p1'), { commentCount: 1, userReactions: { alice: 'like' } })));

  test('a stranger cannot read, list, react or comment', async () => {
    await assertFails(getDoc(doc(mallory, 'posts/p1')));
    await assertFails(getDocs(collection(mallory, 'posts')));
    await assertFails(getDocs(collection(mallory, 'posts/p1/comments')));
    await assertFails(updateDoc(doc(mallory, 'posts/p1'), { reactions: { mallory: { type: 'like' } } }));
    await assertFails(addDoc(collection(mallory, 'posts/p1/comments'), { authorId: 'mallory' }));
  });

  test('nobody can change friend lists from the app, not even their own', async () => {
    await assertFails(setDoc(doc(mallory, 'friends/mallory'), { friendsList: ['alice'] }));
    await assertFails(setDoc(doc(mallory, 'friends/alice'), { friendsList: ['bob', 'mallory'] }));
    await assertFails(updateDoc(doc(bob, 'friends/bob'), { friendsList: ['alice', 'mallory'] }));
    await assertFails(deleteDoc(doc(alice, 'friends/alice')));
    await assertFails(getDoc(doc(mallory, 'friends/alice')));
  });

  test('a friend cannot edit the post, or touch other people\'s reactions', async () => {
    await assertFails(updateDoc(doc(bob, 'posts/p1'), { content: 'hacked' }));
    await assertFails(updateDoc(doc(bob, 'posts/p1'), { authorId: 'bob' }));
    await assertFails(updateDoc(doc(bob, 'posts/p1'), { reactions: { alice: { type: 'like' } } }));
  });

  test('nobody posts in someone else\'s name, or writes comments directly', async () => {
    await assertFails(setDoc(doc(mallory, 'posts/p9'), { authorId: 'alice' }));
    await assertFails(addDoc(collection(bob, 'posts/p1/comments'), { authorId: 'bob', text: 'a' }));
    await assertFails(setDoc(doc(mallory, 'posts/p1/comments/c1'), { authorId: 'mallory' }));
  });
});

describe('profiles and names', () => {
  test('I read my own profile and my friends\' profiles', async () => {
    await assertSucceeds(getDoc(doc(alice, 'users/alice')));
    await assertSucceeds(getDoc(doc(bob, 'users/alice')));
  });

  test('a stranger cannot read or search profiles', async () => {
    await assertFails(getDoc(doc(mallory, 'users/alice')));
    await assertFails(getDocs(collection(mallory, 'users')));
    await assertFails(getDocs(query(collection(bob, 'users'), where('name', '==', 'alice'), limit(1))));
  });

  test('names can be looked up one at a time, not listed', async () => {
    await assertSucceeds(getDocs(query(collection(mallory, 'usernames'), where('name', '==', 'alice'), limit(1))));
    await assertSucceeds(getDoc(doc(mallory, 'usernames/alice')));
    await assertFails(getDocs(collection(mallory, 'usernames')));
    await assertFails(getDocs(collection(visitor, 'usernames')));
    await assertFails(getDoc(doc(visitor, 'usernames/alice')));
  });
});

describe('posts for selected friends', () => {
  test('only the people chosen can read the post and join the conversation', async () => {
    await env.withSecurityRulesDisabled(async (context) => {
      const db = context.firestore();
      await setDoc(doc(db, 'friends/alice'), { friendsList: ['bob', 'mallory'] });
      await setDoc(doc(db, 'posts/p3'), { authorId: 'alice', visibleTo: ['alice', 'bob'] });
    });
    await assertSucceeds(getDoc(doc(alice, 'posts/p3')));
    await assertSucceeds(getDoc(doc(bob, 'posts/p3')));
    await assertSucceeds(getDocs(collection(bob, 'posts/p3/comments')));
    await assertFails(getDoc(doc(mallory, 'posts/p3')));
    await assertFails(getDocs(collection(mallory, 'posts/p3/comments')));
    await assertFails(addDoc(collection(mallory, 'posts/p3/comments'), { authorId: 'mallory' }));
    await assertFails(getDocs(query(collection(mallory, 'posts'), where('authorId', '==', 'alice'))));
  });
});

describe('blocked: deleting other people\'s data', () => {
  for (const target of [
    'posts/p1', 'users/alice', 'friends/alice', 'users/alice/OwnPosts/p1',
    'users/alice/BlockedUsers/x', 'users/alice/ReferralLinks/abc', 'users/alice/notifications/n1',
  ]) {
    test(`a stranger cannot delete ${target}`, () => assertFails(deleteDoc(doc(mallory, target))));
  }
});

describe('blocked: private collections', () => {
  for (const target of [
    'ContactRequests/c1', 'RequestedAccountDeletion/bob', 'ReportedUsers/mallory', 'BlockedUsers/b1',
  ]) {
    test(`nobody can read or delete ${target}`, async () => {
      await assertFails(getDoc(doc(mallory, target)));
      await assertFails(deleteDoc(doc(mallory, target)));
      await assertFails(getDocs(collection(mallory, target.split('/')[0])));
    });
  }

  test('nobody can act in someone else\'s name', async () => {
    await assertFails(setDoc(doc(mallory, 'RequestedAccountDeletion/alice'), { uid: 'alice' }));
    await assertFails(setDoc(doc(mallory, 'ReportedUsers/bob'), { reportedBy: 'alice' }));
    await assertFails(addDoc(collection(mallory, 'BlockedUsers'), { blockerId: 'alice', blockedId: 'bob' }));
    await assertFails(setDoc(doc(mallory, 'usernames/zed'), { name: 'alice' }));
    await assertFails(updateDoc(doc(mallory, 'usernames/alice'), { name: 'x' }));
    await assertFails(deleteDoc(doc(mallory, 'usernames/alice')));
  });

  test('a visitor without an account cannot file or erase reports', async () => {
    await assertFails(setDoc(doc(visitor, 'ReportedUsers/bob'), { reportedBy: 'alice' }));
    await assertFails(deleteDoc(doc(visitor, 'ReportedUsers/mallory')));
  });
});
