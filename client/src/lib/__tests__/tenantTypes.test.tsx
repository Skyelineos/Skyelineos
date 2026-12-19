import { sameOrg, tenantScopeFor, unclassifiedCollections, stampOrgId, assertOrgIdImmutable, orgMembershipId, SENSITIVE_TENANT_COLLECTIONS } from '../../../../shared/tenant-types';

describe('tenant Phase 0', () => {
  test('legacy missing orgId never matches', () => {
    expect(sameOrg({}, {})).toBe(false);
    expect(sameOrg({ orgId: 'a' }, { orgId: 'a' })).toBe(true);
    expect(sameOrg({ orgId: 'a' }, { orgId: 'b' })).toBe(false);
  });
  test('unknown collections block enforcement', () => {
    expect(tenantScopeFor('projects')).toBe('organization');
    expect(unclassifiedCollections(['projects', 'mystery'])).toEqual(['mystery']);
  });
  test('stampOrgId fail-closed, never restamps forgery', () => {
    expect(stampOrgId<{ name: string; orgId?: string }>({ name: 'x' }, 'orgA')).toEqual({ name: 'x', orgId: 'orgA' });
    expect(() => stampOrgId({}, '')).toThrow();
    expect(() => stampOrgId({ orgId: 'orgB' }, 'orgA')).toThrow();
    expect(() => assertOrgIdImmutable({ orgId: 'orgA' }, { orgId: 'orgB' })).toThrow();
    expect(() => assertOrgIdImmutable({}, { orgId: 'orgB' })).toThrow();
    expect(orgMembershipId('orgA', 'u1')).toBe('orgA_u1');
    expect(SENSITIVE_TENANT_COLLECTIONS).toContain('contacts');
  });
});
