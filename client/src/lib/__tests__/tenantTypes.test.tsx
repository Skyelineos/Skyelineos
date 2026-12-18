import { sameOrg, tenantScopeFor, unclassifiedCollections } from '../../../../shared/tenant-types';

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
});
