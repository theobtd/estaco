// estaco-translation: translates a post or comment for a signed-in user.
// Paste into the Cloudflare Worker "estaco-translation".
// Secret: GOOGLE_TRANSLATE_API_KEY (as before)

const WEB_API_KEY = 'AIzaSyB1txjASKb_6VPhKBpQh_Y3hoPHsNWwZ_0'; // public, same as in the site
const MAX_CHARS = 5000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
};

// Shows up in Cloudflare's logs. Never put the text or tokens in here.
const log = (event, details = {}) => console.log(JSON.stringify({ worker: 'estaco-translation', event, ...details }));

function refuse(status, reason, uid) {
  log('refused', { uid, reason });
  return new Response(reason, { status, headers: CORS });
}

async function signedInUid(request, env) {
  const header = request.headers.get('Authorization') || '';
  if (!header.startsWith('Bearer ')) return null;
  const response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_API_KEY || WEB_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: header.slice(7) }),
  });
  if (!response.ok) return null;
  return (await response.json()).users?.[0]?.localId || null;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (request.method !== 'POST') return refuse(405, 'method-not-allowed');
    let uid;
    try {
      uid = await signedInUid(request, env);
      if (!uid) return refuse(401, 'not-signed-in');

      const { message, targetLanguage } = await request.json().catch(() => ({}));
      if (typeof message !== 'string' || !message || message.length > MAX_CHARS) return refuse(400, 'bad-message', uid);
      if (!/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(targetLanguage)) return refuse(400, 'bad-language', uid);

      const response = await fetch(`https://translation.googleapis.com/language/translate/v2?key=${env.GOOGLE_TRANSLATE_API_KEY}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: message, target: targetLanguage }),
      });
      if (!response.ok) throw new Error(`Google Translate ${response.status}`);
      const translated = (await response.json()).data.translations[0].translatedText;

      log('translated', { uid, characters: message.length, targetLanguage });
      // Same reply format as before, which the app expects
      return new Response(`Original: ${message}\nTranslated: ${translated}`, { headers: CORS });
    } catch (error) {
      console.error(JSON.stringify({ worker: 'estaco-translation', event: 'error', uid, message: error.message }));
      return new Response('server-error', { status: 500, headers: CORS });
    }
  },
};
