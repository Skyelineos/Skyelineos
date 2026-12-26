import { settingsDocId, filterRowsForActiveOrg, orgStamp } from '../settingsDoc';

describe('settingsDoc singleton scope', () => {
  test('legacy modes keep bare key, orgB scoped', () => {
    expect(settingsDocId('pipeline', null)).toBe('pipeline');
    expect(settingsDocId('pipeline', 'skyeline')).toBe('pipeline');
    expect(settingsDocId('pipeline', 'orgB')).toBe('pipeline__orgB');
  });
  test('row filter dual-read', () => {
    const rows = [{ orgId: undefined }, { orgId: 'skyeline' }, { orgId: 'orgB' }, { orgId: '' }];
    expect(filterRowsForActiveOrg(rows, null)).toHaveLength(3);
    expect(filterRowsForActiveOrg(rows, 'skyeline')).toHaveLength(3);
    expect(filterRowsForActiveOrg(rows, 'orgB')).toEqual([{ orgId: 'orgB' }]);
  });
  test('org stamp', () => {
    expect(orgStamp(null)).toEqual({});
    expect(orgStamp('orgB')).toEqual({ orgId: 'orgB' });
  });
});
