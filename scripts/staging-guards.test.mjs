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
