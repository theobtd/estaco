const fs = require('node:fs');
const path = require('node:path');
const { test, before, after } = require('node:test');
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const { ref, uploadBytes, deleteObject, getMetadata, listAll } = require('firebase/storage');

let env, alice, mallory, visitor;
const image = { contentType: 'image/png' };
const bytes = new Uint8Array([1, 2, 3]);

before(async () => {
  env = await initializeTestEnvironment({
    projectId: 'demo-estaco',
    storage: { rules: fs.readFileSync(path.join(__dirname, '..', 'storage.rules'), 'utf8') },
  });
  await env.clearStorage();
  await env.withSecurityRulesDisabled(async (context) => {
    await uploadBytes(ref(context.storage(), 'images/old.png'), bytes, image);
  });
  alice = env.authenticatedContext('alice').storage();
  mallory = env.authenticatedContext('mallory').storage();
  visitor = env.unauthenticatedContext().storage();
});
after(() => env.cleanup());

test('profile pictures belong to their owner', async () => {
  await assertSucceeds(uploadBytes(ref(alice, 'profilePictures/alice'), bytes, image));
  await assertSucceeds(uploadBytes(ref(alice, 'profilePictures/alice'), bytes, image));
  await assertFails(uploadBytes(ref(mallory, 'profilePictures/alice'), bytes, image));
  await assertFails(deleteObject(ref(mallory, 'profilePictures/alice')));
  await assertFails(getMetadata(ref(mallory, 'profilePictures/alice')));
  await assertSucceeds(getMetadata(ref(alice, 'profilePictures/alice')));
  await assertFails(uploadBytes(ref(alice, 'profilePictures/alice'), bytes, { contentType: 'text/html' }));
});

test('post media: own folder only, no overwriting, only the owner deletes', async () => {
  await assertSucceeds(uploadBytes(ref(alice, 'images/alice/a.png'), bytes, image));
  await assertSucceeds(uploadBytes(ref(alice, 'videos/alice/a.mov'), bytes, { contentType: 'video/quicktime' }));
  await assertSucceeds(getMetadata(ref(mallory, 'images/alice/a.png')));
  await assertFails(uploadBytes(ref(alice, 'images/alice/a.png'), bytes, image));
  await assertFails(uploadBytes(ref(mallory, 'images/alice/b.png'), bytes, image));
  await assertFails(deleteObject(ref(mallory, 'images/alice/a.png')));
  await assertFails(getMetadata(ref(visitor, 'images/alice/a.png')));
  await assertFails(listAll(ref(mallory, 'images/alice')));
  await assertSucceeds(deleteObject(ref(alice, 'images/alice/a.png')));
});

test('older files cannot be replaced or listed, and can still be deleted', async () => {
  await assertFails(uploadBytes(ref(mallory, 'images/old.png'), bytes, image));
  await assertFails(uploadBytes(ref(mallory, 'images/new.png'), bytes, image));
  await assertFails(listAll(ref(mallory, 'images')));
  await assertFails(uploadBytes(ref(mallory, 'anything/else/x'), bytes, image));
  await assertSucceeds(deleteObject(ref(alice, 'images/old.png')));
});
