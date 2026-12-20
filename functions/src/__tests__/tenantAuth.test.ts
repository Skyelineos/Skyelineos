import { describe, test, expect } from '@jest/globals';
import { assertDocInOrg, requireOrgAccess, requireRole, resolveOrgIdForWrite, TenantAuthError, TenantDb, filterRowsToOrg, orgQueryDescriptor } from '../lib/tenantAuth';

function mockDb(memberships: Array<Record<string, unknown>>): TenantDb {
  return {
    collection: () => ({
      doc: () => ({ get: async () => ({ exists: true, data: () => ({ status: 'active' }) }) }),
      where: (field: string) => ({ get: async () => { if (field !== 'userId') throw new Error('wrong field'); return { docs: memberships.map((m) => ({ id: `${m.orgId}_u1`, data: () => m })) }; } }),
    }),
  };
}
const A = { orgId: 'orgA', userId: 'u1', role: 'gc', status: 'active' };
const B = { orgId: 'orgB', userId: 'u1', role: 'sub', status: 'active' };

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
    expect(() => assertDocInOrg({}, 'orgA', { legacyOrgId: 'orgA' })).not.toThrow();
    expect(() => assertDocInOrg({}, 'orgB', { legacyOrgId: 'orgA' })).toThrow(TenantAuthError);
    expect(() => assertDocInOrg({ orgId: '' }, 'orgA')).toThrow(TenantAuthError);
    expect(() => assertDocInOrg({ orgId: 'orgA' }, 'orgA')).not.toThrow();
  });
  test('non-string body orgId and role gate', async () => {
    await expect(requireOrgAccess(mockDb([A]), 'u1', { orgId: 'orgA' })).rejects.toBeInstanceOf(TenantAuthError);
    expect(() => requireRole(A, ['gc', 'admin'])).not.toThrow();
    expect(() => requireRole(B, ['gc', 'admin'])).toThrow(TenantAuthError);
  });
  // Wave 1 (Dec 19): removed member, forged membership doc, token binding.
  test('removed member (no membership docs) denied next request', async () => {
    await expect(requireOrgAccess(mockDb([]), 'u1', 'orgA')).rejects.toBeInstanceOf(TenantAuthError);
    await expect(requireOrgAccess(mockDb([]), 'u1')).rejects.toBeInstanceOf(TenantAuthError);
  });
  test('forged membership doc (id/field mismatch) ignored', async () => {
    const db: TenantDb = {
      collection: () => ({
        doc: () => ({ get: async () => ({ exists: true, data: () => ({ status: 'active' }) }) }),
        where: () => ({ get: async () => ({ docs: [
          { id: 'orgB_someoneElse', data: () => ({ orgId: 'orgB', userId: 'u1', role: 'gc', status: 'active' }) },
          { id: 'orgA_u1', data: () => ({ orgId: 'orgA', userId: 'u2', role: 'gc', status: 'active' }) },
        ] }) }),
      }),
    };
    await expect(requireOrgAccess(db, 'u1', 'orgB')).rejects.toBeInstanceOf(TenantAuthError);
    await expect(requireOrgAccess(db, 'u1', 'orgA')).rejects.toBeInstanceOf(TenantAuthError);
  });
  test('shared sub: role is per-org, org B role never leaks into org A', async () => {
    const inA = await requireOrgAccess(mockDb([A, B]), 'u1', 'orgA');
    const inB = await requireOrgAccess(mockDb([A, B]), 'u1', 'orgB');
    expect(() => requireRole(inA, ['gc'])).not.toThrow();
    expect(() => requireRole(inB, ['gc'])).toThrow(TenantAuthError);
  });
  test('token doc bound to its org: A token never opens B doc', () => {
    const token = { orgId: 'orgA', projectId: 'pA' };
    expect(() => assertDocInOrg(token, 'orgA')).not.toThrow();
    expect(() => assertDocInOrg(token, 'orgB')).toThrow(TenantAuthError);
    // Legacy token (no orgId) only inside dual-read for the legacy org.
    expect(() => assertDocInOrg({ projectId: 'pA' }, 'orgB', { legacyOrgId: 'orgA' })).toThrow(TenantAuthError);
  });
});

