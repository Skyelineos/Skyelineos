import { describe, test, expect } from '@jest/globals';
import { assertDocInOrg, requireOrgAccess, TenantAuthError, TenantDb } from '../lib/tenantAuth';

function mockDb(memberships: Array<Record<string, unknown>>): TenantDb {
  return {
    collection: () => ({
      doc: () => ({ get: async () => ({ exists: false, data: () => undefined }) }),
      where: () => ({ get: async () => ({ docs: memberships.map((m) => ({ data: () => m })) }) }),
    }),
  };
}
const A = { orgId: 'orgA', uid: 'u1', role: 'gc', status: 'active' };
const B = { orgId: 'orgB', uid: 'u1', role: 'sub', status: 'active' };

describe('tenantAuth (two-org prep)', () => {
  test('single membership resolves without request', async () => {
    await expect(requireOrgAccess(mockDb([A]), 'u1')).resolves.toEqual(A);
  });
  test('forged body orgId denied: membership is truth, not request', async () => {
    await expect(requireOrgAccess(mockDb([A]), 'u1', 'orgB')).rejects.toBeInstanceOf(TenantAuthError);
  });
  test('multi-org user must select, then only own orgs', async () => {
    await expect(requireOrgAccess(mockDb([A, B]), 'u1')).rejects.toBeInstanceOf(TenantAuthError);
    await expect(requireOrgAccess(mockDb([A, B]), 'u1', 'orgB')).resolves.toEqual(B);
  });
  test('invited/disabled memberships do not grant access', async () => {
    const db = mockDb([{ ...A, status: 'invited' }, { ...B, status: 'disabled' }]);
    await expect(requireOrgAccess(db, 'u1')).rejects.toBeInstanceOf(TenantAuthError);
  });
  test('cross-org doc denied; legacy denied unless dual-read explicit', () => {
    expect(() => assertDocInOrg({ orgId: 'orgB' }, 'orgA')).toThrow(TenantAuthError);
    expect(() => assertDocInOrg({}, 'orgA')).toThrow(TenantAuthError);
    expect(() => assertDocInOrg({}, 'orgA', { allowLegacy: true })).not.toThrow();
    expect(() => assertDocInOrg({ orgId: 'orgA' }, 'orgA')).not.toThrow();
  });
});
