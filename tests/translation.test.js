const path = require('node:path');
const assert = require('node:assert');
const { test, before, after } = require('node:test');

const realFetch = global.fetch;
let worker, sentToGoogle;

before(async () => {
  worker = (await import(path.join(__dirname, '..', 'workers', 'estaco-translation.mjs'))).default;
  global.fetch = async (url, options) => {
    if (String(url).startsWith('https://identitytoolkit.googleapis.com')) {
      return JSON.parse(options.body).idToken === 'good'
        ? Response.json({ users: [{ localId: 'alice' }] }) : Response.json({}, { status: 400 });
    }
    sentToGoogle.push(JSON.parse(options.body));
    return Response.json({ data: { translations: [{ translatedText: 'bonjour' }] } });
  };
});
after(() => { global.fetch = realFetch; });

async function call(token, body) {
  sentToGoogle = [];
  const response = await worker.fetch(new Request('https://worker.test', {
    method: 'POST', headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body),
  }), {});
  return { status: response.status, text: await response.text() };
}

test('a signed-in user gets a translation', async () => {
  const result = await call('good', { message: 'hello', targetLanguage: 'fr' });
  assert.strictEqual(result.text, 'Original: hello\nTranslated: bonjour');
});

test('nothing reaches Google without a login or with bad input', async () => {
  const good = { message: 'hello', targetLanguage: 'fr' };
  for (const [token, body, status] of [
    [null, good, 401], ['forged', good, 401],
    ['good', { ...good, message: 'x'.repeat(5001) }, 400], ['good', { ...good, targetLanguage: 'x&y' }, 400],
  ]) {
    assert.strictEqual((await call(token, body)).status, status);
    assert.deepStrictEqual(sentToGoogle, []);
  }
});