describe('resolveOrgIdForWrite (prep stamping)', () => {
  const dbWith = (projectOrgId: unknown, memberships: Array<Record<string, unknown>>): TenantDb => ({
    collection: (name: string) => ({
      doc: () => ({ get: async () => name === 'projects'
        ? { exists: true, data: () => ({ orgId: projectOrgId }) }
        : { exists: true, data: () => ({ status: 'active' }) } }),
      where: () => ({ get: async () => ({ docs: memberships.map((m) => ({ id: `${m.orgId}_u1`, data: () => m })) }) }),
    }),
  });
  test('wave9: parent/project org stamps only if caller member (or legacy no-membership)', async () => {
    await expect(resolveOrgIdForWrite(dbWith('orgA', [A]), { parentOrgId: 'orgA', projectId: 'p1', uid: 'u1' })).resolves.toBe('orgA');
    await expect(resolveOrgIdForWrite(dbWith('orgP', [A]), { parentOrgId: 'orgParent', uid: 'u1' })).resolves.toBeUndefined();
    await expect(resolveOrgIdForWrite(dbWith('orgP', [A]), { projectId: 'p1', uid: 'u1' })).resolves.toBeUndefined();
    await expect(resolveOrgIdForWrite(dbWith('orgP', []), { projectId: 'p1', uid: 'u1' })).resolves.toBe('orgP');
  });
  test('single membership stamps; zero or many omit (legacy shape)', async () => {
    // wave9: legacy project + uid must NOT uid-fallback (mismatch)
    await expect(resolveOrgIdForWrite(dbWith(undefined, [A]), { projectId: 'p1', uid: 'u1' })).resolves.toBeUndefined();
    await expect(resolveOrgIdForWrite(dbWith(undefined, [A]), { uid: 'u1' })).resolves.toBe('orgA');
    await expect(resolveOrgIdForWrite(dbWith(undefined, []), { uid: 'u1' })).resolves.toBeUndefined();
    await expect(resolveOrgIdForWrite(dbWith(undefined, [A, B]), { uid: 'u1' })).resolves.toBeUndefined();
    await expect(resolveOrgIdForWrite(dbWith(undefined, [A]), {})).resolves.toBeUndefined();
  });
  test('non-string parent orgId ignored, never throws', async () => {
    await expect(resolveOrgIdForWrite(dbWith(undefined, [A]), { parentOrgId: { orgId: 'orgB' }, uid: 'u1' })).resolves.toBe('orgA');
  });
});

describe('wave5 tenant query prep', () => {
  test('filterRowsToOrg drops other-org, legacy only legacy org', () => {
    const rows = [{ orgId: 'a' }, { orgId: 'b' }, {}];
    expect(filterRowsToOrg(rows, 'a', { legacyOrgId: 'a' })).toHaveLength(2);
    expect(filterRowsToOrg(rows, 'b', { legacyOrgId: 'a' })).toHaveLength(1);
  });
  test('descriptor requires org', () => {
    expect(orgQueryDescriptor('contacts', 'a').where[0]).toEqual(['orgId', '==', 'a']);
    expect(() => orgQueryDescriptor('contacts', '')).toThrow();
  });
});

import { resolveCallerOrgId, filterDocsForOrg } from '../lib/tenantAuth';
describe('wave6 dual-read org', () => {
  test('no membership null, filter legacy', async () => {
    expect(await resolveCallerOrgId(mockDb([]), 'u1')).toBeNull();
    const rows=[{orgId:'skyeline'},{orgId:'b'},{}];
    expect(filterDocsForOrg(rows,null)).toEqual([{orgId:'skyeline'},{}]); // wave15: other-org stamped dropped in legacy-null
    expect(filterDocsForOrg(rows,'skyeline')).toHaveLength(2);
    // orgB member must NOT receive legacy (no-orgId) Skyeline docs
    expect(filterDocsForOrg(rows,'b')).toEqual([{orgId:'b'}]);
    expect(filterDocsForOrg(rows,'skyeline')).toEqual([{orgId:'skyeline'},{}]);
  });
});

import { filterFinancialRowsForOrg } from '../lib/tenantAuth';
describe('wave9 financial shadow filter', () => {
  const map = new Map<string, string | null>([['pA', 'orgA'], ['pLegacy', null]]);
  const rows = [
    { id: 'ownA', orgId: 'orgA', projectId: 'pA' },
    { id: 'inheritA', projectId: 'pA' },
    { id: 'mismatch', orgId: 'orgB', projectId: 'pA' },
    { id: 'legacyProj', projectId: 'pLegacy' },
    { id: 'unassigned' },
    { id: 'unknownProj', projectId: 'nope' },
    { id: 'ownB', orgId: 'orgB' },
  ];
  test('legacy mode drops other-org stamped rows (wave15)', () => {
    expect(filterFinancialRowsForOrg(rows, null, map).map(r => r.id))
      .toEqual(['legacyProj', 'unassigned', 'unknownProj']); // inheritA = orgA project, dropped
  });
  test('orgA sees own+inherited only', () => {
    expect(filterFinancialRowsForOrg(rows, 'orgA', map).map(r => r.id)).toEqual(['ownA', 'inheritA']);
  });
  test('legacy org sees legacy+unassigned, not orgA/B', () => {
    expect(filterFinancialRowsForOrg(rows, 'skyeline', map).map(r => r.id)).toEqual(['legacyProj', 'unassigned', 'unknownProj']);
  });
});
