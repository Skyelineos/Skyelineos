/**
 * @jest-environment node
 *
 * Learned rates v1 — pure decomposition / approval-gate tests.
 * No emulator. RUN: ./node_modules/.bin/jest client/src/lib/learnedRates --runInBand
 */
import { describe, test, expect } from '@jest/globals';
import {
  isLearnableBid,
  decomposeBid,
  decomposeBids,
  matchCostCode,
  approveRecord,
  rejectRecord,
  assignCostCode,
  summarizeApprovedRates,
  findRateReference,
  type BidLike,
  type CostCodeLike,
} from '../learnedRates';

const CATALOG: CostCodeLike[] = [
  { code: '06-100', item: 'Framing - Walls', bidPackage: 'Framing', active: true },
  { code: '06-200', item: 'Framing - Roof', bidPackage: 'Framing', active: true },
  { code: '15-100', item: 'Plumbing Rough-In', bidPackage: 'Plumbing', active: true },
  { code: '09-100', item: 'Drywall Hang and Finish', bidPackage: 'Drywall', active: true },
  { code: '99-999', item: 'Retired Code', bidPackage: 'Plumbing', active: false },
];

const awarded: BidLike = {
  id: 'bid1',
  projectId: 'p1',
  projectName: 'Gardanier',
  trade: 'Plumbing',
  subCompany: 'Told Plumbing',
  status: 'awarded',
  lineItems: [
    { id: 'a', description: 'Plumbing rough-in', qty: 3200, unit: 'sq ft', total: 19200 },
    { id: 'b', description: 'Water heater', qty: 2, unit: 'ea', unitCost: 1450, total: 2900 },
    { id: 'c', description: 'Allowance placeholder', qty: 1, unit: 'lump sum', total: 0 },
  ],
  totalAmount: 22100,
};

describe('isLearnableBid — awarded/manual only, never dead', () => {
  test('awarded portal bid counts', () => {
    expect(isLearnableBid({ id: 'x', status: 'awarded' })).toBe(true);
  });
  test('manual received bid counts', () => {
    expect(isLearnableBid({ id: 'x', status: 'received', submissionMethod: 'manual' })).toBe(true);
  });
  test('un-awarded portal bid does NOT count', () => {
    expect(isLearnableBid({ id: 'x', status: 'received', submittedViaPortal: true } as BidLike)).toBe(false);
  });
  test('selected_pending_paperwork alone does not count (not awarded yet)', () => {
    expect(isLearnableBid({ id: 'x', status: 'selected_pending_paperwork' })).toBe(false);
  });
  test('declined manual bid never counts', () => {
    expect(isLearnableBid({ id: 'x', status: 'declined', submissionMethod: 'manual' })).toBe(false);
  });
  test('missing id / empty bid', () => {
    expect(isLearnableBid({ id: '', status: 'awarded' })).toBe(false);
  });
});

describe('decomposeBid', () => {
  test('one pending record per priced line; zero lines skipped; numbers copied', () => {
    const recs = decomposeBid(awarded, CATALOG);
    expect(recs).toHaveLength(2);
    expect(recs.every((r) => r.status === 'pending')).toBe(true);
    expect(recs.every((r) => r.approvedBy === null)).toBe(true);
    // total/qty when no unitCost stated
    expect(recs[0].unitRate).toBe(6);
    expect(recs[0].lineTotal).toBe(19200);
    // stated unitCost wins
    expect(recs[1].unitRate).toBe(1450);
    expect(recs[0].sourceMethod).toBe('awarded');
    expect(recs[0].vendorName).toBe('Told Plumbing');
  });

  test('deterministic ids — re-scan collides, never duplicates', () => {
    const a = decomposeBid(awarded, CATALOG).map((r) => r.id);
    const b = decomposeBid(awarded, CATALOG).map((r) => r.id);
    expect(a).toEqual(b);
    expect(new Set(a).size).toBe(a.length);
  });

  test('flat manual quote with no lines becomes one lump-sum pending record', () => {
    const recs = decomposeBid(
      { id: 'm1', status: 'received', submissionMethod: 'manual', trade: 'Drywall', totalAmount: 18000 },
      CATALOG
    );
    expect(recs).toHaveLength(1);
    expect(recs[0].unit).toBe('lump sum');
    expect(recs[0].unitRate).toBe(18000);
    expect(recs[0].sourceMethod).toBe('manual');
    // single Drywall code in catalog -> bidPackage match
    expect(recs[0].costCode).toBe('09-100');
    expect(recs[0].matchMethod).toBe('bidPackage');
  });

  test('non-learnable and unpriced bids produce nothing', () => {
    expect(decomposeBid({ id: 'x', status: 'received', totalAmount: 5000 }, CATALOG)).toEqual([]);
    expect(decomposeBid({ id: 'x', status: 'awarded', totalAmount: 0 }, CATALOG)).toEqual([]);
    expect(decomposeBid({ id: 'x', status: 'awarded', lineItems: [{ total: -5 }] }, CATALOG)).toEqual([]);
  });

  test('qty missing/zero falls back to 1, rate = total', () => {
    const recs = decomposeBid(
      { id: 'q1', status: 'awarded', trade: 'Drywall', lineItems: [{ description: 'Drywall', total: 9000 }] },
      CATALOG
    );
    expect(recs[0].qty).toBe(1);
    expect(recs[0].unitRate).toBe(9000);
  });
});

