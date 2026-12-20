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

import { resolveClientOrg, mergeDualRead, LEGACY_ORG_ID } from '../../../../shared/tenant-types';
import { designerClearingFields, designerUidsToRemove, shouldClearDesignerAuth } from '../designerRemoval';
describe('wave13 client membership resolver', () => {
  const m = (orgId: string, over: any = {}) => ({ id: `${orgId}_u1`, orgId, userId: 'u1', role: 'gc', status: 'active', ...over });
  test('0 legacy only explicit, 1 active, many needs-selection, forged deny', () => {
    expect(resolveClientOrg([], 'u1').status).toBe('deny');
    expect(resolveClientOrg([], 'u1', { legacyMode: true })).toMatchObject({ status: 'legacy', activeOrgId: LEGACY_ORG_ID });
    expect(resolveClientOrg([m('orgA')], 'u1').activeOrgId).toBe('orgA');
    expect(resolveClientOrg([m('orgA'), m('orgB')], 'u1').status).toBe('needs-selection');
    expect(resolveClientOrg([m('orgA'), m('orgB')], 'u1', { requestedOrgId: 'orgB' }).activeOrgId).toBe('orgB');
    expect(resolveClientOrg([m('orgA')], 'u1', { requestedOrgId: 'orgB' }).status).toBe('deny');
    expect(resolveClientOrg([m('orgA')], 'u1', { requestedOrgId: 42 }).status).toBe('deny');
  });
  test('disabled/invited/malformed/mismatch/duplicate filtered', () => {
    const docs: any[] = [m('orgA', { status: 'disabled' }), m('orgB', { status: 'invited' }),
      { id: 'wrong', orgId: 'orgC', userId: 'u1', role: 'gc', status: 'active' },
      m('orgD', { userId: 'u2' }), m('orgE'), m('orgE')];
    const r = resolveClientOrg(docs, 'u1');
    expect(r.memberships.map(x => x.orgId)).toEqual(['orgE']);
  });
  test('mergeDualRead dedupes, drops other/malformed, legacy only legacy org', () => {
    const org: any[] = [{ id: '1', orgId: 'skyeline' }, { id: '2', orgId: 'orgB' }, { id: '3', orgId: 7 }];
    const leg: any[] = [{ id: '1' }, { id: '4' }, { id: '5', orgId: 'orgB' }];
    expect(mergeDualRead(org, leg, 'skyeline').map(x => x.id)).toEqual(['1', '4']);
    expect(mergeDualRead(org, leg, 'orgB').map(x => x.id)).toEqual(['2']);
    expect(dualReadVisible({ orgId: 7 as any }, 'orgA', { legacyOrgId: 'orgA' })).toBe(false);
    expect(dualReadVisible(null as any, 'orgA')).toBe(false);
  });
  test('designer removal clears auth representations', () => {
    expect(designerClearingFields({})).toEqual({ assignedDesignerId: null, assignedDesignerName: '', designerId: null });
    expect(designerUidsToRemove({ assignedDesignerId: 'd1', designerId: 'd2' })).toEqual(['d1', 'd2']);
    expect(shouldClearDesignerAuth('none', 'select', 'c1', '')).toBe(true);
    expect(shouldClearDesignerAuth('select', 'select', 'c1', 'c2')).toBe(true);
    expect(shouldClearDesignerAuth('select', 'select', 'c1', 'c1')).toBe(false);
    expect(shouldClearDesignerAuth('', '', '', '')).toBe(false);
  });
});
