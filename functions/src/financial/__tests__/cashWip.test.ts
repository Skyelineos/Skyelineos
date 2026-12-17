/**
 * Cross-job cash/WIP honesty: unknown contract/billed/AP is null, never
 * zero; a client invoice claims its draw (no double-billing, void does
 * not resurrect); AP attributes by exact job name only, the rest is
 * unassigned; overdue is derived from balance + due date.
 */
import { describe, test, expect } from '@jest/globals';
import { computeCashWip } from '../cashWip';

const TODAY = '2026-12-17';
const proj = (id: string, extra: any = {}) => ({ id, name: id, status: 'active', ...extra });

describe('computeCashWip — contract + billing', () => {
  test('unknown contract total is null, never zero; billed still known', () => {
    const s = computeCashWip(
      [proj('Alpha')],
      [{
        id: 'inv-d1', projectId: 'Alpha', drawPeriodId: 'd1', status: 'sent',
        amountDueCents: 10000000, amountPaidCents: 4000000, dueDate: '2026-12-20',
      }],
      [], [], TODAY,
    );
    const r = s.projects[0];
    expect(r.contractTotal).toBeNull();
    expect(r.billed).toBe(100000);
    expect(r.collected).toBe(40000);
    expect(r.balanceDue).toBe(60000);
    expect(r.unbilledContract).toBeNull();
    expect(r.percentBilled).toBeNull();
    expect(s.totals.contractTotal).toBeNull();
    expect(s.totals.projectsMissingContract).toBe(1);
  });

  test('corrupt contractAmount does not fall through to contractValue', () => {
    const s = computeCashWip(
      [proj('Alpha', { contractAmount: '1,000,000', contractValue: 500000 })],
      [], [], [], TODAY,
    );
    expect(s.projects[0].contractTotal).toBeNull();
  });

  test('legacy contractValue used only when contractAmount absent', () => {
    const s = computeCashWip([proj('Alpha', { contractValue: 500000 })], [], [], [], TODAY);
    expect(s.projects[0].contractTotal).toBe(500000);
  });

  test('no billing records: billed/collected/balance/unbilled are null, not $0', () => {
    const s = computeCashWip([proj('Alpha', { contractAmount: 900000 })], [], [], [], TODAY);
    const r = s.projects[0];
    expect(r.billed).toBeNull();
    expect(r.collected).toBeNull();
    expect(r.balanceDue).toBeNull();
    expect(r.unbilledContract).toBeNull();
    expect(s.totals.billed).toBeNull();
    expect(s.totals.projectsMissingBilling).toBe(1);
  });

  test('unbilled + percent billed from recorded contract', () => {
    const s = computeCashWip(
      [proj('Alpha', { contractAmount: 1000000 })],
      [{
        id: 'inv-d1', projectId: 'Alpha', status: 'paid',
        amountDueCents: 25000000, amountPaidCents: 25000000, dueDate: null,
      }],
      [], [], TODAY,
    );
    expect(s.projects[0].unbilledContract).toBe(750000);
    expect(s.projects[0].percentBilled).toBe(25);
    expect(s.projects[0].balanceDue).toBe(0); // known zero: paid in full
  });

  test('draft and void invoices are not billed; open draws are not billed', () => {
    const s = computeCashWip(
      [proj('Alpha', { contractAmount: 100000 })],
      [
        { id: 'inv-d1', projectId: 'Alpha', status: 'draft', amountDueCents: 500000, amountPaidCents: 0 },
        { id: 'inv-d2', projectId: 'Alpha', status: 'void', amountDueCents: 500000, amountPaidCents: 0 },
      ],
      [{ id: 'd3', projectId: 'Alpha', status: 'open', totalDraw: 7000 }],
      [], TODAY,
    );
    expect(s.projects[0].billed).toBeNull();
    expect(s.projects[0].invoiceCount).toBe(0);
  });
});

