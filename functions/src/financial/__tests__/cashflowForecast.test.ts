import { describe, test, expect } from '@jest/globals';
import { computeCashflowForecast } from '../cashflowForecast';

const TODAY = '2026-12-17'; // Thursday

const inv = (id: string, data: any) => ({
  id, projectId: 'p1', status: 'sent',
  amountDueCents: 100000, amountPaidCents: 0, dueDate: '2026-12-20', ...data,
});
const ap = (id: string, data: any) => ({
  id, status: 'approved', paymentStatus: 'unpaid',
  amount: 500, dueDate: '2026-12-20', ...data,
});

describe('computeCashflowForecast', () => {
  test('12 weekly buckets; overdue lands in week 1 broken out; net + cumulative', () => {
    const f = computeCashflowForecast({
      today: TODAY,
      openingBalanceCents: 1000000,
      clientInvoices: [
        inv('i1', { dueDate: '2026-12-10' }), // overdue $1,000
        inv('i2', { dueDate: '2026-12-25', amountDueCents: 200000, amountPaidCents: 50000 }),
      ],
      drawPeriods: [],
      apInvoices: [
        ap('a1', { dueDate: '2026-12-01', amount: 300 }), // overdue out
        ap('a2', { dueDate: '2026-12-28', amount: 400, status: 'pending_review' }),
      ],
    });
    expect(f.weeks).toHaveLength(12);
    expect(f.weeks[0]).toMatchObject({
      week: 1, startDate: '2026-12-17', endDate: '2026-12-23',
      inflowCents: 100000, outflowCents: 30000, netCents: 70000,
      overdueInflowCents: 100000, overdueOutflowCents: 30000,
      cumulativeCents: 1070000,
    });
    expect(f.weeks[1]).toMatchObject({
      inflowCents: 150000, outflowCents: 40000, netCents: 110000,
      pendingReviewOutflowCents: 40000, cumulativeCents: 1180000,
    });
    // Empty week is a known $0 scheduled, cumulative carries.
    expect(f.weeks[2]).toMatchObject({ inflowCents: 0, netCents: 0, cumulativeCents: 1180000 });
    expect(f.totals).toMatchObject({
      inflowCents: 250000, outflowCents: 70000, netCents: 180000,
      pendingReviewOutflowCents: 40000,
    });
  });

  test('no opening balance: cumulative is null, never from assumed $0', () => {
    const f = computeCashflowForecast({
      today: TODAY, clientInvoices: [inv('i1', {})], drawPeriods: [], apInvoices: [],
    });
    expect(f.openingBalanceCents).toBeNull();
    expect(f.weeks.every((w) => w.cumulativeCents === null)).toBe(true);
    expect(f.weeks[0].netCents).toBe(100000);
  });

  test('unknown amount poisons its week and horizon total to null, not $0', () => {
    const f = computeCashflowForecast({
      today: TODAY,
      clientInvoices: [inv('i1', {})],
      drawPeriods: [],
      apInvoices: [
        ap('a1', {}),
        ap('a2', { amount: 0 }), // OCR placeholder, due week 1
        ap('a3', { amount: null, dueDate: null }), // undated unknown
      ],
    });
    expect(f.weeks[0].outflowCents).toBeNull();
    expect(f.weeks[0].netCents).toBeNull();
    expect(f.weeks[0].unknownOutflowCount).toBe(1);
    expect(f.weeks[0].inflowCents).toBe(100000);
    expect(f.totals.outflowCents).toBeNull();
    expect(f.totals.inflowCents).toBe(100000); // undated unknown was outflow-side
    expect(f.unknownUndatedCount).toBe(1);
  });

  test('known amount without due date is unscheduled; beyond horizon is separate', () => {
    const f = computeCashflowForecast({
      today: TODAY,
      clientInvoices: [
        inv('i1', { dueDate: null }),
        inv('i2', { dueDate: '2027-06-01' }),
      ],
      drawPeriods: [],
      apInvoices: [ap('a1', { dueDate: null, paymentStatus: 'partial', paidAmount: 100 })],
    });
    expect(f.unscheduled).toEqual({
      inflowCents: 100000, outflowCents: 40000, inflowCount: 1, outflowCount: 1,
    });
    expect(f.beyondHorizon).toMatchObject({ inflowCents: 100000, inflowCount: 1 });
    expect(f.totals.inflowCents).toBe(0);
    expect(f.totals.outflowCents).toBe(0);
  });

  test('legacy draw counts only without a client invoice; draft/open not forecast', () => {
    const f = computeCashflowForecast({
      today: TODAY,
      clientInvoices: [
        inv('inv-d1', { drawPeriodId: 'd1' }),
        inv('i9', { status: 'draft' }),
      ],
      drawPeriods: [
        { id: 'd1', projectId: 'p1', status: 'submitted', totalDraw: 1000, processDate: '2026-12-20' },
        { id: 'd2', projectId: 'p1', status: 'submitted', totalDraw: 2000, processDate: '2026-12-20' },
        { id: 'd3', projectId: 'p1', status: 'open', totalDraw: 9999, processDate: '2026-12-20' },
        { id: 'd4', projectId: 'p1', status: 'paid', totalDraw: 5000, processDate: '2026-12-20' },
      ],
      apInvoices: [ap('a1', { status: 'rejected' }), ap('a2', { paymentStatus: 'paid' })],
    });
    // inv-d1 $1,000 + legacy d2 $2,000; d4 paid with unrecorded amount
    // poisons week-1 inflow to null rather than assuming paid in full.
    expect(f.weeks[0].inflowCents).toBeNull();
    expect(f.weeks[0].inflowCount).toBe(3);
    expect(f.weeks[0].unknownInflowCount).toBe(1);
    expect(f.notYetBilledCount).toBe(2); // draft invoice + open draw
    expect(f.weeks[0].outflowCents).toBe(0);
  });

  test('weeks param clamps; paid-in-full balances schedule nothing', () => {
    const f = computeCashflowForecast({
      today: TODAY, weeks: 999,
      clientInvoices: [inv('i1', { status: 'partially_paid', amountPaidCents: 100000 })],
      drawPeriods: [], apInvoices: [],
    });
    expect(f.weeks).toHaveLength(52);
    expect(f.totals.inflowCount).toBe(0);
  });
});
