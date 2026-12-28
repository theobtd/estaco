# Rules and Worker tests

Run against a local emulator, never your real data. Needs Node 20+ and Java 21+.

```bash
cd tests
npm install
npm test
```

Merging only updates the website. Deploy the rest by hand:

- `firestore.rules`: Firebase console → Firestore Database → Rules → Publish
- `storage.rules`: Firebase console → Storage → Rules → Publish
- `workers/*.mjs`: paste into the Cloudflare Worker of the same name

Each Worker logs one JSON line per action (ids and counts, never content).
See the Worker's Logs tab in Cloudflare.