describe('computeCashWip — invoice claims its draw', () => {
  test('draw with a client invoice is counted once, via the invoice', () => {
    const s = computeCashWip(
      [proj('Alpha', { contractAmount: 1000000 })],
      [{
        id: 'inv-p1-2026-12-A', projectId: 'Alpha', drawPeriodId: 'p1-2026-12-A',
        status: 'partially_paid', amountDueCents: 10000000,
        amountPaidCents: 3000000, dueDate: '2026-12-16',
      }],
      [{
        id: 'p1-2026-12-A', projectId: 'Alpha', status: 'paid',
        totalDraw: 100000, paidAmount: 100000, processDate: '2026-12-16',
      }],
      [], TODAY,
    );
    const r = s.projects[0];
    expect(r.billed).toBe(100000); // not 200000
    expect(r.collected).toBe(30000); // invoice truth, not draw paidAmount
    expect(r.legacyDrawCount).toBe(0);
    expect(r.overdueCount).toBe(1); // past due, balance > 0
  });

  test('void invoice does not resurrect its draw as legacy billing', () => {
    const s = computeCashWip(
      [proj('Alpha')],
      [{ id: 'inv-d1', projectId: 'Alpha', drawPeriodId: 'd1', status: 'void', amountDueCents: 500000, amountPaidCents: 0 }],
      [{ id: 'd1', projectId: 'Alpha', status: 'submitted', totalDraw: 5000, processDate: '2026-12-01' }],
      [], TODAY,
    );
    expect(s.projects[0].billed).toBeNull();
    expect(s.projects[0].overdueCount).toBe(0);
    // ...but not silently: the conflict is surfaced (Claude check).
    expect(s.projects[0].drawInvoiceConflicts).toBe(1);
  });

  test('one malformed invoice poisons billed to null — no partial sum as complete', () => {
    const s = computeCashWip(
      [proj('Alpha', { contractAmount: 1000000 })],
      [
        { id: 'inv-d1', projectId: 'Alpha', status: 'sent', amountDueCents: 10000000, amountPaidCents: 0, dueDate: '2027-01-01' },
        { id: 'inv-d2', projectId: 'Alpha', status: 'sent', amountDueCents: 'oops', amountPaidCents: 0 },
      ],
      [], [], TODAY,
    );
    const r = s.projects[0];
    expect(r.billed).toBeNull(); // not $100,000 from the surviving invoice
    expect(r.collected).toBeNull();
    expect(r.balanceDue).toBeNull();
    expect(r.unbilledContract).toBeNull();
    expect(r.invoiceCount).toBe(1);
    expect(s.totals.billed).toBeNull();
    expect(s.totals.projectsMissingBilling).toBe(1);
  });

  test('placeholder AP on a matched job poisons apUnpaid to null', () => {
    const s = computeCashWip(
      [proj('Alpha')],
      [], [],
      [
        { status: 'approved', paymentStatus: 'paid', amount: 5000, paidAmount: 5000, jobName: 'Alpha' },
        { status: 'approved', paymentStatus: 'unpaid', amount: 0, jobName: 'Alpha' },
      ],
      TODAY,
    );
    expect(s.projects[0].apUnpaid).toBeNull(); // not a clean $0
    expect(s.totals.projectsMissingAp).toBe(1);
  });

  test('partial AP paid in full owes nothing and is not counted unpaid', () => {
    const s = computeCashWip(
      [proj('Alpha')],
      [], [],
      [{ status: 'approved', paymentStatus: 'partial', amount: 5000, paidAmount: 6000, jobName: 'Alpha', dueDate: '2026-12-01' }],
      TODAY,
    );
    expect(s.projects[0].apUnpaid).toBe(0);
    expect(s.projects[0].apUnpaidCount).toBe(0);
    expect(s.projects[0].apOverdueCount).toBe(0);
  });

  test('billing totals cover one consistent set: billed = collected + balance', () => {
    const s = computeCashWip(
      [proj('Complete'), proj('CollectedUnknown')],
      [{ id: 'inv-a', projectId: 'Complete', status: 'sent', amountDueCents: 10000000, amountPaidCents: 2500000, dueDate: '2027-01-01' }],
      [{ id: 'd1', projectId: 'CollectedUnknown', status: 'paid', totalDraw: 80000, paidAmount: null }],
      [], TODAY,
    );
    expect(s.totals.billed).toBe(100000); // CollectedUnknown excluded from ALL three
    expect(s.totals.collected).toBe(25000);
    expect(s.totals.balanceDue).toBe(75000);
    expect(s.totals.billed).toBe(s.totals.collected! + s.totals.balanceDue!);
    expect(s.totals.projectsMissingBilling).toBe(1);
    // The row itself still shows its known billed amount.
    expect(s.projects.find((r) => r.projectId === 'CollectedUnknown')!.billed).toBe(80000);
  });

  test('legacy submitted draw bills, collects $0 known, counts overdue', () => {
    const s = computeCashWip(
      [proj('Alpha')],
      [],
      [{ id: 'd1', projectId: 'Alpha', status: 'submitted', totalDraw: 12345.67, processDate: '2026-12-01' }],
      [], TODAY,
    );
    const r = s.projects[0];
    expect(r.billed).toBe(12345.67);
    expect(r.collected).toBe(0);
    expect(r.balanceDue).toBe(12345.67);
    expect(r.overdueCount).toBe(1);
    expect(r.legacyDrawCount).toBe(1);
  });

  test('paid legacy draw without paidAmount: collected/balance unknown, billed known', () => {
    const s = computeCashWip(
      [proj('Alpha')],
      [],
      [{ id: 'd1', projectId: 'Alpha', status: 'paid', totalDraw: 50000, paidAmount: null, processDate: '2026-11-01' }],
      [], TODAY,
    );
    const r = s.projects[0];
    expect(r.billed).toBe(50000);
    expect(r.collected).toBeNull(); // never assumed $0 or paid-in-full
    expect(r.balanceDue).toBeNull();
    expect(s.totals.projectsMissingBilling).toBe(1);
  });

  test('non-numeric amounts are excluded and counted, never zeroed', () => {
    const s = computeCashWip(
      [proj('Alpha')],
      [{ id: 'inv-d1', projectId: 'Alpha', status: 'sent', amountDueCents: 'oops', amountPaidCents: 0 }],
      [{ id: 'd2', projectId: 'Alpha', status: 'submitted', totalDraw: null }],
      [], TODAY,
    );
    expect(s.projects[0].billed).toBeNull();
    expect(s.projects[0].excludedRecords).toBe(2);
    expect(s.excludedRecords).toBe(2);
  });
});

