// A Firestore connection that recovers by itself.
//
// Safari's engine can stop delivering data on the SDK's connection without any
// error, and phones cut the connections of apps left in the background. Reads
// then wait for ever. Pages that use openFirestore() get, for every .get():
//   - long polling, which asks again each time instead of keeping a stream open
//   - a time limit, then a new connection and another try
const isConnectionError = (error) => error.code === 'timeout' || error.code === 'unavailable';

function openFirestore() {
  const db = firebase.firestore();
  db.settings({ experimentalForceLongPolling: true, merge: true });

  const PATIENCE_MS = [5000, 10000, 20000]; // one try each
  let reconnecting = null;
  let connectedSince = 0;

  const reconnect = () => {
    reconnecting ??= (async () => {
      try {
        await db.disableNetwork();
        await db.enableNetwork();
      } catch (error) {
        console.warn('Could not reconnect:', error);
      }
      connectedSince = Date.now();
      reconnecting = null;
    })();
    return reconnecting;
  };

  const withTimeout = (promise, ms) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('Firestore did not answer'), { code: 'timeout' })), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  };

  const persistentGet = (originalGet) => async function (...args) {
    for (let attempt = 0; ; attempt++) {
      await reconnecting;
      const startedAt = Date.now();
      try {
        const result = await withTimeout(originalGet.apply(this, args), PATIENCE_MS[attempt]);
        // Offline, a search answers "nothing found" instead of failing
        if (result.empty && result.metadata.fromCache) {
          throw Object.assign(new Error('Offline'), { code: 'unavailable' });
        }
        return result;
      } catch (error) {
        if (!isConnectionError(error) || attempt === PATIENCE_MS.length - 1) throw error;
        // Several reads can fail together: only the first one reconnects
        if (startedAt >= connectedSince) await reconnect();
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }
  };
  for (const type of [firebase.firestore.Query, firebase.firestore.DocumentReference]) {
    type.prototype.get = persistentGet(type.prototype.get);
  }

  let hiddenSince = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hiddenSince = Date.now();
    else if (Date.now() - hiddenSince > 10000) reconnect();
  });
  return db;
}
