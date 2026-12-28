# Firestore rules tests

Run against a local emulator, never your real data. Needs Node 20+ and Java 21+.

```bash
cd tests
npm install
npm test
```

Merging does **not** change the live rules. To publish, paste `firestore.rules`
into Firebase console → Firestore Database → Rules → Publish.