describe('computeCashWip — AP attribution', () => {
  const ap = (extra: any = {}) => ({
    status: 'approved', paymentStatus: 'unpaid', amount: 1000,
    jobName: 'Alpha', dueDate: '2026-12-20', ...extra,
  });

  test('exact job-name match attributes; partial subtracts paidAmount', () => {
    const s = computeCashWip(
      [proj('Alpha'), proj('Beta')],
      [], [],
      [
        ap({ amount: 10000, dueDate: '2026-12-01' }), // overdue
        ap({ amount: 5000, paymentStatus: 'partial', paidAmount: 2000 }),
        ap({ amount: 7000, paymentStatus: 'paid', paidAmount: 7000 }),
        ap({ amount: 3000, jobName: 'Beta' }),
      ],
      TODAY,
    );
    const alpha = s.projects.find((r) => r.projectId === 'Alpha')!;
    const beta = s.projects.find((r) => r.projectId === 'Beta')!;
    expect(alpha.apUnpaid).toBe(13000);
    expect(alpha.apUnpaidCount).toBe(2);
    expect(alpha.apOverdueCount).toBe(1);
    expect(beta.apUnpaid).toBe(3000);
    expect(s.totals.apUnpaid).toBe(16000);
    expect(s.unassignedAp.apUnpaid).toBeNull(); // no unassigned records
  });

  test('unmatched and duplicate-name AP is unassigned, never guessed', () => {
    const s = computeCashWip(
      [proj('p1', { name: 'Dup' }), proj('p2', { name: 'Dup' }), proj('Alpha')],
      [], [],
      [
        ap({ amount: 4000, jobName: 'Dup' }),
        ap({ amount: 6000, jobName: 'No Such Job' }),
        ap({ amount: 2000, jobName: null }),
      ],
      TODAY,
    );
    expect(s.unassignedAp.apUnpaid).toBe(12000);
    expect(s.unassignedAp.apUnpaidCount).toBe(3);
    for (const r of s.projects) expect(r.apUnpaid).toBeNull();
    expect(s.totals.apUnpaid).toBeNull();
  });

  test('stamped projectId wins over ambiguous/stale name; dangling stamp unassigned', () => {
    const s = computeCashWip(
      [proj('p1', { name: 'Dup' }), proj('p2', { name: 'Dup' }), proj('Alpha')],
      [], [],
      [
        ap({ amount: 4000, jobName: 'Dup', projectId: 'p2' }),
        ap({ amount: 1000, jobName: 'Alpha Old', projectId: 'Alpha' }),
        ap({ amount: 2000, jobName: 'Alpha', projectId: 'deleted' }),
      ],
      TODAY,
    );
    expect(s.projects.find((r) => r.projectId === 'p2')!.apUnpaid).toBe(4000);
    expect(s.projects.find((r) => r.projectId === 'p1')!.apUnpaid).toBeNull();
    expect(s.projects.find((r) => r.projectId === 'Alpha')!.apUnpaid).toBe(1000);
    expect(s.unassignedAp.apUnpaid).toBe(2000);
    expect(s.unassignedAp.ambiguousCount).toBe(0);
  });

  test('rejected AP not owed; $0 OCR placeholder excluded; partial w/o paidAmount unknown', () => {
    const s = computeCashWip(
      [proj('Alpha')],
      [], [],
      [
        ap({ amount: 9000, status: 'rejected' }),
        ap({ amount: 0 }),
        ap({ amount: 8000, paymentStatus: 'partial', paidAmount: null }),
      ],
      TODAY,
    );
    const r = s.projects[0];
    expect(r.apUnpaid).toBeNull(); // partial amount unknown — not $8,000, not $0
    expect(r.apUnpaidCount).toBe(1);
    expect(s.excludedRecords).toBe(1); // the $0 placeholder
  });

  test('no AP records: apUnpaid null; all-paid AP: known $0', () => {
    const none = computeCashWip([proj('Alpha')], [], [], [], TODAY);
    expect(none.projects[0].apUnpaid).toBeNull();
    const paid = computeCashWip(
      [proj('Alpha')], [], [],
      [ap({ paymentStatus: 'paid', paidAmount: 1000 })], TODAY,
    );
    expect(paid.projects[0].apUnpaid).toBe(0);
    expect(paid.projects[0].apUnpaidCount).toBe(0);
  });
});

describe('computeCashWip — totals + ordering', () => {
  test('totals sum known rows only and count the missing; rows sort by balance due', () => {
    const s = computeCashWip(
      [
        proj('Small', { contractAmount: 100000 }),
        proj('Big', { contractAmount: 2000000 }),
        proj('Unknown'),
      ],
      [
        { id: 'inv-a', projectId: 'Small', status: 'sent', amountDueCents: 1000000, amountPaidCents: 0, dueDate: '2027-01-01' },
        { id: 'inv-b', projectId: 'Big', status: 'sent', amountDueCents: 90000000, amountPaidCents: 10000000, dueDate: '2026-12-01' },
      ],
      [], [], TODAY,
    );
    expect(s.projects.map((r) => r.projectId)).toEqual(['Big', 'Small', 'Unknown']);
    expect(s.totals.contractTotal).toBe(2100000);
    expect(s.totals.projectsMissingContract).toBe(1);
    expect(s.totals.billed).toBe(910000);
    expect(s.totals.collected).toBe(100000);
    expect(s.totals.balanceDue).toBe(810000);
    expect(s.totals.overdueCount).toBe(1);
    expect(s.asOf).toBe(TODAY);
  });
});
