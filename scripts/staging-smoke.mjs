#!/usr/bin/env node
// Wave25-C, expanded Wave27: staging smoke — read-only GETs against the
// STAGING hosting site and its /api rewrite. No deploy, no sign-in, no
// writes, no secrets, and a hard guard so it can never be pointed at
// production:
//   * STAGING_SMOKE_PROJECT must be exactly "skyelineos-staging"
//   * the base URL host must be skyelineos-staging.web.app /
//     skyelineos-staging.firebaseapp.com (production hosts are refused)
//   * STAGING_SMOKE_DRY_RUN=1 prints the check plan and exits 0 without
//     any network call (used by scripts/staging-guards.test.mjs)
//
// Checks:
//   GET / + SPA deep links -> 200 HTML shell, no-cache, hashed JS+CSS assets
//   GET /assets/*.js|css   -> 200 (assets the shell points at actually serve)
//   GET /api/health        -> 200, JSON status "OK" (staging fn + Firestore)
//   GET <role-gated APIs>  -> 401 anonymous, and 401 with a bogus Bearer
//
// Honest limit: an anonymous 401 proves the outer /api auth gate is closed
// for that path; it does NOT prove the handler behind it works, nor that
// any signed-in role (gc/pm/client/designer/sub) sees the right facet.
// Signed-in facet proof needs a live TEST login (Tyler-gated).
const project = process.env.STAGING_SMOKE_PROJECT || 'skyelineos-staging';
if (project !== 'skyelineos-staging') {
  console.error(`Refused: staging smoke project must be exactly skyelineos-staging, got "${project}". Production is never smoke-tested by this script.`);
  process.exit(2);
}
const base = (process.env.STAGING_SMOKE_BASE_URL || 'https://skyelineos-staging.web.app').replace(/\/+$/, '');
let url;
try { url = new URL(base); } catch {
  console.error(`Refused: STAGING_SMOKE_BASE_URL is not a URL: "${base}"`);
  process.exit(2);
}
const allowedHosts = new Set(['skyelineos-staging.web.app', 'skyelineos-staging.firebaseapp.com']);
if (url.protocol !== 'https:' || !allowedHosts.has(url.hostname)) {
  console.error(`Refused: staging smoke host must be skyelineos-staging.web.app, got "${base}".`);
  process.exit(2);
}

// SPA routes from client/src/App.tsx that must deep-link to the shell
// (hosting rewrite ** -> /index.html). Protected ones render sign-in
// client-side; here we only prove the rewrite + shell serve.
const SPA_ROUTES = [
  '/', '/sign-in', '/dashboard', '/projects', '/projects/smoke-id/takeoff',
  '/onboarding', '/tools', '/bills', '/ap', '/learn-more', '/sms-privacy',
  '/sms-terms', '/feedback',
];
// One representative GET per role gate in functions/src (staff, gc-only,
// finance, admin, AP staff, auth-self). Anonymous must be 401 for all.
const GUARDED_APIS = [
  '/api/projects', '/api/tasks', '/api/dashboard', '/api/search',
  '/api/contacts', '/api/trades', '/api/catalog', '/api/branding',
  '/api/notifications/catalog', '/api/auth/me', '/api/auth/profile',
  '/api/estimates', '/api/financial/cash-wip', '/api/invoices',
  '/api/stripe/ach/checklist', '/api/admin/users', '/api/ai-inbox/status',
   '/api/ap/invoices', '/api/ap/summary',
  // Wave32 admin-only connection status (token-safe; anon must 401).
  '/api/qbo/admin-status', '/api/ingestionLab/oauth/calendar/status',
];

if (process.env.STAGING_SMOKE_DRY_RUN === '1') {
  console.log(JSON.stringify({ mode: 'dry-run', base, spaRoutes: SPA_ROUTES, guardedApis: GUARDED_APIS }));
  process.exit(0);
}

async function get(path, headers = {}) {
  const res = await fetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(30_000) });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

const failures = [];
function check(label, ok, detail) {
  console.log(`${ok ? '✓' : '✗'} ${label} — ${detail}`);
  if (!ok) failures.push(label);
}

let bundleMatch = null;
let cssMatch = null;
for (const route of SPA_ROUTES) {
  const page = await get(route);
  const isShell = page.text.includes('<div id="root">');
  const noCache = (page.headers.get('cache-control') || '').includes('no-cache');
  check(`GET ${route} (SPA shell)`, page.status === 200 && isShell && noCache,
    `HTTP ${page.status}, shell=${isShell}, cache-control=${page.headers.get('cache-control')}`);
  if (route === '/') {
    bundleMatch = page.text.match(/assets\/index-[^"]+\.js/);
    cssMatch = page.text.match(/assets\/index-[^"]+\.css/);
    check('GET / references hashed JS+CSS', !!bundleMatch && !!cssMatch,
      `js=${bundleMatch?.[0] || '(none)'}, css=${cssMatch?.[0] || '(none)'}`);
  }
}

for (const asset of [bundleMatch, cssMatch].filter(Boolean)) {
  const res = await get(`/${asset[0]}`);
  const immutable = (res.headers.get('cache-control') || '').includes('immutable');
  check(`GET /${asset[0]}`, res.status === 200 && res.text.length > 1000 && immutable,
    `HTTP ${res.status}, ${res.text.length} bytes, cache-control=${res.headers.get('cache-control')}`);
}

const health = await get('/api/health');
let healthJson = null;
try { healthJson = JSON.parse(health.text); } catch { /* reported below */ }
check('GET /api/health', health.status === 200 && healthJson?.status === 'OK'
  && healthJson?.services?.firestore === 'connected',
  `HTTP ${health.status} ${health.text.slice(0, 200)}`);

for (const path of GUARDED_APIS) {
  const res = await get(path);
  check(`GET ${path} (no token)`, res.status === 401,
    `HTTP ${res.status} ${res.text.slice(0, 120)}`);
}
for (const path of ['/api/projects', '/api/estimates', '/api/admin/users']) {
  const res = await get(path, { authorization: 'Bearer bogus.invalid.token' });
  check(`GET ${path} (bogus token)`, res.status === 401,
    `HTTP ${res.status} ${res.text.slice(0, 120)}`);
}

if (failures.length) {
  console.error(`staging smoke FAILED (${failures.length}): ${failures.join(', ')}`);
  process.exit(1);
}
console.log(`staging smoke OK (${SPA_ROUTES.length} SPA routes, health, ${GUARDED_APIS.length} anon-401 APIs, 3 bogus-token; read-only GETs against skyelineos-staging only)`);
