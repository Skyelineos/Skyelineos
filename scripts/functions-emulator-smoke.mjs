#!/usr/bin/env node
// Wave25-C: functions-emulator smoke — proves the compiled `api` function
// boots in the Firebase emulator and answers both a public route and a
// guarded route. Emulator ONLY: the base URL must be loopback and carry a
// demo-* project id, so this can never hit production or staging.
//
// Run via emulators:exec (boots functions + firestore + auth; health reads
// Firestore, the auth gate verifies tokens):
//   ./node_modules/.bin/firebase emulators:exec \
//     --project demo-skyelineos-test --only functions,firestore,auth \
//     "node scripts/functions-emulator-smoke.mjs"
// or: npm run test:functions-emulator-smoke
//
// Checks (read-only GETs, no sign-in, no writes):
//   GET {base}/api/health    -> 200, JSON status "OK"   (public liveness)
//   GET {base}/api/projects  -> 401                     (auth gate, no token)
//   GET {base}/api/projects  -> 401 with a bogus Bearer (auth gate, bad token)
const base = (process.env.FUNCTIONS_EMULATOR_BASE_URL
  || 'http://127.0.0.1:5001/demo-skyelineos-test/us-central1/api').replace(/\/+$/, '');

let url;
try { url = new URL(base); } catch {
  console.error(`Refused: FUNCTIONS_EMULATOR_BASE_URL is not a URL: "${base}"`);
  process.exit(2);
}
const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
const project = url.pathname.split('/').filter(Boolean)[0] || '';
if (!loopback || !project.startsWith('demo-')) {
  console.error(`Refused: emulator smoke must target loopback + a demo-* project, got "${base}". Production/staging smoke is a separate, guarded script.`);
  process.exit(2);
}

async function get(path, headers = {}) {
  const res = await fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* reported by caller */ }
  return { status: res.status, json, text: text.slice(0, 300) };
}

const failures = [];
function check(label, ok, detail) {
  console.log(`${ok ? '✓' : '✗'} ${label} — ${detail}`);
  if (!ok) failures.push(label);
}

const health = await get('/api/health');
check('GET /api/health (public)', health.status === 200 && health.json?.status === 'OK',
  `HTTP ${health.status} ${health.text}`);

const guarded = await get('/api/projects');
check('GET /api/projects (no token)', guarded.status === 401,
  `HTTP ${guarded.status} ${guarded.text}`);

const bogus = await get('/api/projects', { authorization: 'Bearer not-a-real-token' });
check('GET /api/projects (bogus token)', bogus.status === 401,
  `HTTP ${bogus.status} ${bogus.text}`);

if (failures.length) {
  console.error(`functions-emulator smoke FAILED: ${failures.join(', ')}`);
  process.exit(1);
}
console.log('functions-emulator smoke OK (emulator only, no prod/staging touched)');
