// node --test scripts/mobile-audit.test.mjs
// Pure role/route logic for the mobile audit — no browser, no sign-in.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIT_ROLES,
  classifyAllowed,
  classifyForbidden,
  emailDomain,
  normalizeRole,
  routesForRole,
} from './mobile-audit.mjs';

describe('normalizeRole', () => {
  test('canonical roles pass through', () => {
    for (const r of AUDIT_ROLES) assert.equal(normalizeRole(r), r);
  });
  test('aliases resolve (case/underscore/hyphen-insensitive)', () => {
    assert.equal(normalizeRole('projectManager'), 'pm');
    assert.equal(normalizeRole('project_manager'), 'pm');
    assert.equal(normalizeRole('PM'), 'pm');
    assert.equal(normalizeRole('Subcontractor'), 'sub');
    assert.equal(normalizeRole('homeowner'), 'client');
    assert.equal(normalizeRole('pending_gc'), 'pending');
    assert.equal(normalizeRole('pending-team'), 'pending');
    assert.equal(normalizeRole(' GC '), 'gc');
  });
  test('unknown / missing roles are rejected', () => {
    assert.equal(normalizeRole('superuser'), null);
    assert.equal(normalizeRole(''), null);
    assert.equal(normalizeRole(undefined), null);
    assert.equal(normalizeRole('--dry-run'), null);
  });
});

describe('routesForRole', () => {
  test('counts per role (allowed / forbidden)', () => {
    const counts = Object.fromEntries(
      AUDIT_ROLES.map((r) => {
        const { allowed, forbidden } = routesForRole(r, 'TESTPID');
        return [r, [allowed.length, forbidden.length]];
      }),
    );
    assert.deepEqual(counts, {
      admin: [82, 0],
      gc: [67, 5],
      pm: [44, 8], // /daily moved to gc-only (API requireGcOnly)
      client: [8, 7],
      designer: [8, 6],
      sub: [6, 6],
      pending: [3, 7],
    });
  });

  test('no duplicates and allowed/forbidden never overlap', () => {
    for (const r of AUDIT_ROLES) {
      const { allowed, forbidden } = routesForRole(r, 'TESTPID');
      assert.equal(new Set(allowed).size, allowed.length, `${r} allowed dupes`);
      assert.equal(new Set(forbidden).size, forbidden.length, `${r} forbidden dupes`);
      for (const f of forbidden) assert.ok(!allowed.includes(f), `${r}: ${f} in both`);
    }
  });

  test('portal isolation: each portal role gets only its own portal', () => {
    const client = routesForRole('client', 'TESTPID');
    assert.ok(client.allowed.includes('/client-portal/selections'));
    assert.ok(client.forbidden.includes('/designer-portal'));
    assert.ok(client.forbidden.includes('/subcontractor-portal'));
    const sub = routesForRole('sub', 'TESTPID');
    assert.ok(sub.allowed.includes('/subcontractor-portal/bids'));
    assert.ok(!sub.allowed.some((r) => r.startsWith('/projects/')));
    const designer = routesForRole('designer', 'TESTPID');
    assert.ok(designer.allowed.includes('/designer-portal/selections'));
    assert.ok(designer.allowed.includes('/projects/TESTPID/takeoff'));
  });

  test('staff tiers: pm has no financials, gc has no admin-only/portals', () => {
    const pm = routesForRole('pm', 'TESTPID');
    assert.ok(!pm.allowed.includes('/financials'));
    assert.ok(pm.forbidden.includes('/projects/TESTPID/budget'));
    assert.ok(pm.allowed.includes('/dashboard'));
    const gc = routesForRole('gc', 'TESTPID');
    assert.ok(gc.allowed.includes('/financials'));
    assert.ok(!gc.allowed.includes('/users'));
    assert.ok(!gc.allowed.some((r) => r.includes('-portal')));
    const admin = routesForRole('admin', 'TESTPID');
    assert.ok(admin.allowed.includes('/users'));
    assert.ok(admin.allowed.includes('/client-portal'));
    assert.deepEqual(admin.forbidden, []);
  });

  test('pending is onboarding/unauthorized only', () => {
    const pending = routesForRole('pending', 'TESTPID');
    assert.deepEqual(pending.allowed, ['/onboarding', '/unauthorized', '/not-authorized']);
    assert.ok(pending.forbidden.includes('/dashboard'));
    assert.ok(pending.forbidden.includes('/client-portal'));
  });

  test('pid substitution and dry-run template', () => {
    assert.ok(routesForRole('gc', 'abc123').allowed.includes('/projects/abc123/budget'));
    assert.ok(routesForRole('gc').allowed.includes('/projects/<AUDIT_PID>/budget'));
  });
});

describe('classifyForbidden', () => {
  test('redirect to role home / not-authorized / sign-in passes', () => {
    assert.equal(classifyForbidden('client', '/dashboard', '/client-portal').pass, true);
    assert.equal(classifyForbidden('gc', '/users', '/projects').pass, true);
    assert.equal(classifyForbidden('pm', '/financials', '/not-authorized').pass, true);
    assert.equal(classifyForbidden('sub', '/financials', '/sign-in').pass, true);
  });
  test('pending-approval screen in place passes', () => {
    const v = classifyForbidden('pending', '/dashboard', '/dashboard', 'Access Pending Approval');
    assert.equal(v.pass, true);
  });
  test('rendering in place is a leak', () => {
    assert.equal(classifyForbidden('client', '/financials', '/financials', 'Financials').pass, false);
    assert.equal(classifyForbidden('gc', '/users', '/users', 'Users').pass, false);
  });
  test('escaping into another portal is a leak (pending_team -> client UI)', () => {
    assert.equal(classifyForbidden('pending', '/dashboard', '/client-portal').pass, false);
    assert.equal(classifyForbidden('designer', '/client-portal', '/subcontractor-portal').pass, false);
  });
});

describe('classifyAllowed', () => {
  test('rendered or harmless redirect is ok', () => {
    assert.equal(classifyAllowed('gc', '/financials', '/financials').ok, true);
    assert.equal(classifyAllowed('gc', '/finance', '/financials').ok, true);
  });
  test('bounce to not-authorized means wrong account for the role', () => {
    assert.equal(classifyAllowed('client', '/client-portal', '/not-authorized').ok, false);
    assert.equal(classifyAllowed('pm', '/dashboard', '/sign-in').ok, false);
    assert.equal(classifyAllowed('sub', '/messages', '/messages', 'Access Pending Approval').ok, false);
  });
  test('pending: pending screen ok, portal escape not ok', () => {
    assert.equal(classifyAllowed('pending', '/onboarding', '/onboarding', 'Access Pending Approval').ok, true);
    assert.equal(classifyAllowed('pending', '/unauthorized', '/unauthorized').ok, true);
    assert.equal(classifyAllowed('pending', '/onboarding', '/client-portal').ok, false);
  });
});

describe('emailDomain', () => {
  test('domain only, never the local part', () => {
    assert.equal(emailDomain('testgc@skyelineos.com'), 'skyelineos.com');
    assert.equal(emailDomain('a.b@Example.COM'), 'example.com');
    assert.equal(emailDomain('no-at-sign'), '');
    assert.equal(emailDomain(''), '');
  });
});
