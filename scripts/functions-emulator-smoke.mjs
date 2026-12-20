#!/usr/bin/env node
// Wave25-C, expanded Wave27: functions-emulator smoke — proves the
// compiled `api` function boots in the Firebase emulator and answers a
// public route plus the auth gate across representative role-gated
// routes. Emulator ONLY: the base URL must be loopback and carry a
// demo-* project id, so this can never hit production or staging.
// FUNCTIONS_EMULATOR_DRY_RUN=1 prints the check plan, no network.
//
// Run via emulators:exec (boots functions + firestore + auth; health reads
// Firestore, the auth gate verifies tokens; Firestore emulator needs Java):
//   ./node_modules/.bin/firebase emulators:exec \
//     --project demo-skyelineos-test --only functions,firestore,auth \
//     "node scripts/functions-emulator-smoke.mjs"
// or: npm run test:functions-emulator-smoke
//
// Checks (read-only GETs, no sign-in, no writes):
//   GET {base}/api/health   -> 200, JSON status "OK"  (public liveness)
//   GET {base}<guarded>     -> 401 anonymous (staff/gc/finance/admin/AP)
//   GET {base}/api/projects -> 401 with a bogus Bearer (bad token)
//
// Honest limit: anonymous 401 proves the outer /api gate, not the handler
// or any signed-in role facet. Role proof lives in the emulator rules
// suites (isolation/two-org/wave24/wave25) and live TEST logins.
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

const GUARDED_APIS = [
  '/api/projects', '/api/tasks', '/api/dashboard', '/api/search',
  '/api/contacts', '/api/trades', '/api/catalog', '/api/auth/me',
  '/api/estimates', '/api/financial/cash-wip', '/api/invoices',
  '/api/stripe/ach/checklist', '/api/admin/users', '/api/ai-inbox/status',
  '/api/ap/invoices', '/api/ap/summary',
];

if (process.env.FUNCTIONS_EMULATOR_DRY_RUN === '1') {
  console.log(JSON.stringify({ mode: 'dry-run', base, guardedApis: GUARDED_APIS }));
  process.exit(0);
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

for (const path of GUARDED_APIS) {
  const res = await get(path);
  check(`GET ${path} (no token)`, res.status === 401, `HTTP ${res.status} ${res.text}`);
}

for (const path of ['/api/projects', '/api/estimates', '/api/admin/users']) {
  const res = await get(path, { authorization: 'Bearer not-a-real-token' });
  check(`GET ${path} (bogus token)`, res.status === 401, `HTTP ${res.status} ${res.text}`);
}

if (failures.length) {
  console.error(`functions-emulator smoke FAILED (${failures.length}): ${failures.join(', ')}`);
  process.exit(1);
}
console.log(`functions-emulator smoke OK (health, ${GUARDED_APIS.length} anon-401 APIs, 3 bogus-token; emulator only, no prod/staging touched)`);
