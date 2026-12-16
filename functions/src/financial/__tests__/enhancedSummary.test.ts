/**
 * Enhanced-summary honesty (Claude NO-GO blockers, Dec 16, 2026):
 * contract value covers contracted projects only, recorded costs cover
 * all projects — their difference must be null while any project is
 * missing a contract amount, and the field must not be named anything
 * a UI could label "Gross Profit".
 */
import { describe, test, expect } from '@jest/globals';
import { computeEnhancedSummary, COMMITTED_PO_STATUSES } from '../enhancedSummary';

describe('computeEnhancedSummary — matched scopes only', () => {
  test('difference is null when a project is missing a contract amount (mismatched scopes)', () => {
    const s = computeEnhancedSummary(
      [
        { contractAmount: 1000000, status: 'active' },
        { status: 'active' }, // no contract amount — its costs are still in totalCosts
      ],
      [{ amount: 400000 }],
      [],
    );
    expect(s.totalContractValue).toBe(1000000);
    expect(s.projectsMissingContract).toBe(1);
    expect(s.totalCosts).toBe(400000);
    expect(s.contractValueMinusRecordedCosts).toBeNull();
  });

  test('difference is computed when every project has a contract amount', () => {
    const s = computeEnhancedSummary(
      [
        { contractAmount: 1000000, status: 'active' },
        { contractAmount: 500000, status: 'completed' },
      ],
      [{ amount: 400000 }],
      [{ totalAmount: 100000, status: 'signed' }],
    );
    expect(s.projectsMissingContract).toBe(0);
    expect(s.totalCosts).toBe(500000);
    expect(s.contractValueMinusRecordedCosts).toBe(1000000);
    expect(s.activeProjects).toBe(1);
    expect(s.completedProjects).toBe(1);
  });

  test('no grossProfit field exists to label', () => {
    const s = computeEnhancedSummary([{ contractAmount: 10 }], [{ amount: 1 }], []);
    expect(s).not.toHaveProperty('grossProfit');
  });

  test('unknowns are null, never zero: no contracts, no usable costs', () => {
    const s = computeEnhancedSummary([{ status: 'active' }], [], []);
    expect(s.totalContractValue).toBeNull();
    expect(s.totalCosts).toBeNull();
    expect(s.hasCostData).toBe(false);
    expect(s.contractValueMinusRecordedCosts).toBeNull();
  });

  test('a lone draft PO / non-numeric expense is not cost data ($0 costs would be invented)', () => {
    const s = computeEnhancedSummary(
      [{ contractAmount: 100000 }],
      [{ amount: 'oops' }],
      [{ totalAmount: 50000, status: 'draft' }],
    );
    expect(s.hasCostData).toBe(false);
    expect(s.totalCosts).toBeNull();
    expect(s.contractValueMinusRecordedCosts).toBeNull();
  });

  test('present-but-invalid contractAmount does not fall through to contractValue', () => {
    const s = computeEnhancedSummary(
      [{ contractAmount: '850000', contractValue: 850000, status: 'active' }],
      [{ amount: 1 }],
      [],
    );
    expect(s.totalContractValue).toBeNull();
    expect(s.projectsMissingContract).toBe(1);
    expect(s.contractValueMinusRecordedCosts).toBeNull();
  });

  test('legacy contractValue counts only when contractAmount is absent', () => {
    const s = computeEnhancedSummary(
      [{ contractValue: 700000, status: 'in_progress' }],
      [{ amount: 200000 }],
      [],
    );
    expect(s.totalContractValue).toBe(700000);
    expect(s.contractValueMinusRecordedCosts).toBe(500000);
  });

  test('negative difference stays negative (costs can exceed contract value)', () => {
    const s = computeEnhancedSummary(
      [{ contractAmount: 100000 }],
      [{ amount: 150000 }],
      [],
    );
    expect(s.contractValueMinusRecordedCosts).toBe(-50000);
  });
});

describe('committed PO definition (must match client cashPosition.ts)', () => {
  test('pinned status set', () => {
    expect([...COMMITTED_PO_STATUSES].sort()).toEqual(
      ['active', 'approved', 'issued', 'paid', 'received', 'signed'],
    );
  });

  test('every committed status counts, case-insensitively; draft/sent/void do not', () => {
    const pos = [
      ...[...COMMITTED_PO_STATUSES].map((status) => ({ totalAmount: 1000, status })),
      { totalAmount: 1000, status: 'Approved' },
      { totalAmount: 9999, status: 'draft' },
      { totalAmount: 9999, status: 'sent' },
      { totalAmount: 9999, status: 'void' },
    ];
    const s = computeEnhancedSummary([{ contractAmount: 100000 }], [], pos);
    expect(s.totalCosts).toBe(7000);
  });
});
