#!/usr/bin/env node
// Wave26-A / PR #171 (Claude NO-GO P1-A2): proves a real multipart POST
// survives the compiled `api` function in the Firebase emulator —
// i.e. multer/busboy can read the body in the gen2 onRequest runtime
// (stream intact; express.json/urlencoded skip multipart) — and that
// the subcontractor-document route writes Firestore + Storage and
// deletes coherently. Emulator ONLY: loopback + demo-* project, same
// guard as functions-emulator-smoke.mjs, so this can never touch
// production or staging.
//
// Run (functions must be built first — emulators load functions/lib):
//   ./node_modules/.bin/tsc -p functions/tsconfig.json
//   ./node_modules/.bin/firebase emulators:exec \
//     --project demo-skyelineos-test --only functions,firestore,auth,storage \
//     "node scripts/subcontractor-documents-emulator-smoke.mjs"
// or: npm run test:subdocs-emulator-smoke
//
// Flow: sign up a GC in the Auth emulator, seed users/{uid} (role gc)
// + a subcontractor contact via the Firestore emulator REST API
// (owner token), POST a PDF as multipart/form-data, assert the
// response + stored entry, GET status, DELETE, assert cleared.
// Signed URLs may be null in the emulator (no signing credentials);
// the route treats that as non-fatal, and so does this smoke.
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
  console.error(`Refused: emulator smoke must target loopback + a demo-* project, got "${base}".`);
  process.exit(2);
}
const host = url.hostname === '::1' ? '[::1]' : url.hostname;
const authBase = `http://${host}:9099`;
const firestoreBase = `http://${host}:8080/v1/projects/${project}/databases/(default)/documents`;

const failures = [];
function check(label, ok, detail) {
  console.log(`${ok ? '✓' : '✗'} ${label} — ${detail}`);
  if (!ok) failures.push(label);
}

async function jsonFetch(target, options = {}) {
  const res = await fetch(target, { ...options, signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* reported by caller */ }
  return { status: res.status, json, text: text.slice(0, 400) };
}

// 1. GC user in the Auth emulator (auth_time is now, past the cutoff).
const signUp = await jsonFetch(
  `${authBase}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=fake-api-key`,
  {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: 'gc-smoke@example.test', password: 'smoke-password-1', returnSecureToken: true,
    }),
  },
);
check('auth emulator signUp', signUp.status === 200 && !!signUp.json?.idToken,
  `HTTP ${signUp.status} ${signUp.text}`);
if (!signUp.json?.idToken) process.exit(1);
const { localId: uid, idToken } = signUp.json;

// 2. Seed profile + contact (Firestore emulator owner token bypasses rules).
async function seedDoc(path, fields) {
  const res = await jsonFetch(`${firestoreBase}/${path}`, {
    method: 'PATCH',
    headers: { authorization: 'Bearer owner', 'content-type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  check(`seed ${path}`, res.status === 200, `HTTP ${res.status} ${res.text}`);
  return res;
}
await seedDoc(`users/${uid}`, {
  role: { stringValue: 'gc' },
  email: { stringValue: 'gc-smoke@example.test' },
});
await seedDoc('contacts/smoke-sub-1', {
  role: { stringValue: 'subcontractor' },
  name: { stringValue: 'Smoke Sub' },
});

// 3. Real multipart POST through the compiled function (multer proof).
const form = new FormData();
form.append('documentType', 'w9');
form.append('file', new Blob(['%PDF-1.7\n% smoke\n'], { type: 'application/pdf' }), 'w9.pdf');
const post = await jsonFetch(`${base}/api/contacts/smoke-sub-1/documents`, {
  method: 'POST',
  headers: { authorization: `Bearer ${idToken}` },
  body: form,
});
check('POST documents (multipart PDF)', post.status === 200 && post.json?.w9Uploaded === true,
  `HTTP ${post.status} ${post.text}`);

// 4. Stored entry is a private contact-documents path, flag set.
const contact = await jsonFetch(`${firestoreBase}/contacts/smoke-sub-1`, {
  headers: { authorization: 'Bearer owner' },
});
const entry = contact.json?.fields?.subcontractorDocuments?.mapValue?.fields?.w9?.mapValue?.fields;
const storagePath = entry?.storagePath?.stringValue || '';
check('contact stores private storage path + flag',
  /^contact-documents\/legacy\/smoke-sub-1\/w9-\d+-[0-9a-f]+\.pdf$/.test(storagePath)
    && contact.json?.fields?.w9Uploaded?.booleanValue === true,
  `storagePath=${storagePath || '(none)'}`);

// 5. GET status, then DELETE and confirm cleared.
const got = await jsonFetch(`${base}/api/contacts/smoke-sub-1/documents`, {
  headers: { authorization: `Bearer ${idToken}` },
});
check('GET documents', got.status === 200 && got.json?.w9Uploaded === true,
  `HTTP ${got.status} ${got.text}`);

const del = await jsonFetch(`${base}/api/contacts/smoke-sub-1/documents/w9`, {
  method: 'DELETE',
  headers: { authorization: `Bearer ${idToken}` },
});
check('DELETE documents/w9', del.status === 200 && del.json?.w9Uploaded === false
  && del.json?.w9FileUrl === null, `HTTP ${del.status} ${del.text}`);

if (failures.length) {
  console.error(`subcontractor-documents emulator smoke FAILED: ${failures.join(', ')}`);
  process.exit(1);
}
console.log('subcontractor-documents emulator smoke OK (emulator only, no prod/staging touched)');
