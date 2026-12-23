/**
 * @jest-environment node
 *
 * QA wave 2C (Dec 17 2026): contract-total guard on CO creation,
 * staging-points-at-production guard, and regression checks that the
 * fake Admin/Settings numbers removed in this wave stay removed.
 *
 * No emulator. RUN:
 *   ./node_modules/.bin/jest client/src/lib/__tests__/qaPostLaunch.test.tsx --runInBand
 */
import { describe, test, expect } from '@jest/globals';
import { readFileSync } from 'fs';
import { join } from 'path';
import { checkContractForChangeOrder } from '@/lib/changeOrders/contractGuard';
import { assessEnvironment } from '@/lib/environmentGuard';

describe('checkContractForChangeOrder', () => {
  test('missing contract total blocks a non-zero CO (unknown is not $0)', () => {
    for (const project of [{}, { contractAmount: undefined }, { contractAmount: null }, { contractAmount: 0 }]) {
      const r = checkContractForChangeOrder(project, 5000);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.reason).toBe('missing');
        expect(r.message).toMatch(/no contract total recorded/);
      }
    }
  });

  test('budget alone is not a contract base', () => {
    const r = checkContractForChangeOrder({ budget: 800000 } as any, 5000);
    expect(r.ok).toBe(false);
  });

  test('present-but-invalid contract total blocks', () => {
    for (const contractAmount of ['850000', NaN, Infinity, true, { amount: 1 }, -5]) {
      const r = checkContractForChangeOrder({ contractAmount }, 5000);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe('invalid');
    }
  });

  test('recorded contract total allows creation, including credits', () => {
    expect(checkContractForChangeOrder({ contractAmount: 850000 }, 5000).ok).toBe(true);
    expect(checkContractForChangeOrder({ contractAmount: 850000 }, -5000).ok).toBe(true);
  });

  test('$0 CO is allowed without a contract total (mirrors server guard)', () => {
    expect(checkContractForChangeOrder({}, 0).ok).toBe(true);
    expect(checkContractForChangeOrder(null, 0).ok).toBe(true);
  });

  test('no project blocks a non-zero CO', () => {
    const r = checkContractForChangeOrder(null, 5000);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('no-project');
  });

  test('non-finite amount blocks', () => {
    expect(checkContractForChangeOrder({ contractAmount: 850000 }, NaN).ok).toBe(false);
  });

  // Dec 22, 2026 (round 9): amount is the signed delta; a credit that
  // would take the total to $0 or below blocks at creation, mirroring
  // the server approval guard. Exactly $0 is rejected ($0 = not recorded).
  test('credit >= contract total blocks (exceeds-contract); smaller credit allowed', () => {
    for (const signed of [-850000, -900000]) {
      const r = checkContractForChangeOrder({ contractAmount: 850000 }, signed);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.reason).toBe('exceeds-contract');
        expect(r.message).toMatch(/\$0 or less/);
      }
    }
    expect(checkContractForChangeOrder({ contractAmount: 850000 }, -849999).ok).toBe(true);
    // A large addition never exceeds — it only raises the total.
    expect(checkContractForChangeOrder({ contractAmount: 850000 }, 5000000).ok).toBe(true);
  });
});

describe('assessEnvironment (staging guard)', () => {
  test('staging host on the production project is flagged as production data', () => {
    const r = assessEnvironment({ hostname: 'skyelineos-staging.web.app', firebaseProjectId: 'skyelineos' });
    expect(r.kind).toBe('staging');
    if (r.kind === 'staging') {
      expect(r.pointsAtProduction).toBe(true);
      expect(r.message).toMatch(/PRODUCTION DATA/);
    }
  });

  test('staging host with missing project id defaults to production — flagged', () => {
    const r = assessEnvironment({ hostname: 'skyelineos-staging.firebaseapp.com', firebaseProjectId: undefined });
    expect(r.kind).toBe('staging');
    if (r.kind === 'staging') expect(r.pointsAtProduction).toBe(true);
  });

  test('staging host on a separate project is staging, not production', () => {
    const r = assessEnvironment({ hostname: 'skyelineos-staging.web.app', firebaseProjectId: 'skyelineos-staging' });
    expect(r.kind).toBe('staging');
    if (r.kind === 'staging') expect(r.pointsAtProduction).toBe(false);
  });

  test('preview channels and stg/test hosts on the prod project are flagged (allowlist)', () => {
    for (const hostname of ['skyelineos--pr-12.web.app', 'stg.example.com', 'test.example.com']) {
      const r = assessEnvironment({ hostname, firebaseProjectId: 'skyelineos' });
      expect(r.kind).toBe('staging');
      if (r.kind === 'staging') expect(r.pointsAtProduction).toBe(true);
    }
  });

  test('production and localhost get no staging banner', () => {
    expect(assessEnvironment({ hostname: 'skyelineos.web.app', firebaseProjectId: 'skyelineos' }).kind).toBe('production');
    expect(assessEnvironment({ hostname: 'localhost', firebaseProjectId: 'skyelineos' }).kind).toBe('development');
    expect(assessEnvironment({ hostname: 'skyelineos.firebaseapp.com', firebaseProjectId: 'skyelineos' }).kind).toBe('production');
  });
});

describe('fake numbers stay removed (AdminPortal / Settings)', () => {
  const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

  test('AdminPortal has no invented metrics, activity, or dead report buttons', () => {
    const src = read('../../pages/AdminPortal.tsx');
    for (const fake of ['1,247', '$2.4M', '99.9%', '$324,500', 'Sarah Mitchell', 'Oak Street', 'PostgreSQL', 'Generate Financial Report', 'System Online']) {
      expect(src).not.toContain(fake);
    }
    // The one real surface remains.
    expect(src).toContain('UserManagement');
  });

  test('CO creation wiring calls the guard before addDoc and fails closed', () => {
    const src = read('../../pages/ChangeOrders.tsx');
    const guardAt = src.indexOf('checkContractForChangeOrder(projectForGuard, signedAmount)');
    const addAt = src.indexOf("addDoc(collection(db, 'changeOrders')");
    expect(guardAt).toBeGreaterThan(-1);
    expect(addAt).toBeGreaterThan(guardAt);
    expect(src).toContain('Could not verify this project');
  });

  test('Settings has no fake profile, sessions, or dead weather API', () => {
    const src = read('../../pages/Settings.tsx');
    for (const fake of ['admin@skyeline.com', '(555) 123-4567', 'Boston, MA', 'Last active 2 hours ago', '/api/weather/locations', 'Two-Factor Authentication']) {
      expect(src).not.toContain(fake);
    }
    // Real surfaces remain.
    expect(src).toContain('QboConnectionCard');
    expect(src).toContain('PushNotificationsCard');
  });
});
