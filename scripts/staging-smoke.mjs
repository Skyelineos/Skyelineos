#!/usr/bin/env node
// Wave25-C: staging smoke — read-only GETs against the STAGING hosting site
// and its /api/health rewrite. No deploy, no sign-in, no writes, no secrets,
// and a hard guard so it can never be pointed at production:
//   * STAGING_SMOKE_PROJECT must be exactly "skyelineos-staging"
//   * the base URL host must be skyelineos-staging.web.app /
//     skyelineos-staging.firebaseapp.com (production hosts are refused)
//
// Checks:
//   GET /              -> 200 HTML shell referencing a hashed JS bundle
//   GET /assets/*.js   -> 200 (the bundle the shell points at actually serves)
//   GET /api/health    -> 200, JSON status "OK" (staging function + Firestore)
//   GET /api/projects  -> 401 (auth gate closed to anonymous callers)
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

async function get(path) {
  const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(30_000) });
  return { status: res.status, text: await res.text() };
}

const failures = [];
function check(label, ok, detail) {
  console.log(`${ok ? '✓' : '✗'} ${label} — ${detail}`);
  if (!ok) failures.push(label);
}

const shell = await get('/');
const bundleMatch = shell.text.match(/assets\/index-[^"]+\.js/);
check('GET / (hosting shell)', shell.status === 200 && !!bundleMatch,
  `HTTP ${shell.status}, bundle ${bundleMatch?.[0] || '(none found)'}`);

if (bundleMatch) {
  const bundle = await get(`/${bundleMatch[0]}`);
  check(`GET /${bundleMatch[0]}`, bundle.status === 200 && bundle.text.length > 1000,
    `HTTP ${bundle.status}, ${bundle.text.length} bytes`);
}

const health = await get('/api/health');
let healthJson = null;
try { healthJson = JSON.parse(health.text); } catch { /* reported below */ }
check('GET /api/health', health.status === 200 && healthJson?.status === 'OK',
  `HTTP ${health.status} ${health.text.slice(0, 200)}`);

const guarded = await get('/api/projects');
check('GET /api/projects (no token)', guarded.status === 401,
  `HTTP ${guarded.status} ${guarded.text.slice(0, 200)}`);

if (failures.length) {
  console.error(`staging smoke FAILED: ${failures.join(', ')}`);
  process.exit(1);
}
console.log('staging smoke OK (read-only GETs against skyelineos-staging only)');