describe('matchCostCode', () => {
  test('explicit code on the line wins', () => {
    const m = matchCostCode({ description: 'whatever', costCode: '06-200' }, 'Framing', CATALOG);
    expect(m).toMatchObject({ costCode: '06-200', matchMethod: 'explicit', matchScore: 1 });
  });
  test('explicit code not in active catalog is not trusted', () => {
    const m = matchCostCode({ description: 'zzz qqq', costCode: '99-999' }, undefined, CATALOG);
    expect(m.costCode).toBeNull();
    expect(m.matchMethod).toBe('unmatched');
  });
  test('trade matching two codes in one package does not guess between them', () => {
    // Framing package has two codes; a generic description stays unmatched.
    const m = matchCostCode({ description: 'Framing labor' }, 'Framing', CATALOG);
    expect(m.costCode).toBeNull();
  });
  test('keyword winner is labelled keyword with a score', () => {
    const m = matchCostCode({ description: 'Drywall hang and finish upstairs' }, undefined, CATALOG);
    expect(m.costCode).toBe('09-100');
    expect(m.matchMethod).toBe('keyword');
    expect(m.matchScore).toBeGreaterThan(0);
  });
  test('inactive codes never match', () => {
    const m = matchCostCode({ description: 'Retired code thing' }, 'Plumbing', CATALOG);
    expect(m.costCode).not.toBe('99-999');
  });
});

describe('human approval gate', () => {
  const pending = decomposeBid(awarded, CATALOG)[0];

  test('approve stamps the human and flips status', () => {
    const withCode = pending.costCode ? pending : assignCostCode(pending, CATALOG[2]);
    const ok = approveRecord(withCode, 'uid-tyler', '2026-12-17T19:00:00Z');
    expect(ok.status).toBe('approved');
    expect(ok.approvedBy).toBe('uid-tyler');
    expect(ok.approvedAt).toBe('2026-12-17T19:00:00Z');
  });
  test('unmapped record cannot be approved', () => {
    const unmapped = { ...pending, costCode: null, needsMapping: true };
    expect(() => approveRecord(unmapped, 'uid', '2026-12-17T19:00:00Z')).toThrow(/cost code/i);
  });
  test('double-approve / approve-after-reject throw', () => {
    const withCode = assignCostCode(pending, CATALOG[2]);
    const ok = approveRecord(withCode, 'uid', '2026-12-17T19:00:00Z');
    expect(() => approveRecord(ok, 'uid', '2026-12-17T20:00:00Z')).toThrow(/pending/i);
    const no = rejectRecord(withCode, 'uid', '2026-12-17T19:00:00Z', 'stale quote');
    expect(no.status).toBe('rejected');
    expect(no.rejectionReason).toBe('stale quote');
    expect(() => approveRecord(no, 'uid', '2026-12-17T20:00:00Z')).toThrow(/pending/i);
  });
  test('assignCostCode only while pending', () => {
    const withCode = assignCostCode(pending, CATALOG[0]);
    expect(withCode.costCode).toBe('06-100');
    expect(withCode.needsMapping).toBe(false);
    const ok = approveRecord(withCode, 'uid', '2026-12-17T19:00:00Z');
    expect(() => assignCostCode(ok, CATALOG[1])).toThrow(/pending/i);
  });
});

