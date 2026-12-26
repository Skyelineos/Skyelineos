/**
 * @jest-environment node
 *
 * Contacts sort-by-trade smoke tests (Dec 16 ship, tested Dec 17, 2026).
 * Pins: alphabetical trade groups, "No Trade" last, company-then-name
 * inside a group, trades[] beating the legacy trade field, blank trades
 * ignored, case variants forming ONE group (the bug this round fixed:
 * 'Framing'/'framing' rendered two headers with split counts), stable
 * order for equal keys, and no input mutation.
 */
import { describe, test, expect } from '@jest/globals';
import {
  contactTrades,
  primaryTrade,
  primaryTradeKey,
  sortContacts,
  tradeGroupCounts,
  NO_TRADE_LABEL,
} from '../contactSort';

const c = (over: Record<string, any>) => ({ name: '', email: '', ...over });

describe('contactTrades / primaryTrade', () => {
  test('trades[] is source of truth over legacy trade', () => {
    expect(contactTrades(c({ trades: ['HVAC', 'Plumbing'], trade: 'Framing' })))
      .toEqual(['HVAC', 'Plumbing']);
    expect(primaryTrade(c({ trades: ['HVAC'], trade: 'Framing' }))).toBe('HVAC');
  });

  test('legacy trade is the fallback; blanks are ignored', () => {
    expect(contactTrades(c({ trades: ['  ', ''], trade: ' Framing ' }))).toEqual(['Framing']);
    expect(contactTrades(c({ trade: '  ' }))).toEqual([]);
    expect(primaryTrade(c({}))).toBe(NO_TRADE_LABEL);
  });
});

describe('sortContacts by trade', () => {
  const contacts = [
    c({ name: 'Zed', company: 'Zeta Plumbing', trade: 'Plumbing' }),
    c({ name: 'Amy', company: 'Acme', trades: ['framing'] }),
    c({ name: 'Bob', company: 'BuildCo', trades: ['Framing'] }),
    c({ name: 'NoTrade Ned', company: 'AAA', role: 'client' }),
    c({ name: 'Eve', company: 'Volt', trade: 'Electrical' }),
    c({ name: 'Al', company: 'Acme', trades: ['Framing'] }),
  ];

  test('groups alphabetical, No Trade last, company then name inside group', () => {
    const sorted = sortContacts(contacts, 'trade');
    expect(sorted.map((x) => x.name)).toEqual([
      'Eve',        // Electrical
      'Al', 'Amy',  // Framing group, Acme (Al before Amy by name)
      'Bob',        // Framing group, BuildCo
      'Zed',        // Plumbing
      'NoTrade Ned',// No Trade always last, even with company AAA
    ]);
  });

  test('case variants are one group with one count', () => {
    const counts = tradeGroupCounts(contacts);
    expect(counts.get('framing')).toBe(3);
    expect(counts.get(primaryTradeKey(c({ trades: ['FRAMING'] })))).toBe(3);
    expect(counts.get(NO_TRADE_LABEL.toLowerCase())).toBe(1);
    // Group keys are contiguous in the sorted output (one header).
    const keys = sortContacts(contacts, 'trade').map(primaryTradeKey);
    expect(keys).toEqual([
      'electrical', 'framing', 'framing', 'framing', 'plumbing',
      NO_TRADE_LABEL.toLowerCase(),
    ]);
  });

  test('stable for equal keys and does not mutate the input', () => {
    const input = [
      c({ name: 'Same', company: 'Acme', trade: 'HVAC', tag: 1 }),
      c({ name: 'Same', company: 'Acme', trade: 'HVAC', tag: 2 }),
      c({ name: 'Same', company: 'Acme', trade: 'HVAC', tag: 3 }),
    ];
    const sorted = sortContacts(input, 'trade');
    expect(sorted.map((x: any) => x.tag)).toEqual([1, 2, 3]);
    expect(input.map((x: any) => x.tag)).toEqual([1, 2, 3]);
    expect(sorted).not.toBe(input);
  });
});

describe('sortContacts by name / company (regression)', () => {
  test('name sort is case-insensitive, email fallback', () => {
    const sorted = sortContacts([
      c({ name: 'bob' }), c({ name: '', email: 'amy@x.com' }), c({ name: 'Cid' }),
    ], 'name');
    expect(sorted.map((x) => x.name || x.email)).toEqual(['amy@x.com', 'bob', 'Cid']);
  });

  test('company sort puts no-company last', () => {
    const sorted = sortContacts([
      c({ name: 'A', company: '' }), c({ name: 'B', company: 'Zeta' }),
      c({ name: 'C', company: 'acme' }),
    ], 'company');
    expect(sorted.map((x) => x.name)).toEqual(['C', 'B', 'A']);
  });
});
