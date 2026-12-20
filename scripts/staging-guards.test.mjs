import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

function run(file, args, env={}) {
  return spawnSync(process.execPath, [file, ...args], { encoding:'utf8', env:{...process.env,...env} });
}
test('seed-staging-org refuses non-staging project', () => {
  const r = run('scripts/seed-staging-org.mjs', [], { GOOGLE_CLOUD_PROJECT:'skyelineos' });
  assert.equal(r.status, 2); assert.match(r.stderr, /must be skyelineos-staging/);
});
test('seed-staging-org dry-run writes nothing and validates roles', () => {
  const ok = run('scripts/seed-staging-org.mjs', [], { GOOGLE_CLOUD_PROJECT:'skyelineos-staging', SEED_MEMBERSHIPS_JSON:'[]' });
  assert.equal(ok.status, 0); assert.match(ok.stdout, /"mode": "dry-run"/);
  const bad = run('scripts/seed-staging-org.mjs', [], { GOOGLE_CLOUD_PROJECT:'skyelineos-staging', SEED_MEMBERSHIPS_JSON:'[{"uid":"x","role":"root"}]' });
  assert.equal(bad.status, 2);
  const dup = run('scripts/seed-staging-org.mjs', [], { GOOGLE_CLOUD_PROJECT:'skyelineos-staging', SEED_MEMBERSHIPS_JSON:'[{"uid":"x","role":"gc"},{"uid":"x","role":"gc"}]' });
  assert.equal(dup.status, 2);
});
test('tenant-backup-rehearsal refuses non-staging and execute', () => {
  const bad = run('scripts/tenant-backup-rehearsal.mjs', [], { TENANT_STAGING_PROJECT:'skyelineos' });
  assert.equal(bad.status, 2); assert.match(bad.stderr, /restore target must be exactly skyelineos-staging/);
  const exec = run('scripts/tenant-backup-rehearsal.mjs', ['--execute'], { TENANT_STAGING_PROJECT:'skyelineos-staging' });
  assert.equal(exec.status, 2); assert.match(exec.stdout, /dry-run-only/); assert.match(exec.stderr, /rehearsal execution is gated/);
});
test('staging-smoke refuses production project and host', () => {
  const badProject = run('scripts/staging-smoke.mjs', [], { STAGING_SMOKE_PROJECT: 'skyelineos' });
  assert.equal(badProject.status, 2); assert.match(badProject.stderr, /must be exactly skyelineos-staging/);
  const badHost = run('scripts/staging-smoke.mjs', [], { STAGING_SMOKE_BASE_URL: 'https://skyelineos.web.app' });
  assert.equal(badHost.status, 2); assert.match(badHost.stderr, /host must be skyelineos-staging/);
});
test('staging-smoke refuses http, lookalike hosts, and plans route+role coverage', () => {
  for (const base of ['http://skyelineos-staging.web.app',
    'https://skyelineos-staging.web.app.evil.example',
    'https://evil-skyelineos-staging.web.app']) {
    const r = run('scripts/staging-smoke.mjs', [], { STAGING_SMOKE_BASE_URL: base });
    assert.equal(r.status, 2, base); assert.match(r.stderr, /host must be skyelineos-staging/);
  }
  const dry = run('scripts/staging-smoke.mjs', [], { STAGING_SMOKE_DRY_RUN: '1' });
  assert.equal(dry.status, 0);
  const plan = JSON.parse(dry.stdout);
  assert.equal(plan.base, 'https://skyelineos-staging.web.app');
  for (const route of ['/sign-in', '/dashboard', '/projects/smoke-id/takeoff', '/onboarding', '/ap']) {
    assert.ok(plan.spaRoutes.includes(route), route);
  }
  // One anon-401 probe per role gate: staff, gc-only, finance, admin, AP.
  for (const api of ['/api/projects', '/api/estimates', '/api/financial/cash-wip',
    '/api/admin/users', '/api/ap/invoices', '/api/auth/me']) {
    assert.ok(plan.guardedApis.includes(api), api);
  }
});
test('functions-emulator-smoke dry-run plans the same role-gate matrix', () => {
  const staging = run('scripts/functions-emulator-smoke.mjs', [],
    { FUNCTIONS_EMULATOR_BASE_URL: 'https://skyelineos-staging.web.app' });
  assert.equal(staging.status, 2);
  const dry = run('scripts/functions-emulator-smoke.mjs', [], { FUNCTIONS_EMULATOR_DRY_RUN: '1' });
  assert.equal(dry.status, 0);
  const plan = JSON.parse(dry.stdout);
  assert.match(plan.base, /127\.0\.0\.1.*demo-skyelineos-test/);
  for (const api of ['/api/projects', '/api/estimates', '/api/financial/cash-wip',
    '/api/admin/users', '/api/ap/summary']) {
    assert.ok(plan.guardedApis.includes(api), api);
  }
});
test('functions-emulator-smoke refuses non-loopback and non-demo targets', () => {
  const prod = run('scripts/functions-emulator-smoke.mjs', [], { FUNCTIONS_EMULATOR_BASE_URL: 'https://skyelineos.web.app' });
  assert.equal(prod.status, 2); assert.match(prod.stderr, /loopback \+ a demo-\* project/);
  const realProject = run('scripts/functions-emulator-smoke.mjs', [], { FUNCTIONS_EMULATOR_BASE_URL: 'http://127.0.0.1:5001/skyelineos/us-central1/api' });
  assert.equal(realProject.status, 2); assert.match(realProject.stderr, /loopback \+ a demo-\* project/);
});