describe('decomposeBids + summarizeApprovedRates', () => {
  test('dedupes same bid twice, counts learnable/unmatched', () => {
    const s = decomposeBids([awarded, awarded, { id: 'z', status: 'received', totalAmount: 1 }], CATALOG);
    expect(s.bidsScanned).toBe(3);
    expect(s.bidsLearnable).toBe(2);
    expect(s.records).toHaveLength(2);
  });

  test('summary uses APPROVED only, grouped by code+unit, median of even count', () => {
    const mk = (rate: number, status: 'pending' | 'approved' | 'rejected') => ({
      ...decomposeBid(awarded, CATALOG)[0],
      id: `r${rate}${status}`,
      costCode: '15-100',
      costCodeItem: 'Plumbing Rough-In',
      unit: 'sq ft',
      unitRate: rate,
      status,
      approvedAt: status === 'approved' ? '2026-12-17T19:00:00Z' : null,
    });
    const refs = summarizeApprovedRates([
      mk(5, 'approved'), mk(6, 'approved'), mk(7, 'approved'), mk(9, 'approved'),
      mk(100, 'pending'), mk(1, 'rejected'),
    ]);
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ costCode: '15-100', count: 4, min: 5, max: 9, median: 6.5 });
  });
});

describe('Claude NO-GO fixes', () => {
  test('manual bid in a non-live status does not count (allowlist)', () => {
    expect(isLearnableBid({ id: 'x', status: 'lost', submissionMethod: 'manual' })).toBe(false);
    expect(isLearnableBid({ id: 'x', status: 'void', submissionMethod: 'Manual' })).toBe(false);
    expect(isLearnableBid({ id: 'x', status: 'pending_review', submissionMethod: 'Manual' })).toBe(true);
  });
  test('no qty + no unitCost forces lump sum, never $total per sq ft', () => {
    const recs = decomposeBid(
      { id: 'q2', status: 'awarded', lineItems: [{ description: 'Framing walls', unit: 'sq ft', total: 40000 }] },
      CATALOG
    );
    expect(recs[0].unit).toBe('lump sum');
    expect(recs[0].unitRate).toBe(40000);
  });
  test('summary lines (tax/subtotal) are not rates; unitCost-only line derives total', () => {
    const recs = decomposeBid(
      { id: 'q3', status: 'awarded', lineItems: [
        { id: 'a', description: 'Drywall hang and finish', qty: 100, unit: 'sq ft', unitCost: 2.5 },
        { id: 'b', description: 'Subtotal', total: 250 },
        { id: 'c', description: 'Sales Tax', total: 17 },
      ]},
      CATALOG
    );
    expect(recs).toHaveLength(1);
    expect(recs[0].lineTotal).toBe(250);
    expect(recs[0].unitRate).toBe(2.5);
  });
  test('ids use original index and survive duplicate line ids', () => {
    const bid: BidLike = { id: 'q4', status: 'awarded', lineItems: [
      { description: 'placeholder', total: 0 },
      { id: 'dup', description: 'Drywall hang and finish', total: 100 },
      { id: 'dup', description: 'Drywall hang and finish', total: 200 },
      { description: 'Plumbing rough-in', total: 300 },
    ]};
    const recs = decomposeBid(bid, CATALOG);
    expect(recs).toHaveLength(3);
    expect(new Set(recs.map((r) => r.id)).size).toBe(3);
    expect(recs[2].id).toContain('line3'); // original index, not filtered index
  });
});

describe('Firestore-safe output', () => {
  test('decomposed records contain no undefined values (Firestore rejects them)', () => {
    const recs = decomposeBids([awarded, { id: 'm9', status: 'received', submissionMethod: 'manual', totalAmount: 500 }], CATALOG).records;
    for (const r of recs) {
      for (const [k, v] of Object.entries(r)) expect([k, v]).not.toEqual([k, undefined]);
    }
  });
});

describe('unit normalization + staleness', () => {
  test('SF and sq ft group together; old rates flagged stale', () => {
    const recs = decomposeBids([awarded], CATALOG).records.map((r, i) => ({
      ...r, status: 'approved' as const, costCode: '06-100',
      unit: i === 0 ? 'SF' : 'sq ft', approvedAt: '2025-01-01',
    }));
    const out = summarizeApprovedRates(recs as any, new Date('2026-12-18'));
    expect(out).toHaveLength(1);
    expect(out[0].unit).toBe('sq ft');
    expect(out[0].stale).toBe(true);
  });
});

describe('findRateReference', () => {
  test('matches cost code + normalized unit, null otherwise', () => {
    const refs = [{ costCode: '06-100', costCodeItem: 'Framing', unit: 'sq ft', count: 3, min: 4, median: 5, max: 6, latestApprovedAt: null, stale: false }];
    expect(findRateReference(refs as any, '06-100', 'SF')?.median).toBe(5);
    expect(findRateReference(refs as any, '06-100', 'each')).toBeNull();
    expect(findRateReference(refs as any, null, 'SF')).toBeNull();
  });
});
