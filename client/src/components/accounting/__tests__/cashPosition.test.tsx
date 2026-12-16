import { describe, test, expect } from '@jest/globals';
import { computeCashPosition, invoicePaidAmount } from '../cashPosition';

describe('computeCashPosition — recorded records only, unknowns never zero', () => {
  test('empty sources are unknown (null), not $0', () => {
    const cp = computeCashPosition([], [], []);
    expect(cp.collectedFromClients).toBeNull();
    expect(cp.paidToSubs).toBeNull();
    expect(cp.netRecorded).toBeNull();
    expect(cp.outstandingInvoices).toBeNull();
    expect(cp.committedPos).toBeNull();
  });

  test('sums real records; payments array beats stale totalPaid', () => {
    const cp = computeCashPosition(
      [{ amount: 100000 }, { amount: 50000 }, { amount: 'oops' }],
      [
        { amount: 20000, status: 'approved', totalPaid: 1, payments: [{ amount: 8000 }, { amount: 2000 }] },
        { amount: 5000, status: 'paid', totalPaid: 5000 },
        { amount: 3000, status: 'voided', totalPaid: 0 },
      ],
      [
        { totalAmount: 40000, status: 'approved' },
        { amount: 9999, status: 'draft' },
      ],
    );
    expect(cp.collectedFromClients).toBe(150000);
    expect(cp.paidToSubs).toBe(15000);
    expect(cp.netRecorded).toBe(135000);
    expect(cp.outstandingInvoices).toBe(10000);
    expect(cp.committedPos).toBe(40000);
    expect(cp.excludedRecords).toBe(1);
  });

  test('net is unknown when only one side has records', () => {
    const cp = computeCashPosition([{ amount: 1000 }], [], []);
    expect(cp.collectedFromClients).toBe(1000);
    expect(cp.netRecorded).toBeNull();
  });

  test('invoicePaidAmount: no payment info is null, not zero', () => {
    expect(invoicePaidAmount({ amount: 100 })).toBeNull();
    expect(invoicePaidAmount({ payments: [{ amount: 'x' }] })).toBeNull();
    expect(invoicePaidAmount({ totalPaid: 42 })).toBe(42);
  });
});
