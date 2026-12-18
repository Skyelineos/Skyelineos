import { describe, expect, it } from '@jest/globals';
import { excludeBlacklisted, isBlacklisted, matchesBlacklistFilter } from '../blacklist';

describe('sub blacklist', () => {
  const subs = [
    { name: 'Aaron', blacklisted: true },
    { name: 'Finish Right' },
    { name: 'Wade', blacklisted: false },
  ];
  it('flags only blacklisted===true', () => {
    expect(isBlacklisted(subs[0])).toBe(true);
    expect(isBlacklisted(subs[1])).toBe(false);
    expect(isBlacklisted(null)).toBe(false);
  });
  it('excludes blacklisted from candidate lists', () => {
    expect(excludeBlacklisted(subs).map((s) => s.name)).toEqual(['Finish Right', 'Wade']);
  });
  it('filter modes', () => {
    expect(subs.filter((s) => matchesBlacklistFilter(s, 'all'))).toHaveLength(3);
    expect(subs.filter((s) => matchesBlacklistFilter(s, 'only')).map((s) => s.name)).toEqual(['Aaron']);
    expect(subs.filter((s) => matchesBlacklistFilter(s, 'hide')).map((s) => s.name)).toEqual(['Finish Right', 'Wade']);
  });
});
