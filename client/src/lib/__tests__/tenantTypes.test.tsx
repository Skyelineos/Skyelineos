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

import { dualReadVisible, tenantQueryPlan } from '../../../../shared/tenant-types';
describe('dual-read + query plan prep', () => {
  test('legacy visible only to the legacy org, only in window', () => {
    expect(dualReadVisible({}, 'orgA', { legacyOrgId: 'orgA' })).toBe(true);
    expect(dualReadVisible({}, 'orgB', { legacyOrgId: 'orgA' })).toBe(false);
    expect(dualReadVisible({}, 'orgA')).toBe(false);
    expect(dualReadVisible({ orgId: 'orgB' }, 'orgA', { legacyOrgId: 'orgA' })).toBe(false);
    expect(dualReadVisible({ orgId: 'orgA' }, 'orgA')).toBe(true);
  });
  test('query plan filters tenant collections, leaves global alone', () => {
    expect(tenantQueryPlan('contacts', 'orgA', { dualRead: true }).filters)
      .toEqual([{ field: 'orgId', op: '==', value: 'orgA' }]);
    expect(tenantQueryPlan('contacts', 'orgA').dualReadMerge).toBe(false);
    expect(tenantQueryPlan('costCodes', 'orgA').filters).toEqual([]);
    expect(() => tenantQueryPlan('projects', '')).toThrow();
  });
});
