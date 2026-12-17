// 12-week cashflow forecast — scheduled money in vs money out, from
// records already in SkyelineOS. No bank feed, no invented income.
//
// Inflows:  client-invoice balances still owed (submitted/sent/
//           partially_paid) by dueDate, plus legacy submitted draws
//           that have NO client invoice (same claim rule as cashWip:
//           an invoice is its draw's billing record, never both).
// Outflows: AP balances still owed (unpaid/partial) by dueDate.
//           pending_review AP is included — it is a bill someone sent
//           us — but broken out as pendingReviewOutflowCents so it is
//           never silently presented as confirmed. Rejected/void AP,
//           draft/void invoices, and open (unbilled) draws are not
//           scheduled cash and stay out, counted in excludedRecords /
//           notYetBilledCount.
//
// Honesty rules (house style):
//   - Unknown is null, never $0. A dated record with an unknown amount
//     (missing/0-placeholder AP, partial AP with no paidAmount, invoice
//     with missing cents, paid draw with no paidAmount) poisons its
//     week's inflow/outflow/net to null — a partial sum is never
//     shown as the week's number. Counts still report.
//   - A record with a known amount but NO due date cannot be placed
//     in a week: it lands in unscheduled*, never guessed into week 1.
//     An undated unknown-amount record lands in unknown* counts and
//     poisons the horizon totals (it could fall anywhere).
//   - Overdue balances (due before today) are due now: week 1, with
//     overdueInflow/Outflow broken out. Balances due after the
//     horizon land in beyondHorizon*, not dropped.
//   - An empty week is a known $0 scheduled — that is a real zero,
//     distinct from unknown. Cumulative cash is null unless the
//     caller supplies an opening balance; we never assume $0 in bank.
//   - Weeks are consecutive 7-day buckets starting today (injected,
//     America/Denver from the route), not calendar weeks.

import {
  dollarsToCents,
  invoiceIdForDraw,
} from '../payments/clientInvoice';

export interface CashflowWeek {
  /** 1-based. Week 1 starts today and includes everything overdue. */
  week: number;
  startDate: string; // YYYY-MM-DD inclusive
  endDate: string; // YYYY-MM-DD inclusive
  /** Null = a dated inflow that week has an unknown amount. */
  inflowCents: number | null;
  outflowCents: number | null;
  /** inflow - outflow; null if either side is unknown. */
  netCents: number | null;
  /** Opening balance + net through this week; null without an opening
   *  balance or once any week up to here is unknown. */
  cumulativeCents: number | null;
  inflowCount: number;
  outflowCount: number;
  /** Of outflowCents, how much is still pending review (unconfirmed). */
  pendingReviewOutflowCents: number | null;
  overdueInflowCents: number | null; // week 1 only; 0 elsewhere
  overdueOutflowCents: number | null;
  unknownInflowCount: number;
  unknownOutflowCount: number;
}

export interface CashflowForecast {
  asOf: string;
  weeks: CashflowWeek[];
  /** Caller-supplied; null = unknown, cumulative stays null. */
  openingBalanceCents: number | null;
  totals: {
    /** Horizon totals; null when any unknown could fall in the horizon. */
    inflowCents: number | null;
    outflowCents: number | null;
    netCents: number | null;
    pendingReviewOutflowCents: number | null;
    inflowCount: number;
    outflowCount: number;
  };
  beyondHorizon: {
    inflowCents: number | null;
    outflowCents: number | null;
    inflowCount: number;
    outflowCount: number;
    unknownCount: number;
  };
  /** Known amount, no due date — real money, unplaceable in a week. */
  unscheduled: {
    inflowCents: number;
    outflowCents: number;
    inflowCount: number;
    outflowCount: number;
  };
  /** Unknown amount AND no due date. */
  unknownUndatedCount: number;
  /** Draft invoices + open draws: not billed yet, not forecast. */
  notYetBilledCount: number;
  excludedRecords: number;
}

export interface CashflowInput {
  /** Flat docs with id + projectId (path-derived), as cashWip takes. */
  clientInvoices: any[];
  drawPeriods: any[];
  apInvoices: any[];
  today: string; // YYYY-MM-DD
  weeks?: number; // default 12, clamped 1..52
  openingBalanceCents?: number | null;
}

const finite = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const ymd = (v: unknown): string | null =>
  typeof v === 'string' && YMD_RE.test(v.slice(0, 10)) ? v.slice(0, 10) : null;

function addDays(ymdDate: string, days: number): string {
  const d = new Date(`${ymdDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
function dayDiff(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000,
  );
}

const COLLECTIBLE = new Set(['submitted', 'sent', 'partially_paid']);
const BILLED_DRAW = new Set(['submitted', 'paid', 'reconciled']);
const AP_OWED_REVIEW = new Set(['auto_approved', 'approved', 'pending_review']);
const AP_TERMINAL = new Set(['rejected', 'void', 'voided', 'duplicate', 'cancelled', 'canceled']);

interface Bucket {
  inflowCents: number; outflowCents: number;
  inflowCount: number; outflowCount: number;
  pendingReviewOutflowCents: number;
  overdueInflowCents: number; overdueOutflowCents: number;
  unknownInflow: boolean; unknownOutflow: boolean;
  unknownInflowCount: number; unknownOutflowCount: number;
}
const emptyBucket = (): Bucket => ({
  inflowCents: 0, outflowCents: 0, inflowCount: 0, outflowCount: 0,
  pendingReviewOutflowCents: 0, overdueInflowCents: 0, overdueOutflowCents: 0,
  unknownInflow: false, unknownOutflow: false,
  unknownInflowCount: 0, unknownOutflowCount: 0,
});

export function computeCashflowForecast(input: CashflowInput): CashflowForecast {
  const today = ymd(input.today) || '1970-01-01';
  const weekCount = Math.min(52, Math.max(1, Math.floor(input.weeks ?? 12) || 12));
  const opening = finite(input.openingBalanceCents ?? null);
  const buckets = Array.from({ length: weekCount }, emptyBucket);
  const beyond = emptyBucket();
  const unscheduled = emptyBucket();
  let unknownUndatedIn = 0;
  let unknownUndatedOut = 0;
  let notYetBilledCount = 0;
  let excludedRecords = 0;

  /** Place one scheduled item; amountCents null = unknown amount. */
  const place = (
    side: 'in' | 'out',
    amountCents: number | null,
    dueDate: string | null,
    opts: { pendingReview?: boolean } = {},
  ): void => {
    if (!dueDate) {
      if (amountCents === null) {
        if (side === 'in') unknownUndatedIn++; else unknownUndatedOut++;
        return;
      }
      const b = unscheduled;
      if (side === 'in') { b.inflowCents += amountCents; b.inflowCount++; }
      else {
        b.outflowCents += amountCents; b.outflowCount++;
        if (opts.pendingReview) b.pendingReviewOutflowCents += amountCents;
      }
      return;
    }
    const diff = dayDiff(today, dueDate);
    const idx = diff < 0 ? 0 : Math.floor(diff / 7);
    const b = idx < weekCount ? buckets[idx] : beyond;
    if (side === 'in') {
      b.inflowCount++;
      if (amountCents === null) { b.unknownInflow = true; b.unknownInflowCount++; }
      else {
        b.inflowCents += amountCents;
        if (diff < 0 && b === buckets[0]) b.overdueInflowCents += amountCents;
      }
    } else {
      b.outflowCount++;
      if (amountCents === null) { b.unknownOutflow = true; b.unknownOutflowCount++; }
      else {
        b.outflowCents += amountCents;
        if (opts.pendingReview) b.pendingReviewOutflowCents += amountCents;
        if (diff < 0 && b === buckets[0]) b.overdueOutflowCents += amountCents;
      }
    }
  };

  // Invoices claim their draws (any status), exactly as cashWip.
  const claimedDraws = new Map<string, string>();
  for (const inv of input.clientInvoices || []) {
    const projectId = String(inv?.projectId || '');
    const status = String(inv?.status || '').toLowerCase();
    if (inv?.id) claimedDraws.set(`${projectId}/${inv.id}`, status);
    if (inv?.drawPeriodId) {
      claimedDraws.set(`${projectId}/${invoiceIdForDraw(String(inv.drawPeriodId))}`, status);
    }
  }

  for (const inv of input.clientInvoices || []) {
    const status = String(inv?.status || '').toLowerCase();
    if (status === 'draft') { notYetBilledCount++; continue; }
    if (status === 'void' || status === 'paid') continue;
    if (!COLLECTIBLE.has(status)) { excludedRecords++; continue; }
    const due = finite(inv?.amountDueCents);
    const paid = finite(inv?.amountPaidCents);
    const balance = due !== null && paid !== null && due >= 0 && paid >= 0
      ? Math.round(due) - Math.round(paid)
      : null;
    if (balance !== null && balance <= 0) continue; // nothing owed
    place('in', balance, ymd(inv?.dueDate));
  }

  for (const draw of input.drawPeriods || []) {
    const projectId = String(draw?.projectId || '');
    const status = String(draw?.status || '').toLowerCase();
    const claimStatus = claimedDraws.get(
      `${projectId}/${invoiceIdForDraw(String(draw?.id || ''))}`,
    );
    if (claimStatus !== undefined) {
      // Invoice is the billing record. A billed draw suppressed by a
      // draft/void invoice is ambiguous billing: count it excluded,
      // never forecast it and never silently drop it (cashWip rule).
      if (BILLED_DRAW.has(status) && !COLLECTIBLE.has(claimStatus) && claimStatus !== 'paid') {
        excludedRecords++;
      }
      continue;
    }
    if (status === 'open') { notYetBilledCount++; continue; }
    if (!BILLED_DRAW.has(status)) { excludedRecords++; continue; }
    const totalDraw = finite(draw?.totalDraw);
    if (totalDraw === null || totalDraw < 0) {
      place('in', null, ymd(draw?.processDate));
      continue;
    }
    let balance: number | null = dollarsToCents(totalDraw);
    if (status === 'paid' || status === 'reconciled') {
      const paidAmount = finite(draw?.paidAmount);
      balance = paidAmount !== null && paidAmount >= 0
        ? dollarsToCents(totalDraw) - dollarsToCents(paidAmount)
        : null; // paid, amount unrecorded: remaining is unknown
    }
    if (balance !== null && balance <= 0) continue;
    place('in', balance, ymd(draw?.processDate));
  }

  for (const ap of input.apInvoices || []) {
    const reviewStatus = String(ap?.status || '').toLowerCase();
    if (AP_TERMINAL.has(reviewStatus)) continue;
    if (!AP_OWED_REVIEW.has(reviewStatus)) { excludedRecords++; continue; }
    const paymentStatus = String(ap?.paymentStatus || 'unpaid').toLowerCase();
    if (paymentStatus === 'paid') continue;
    if (paymentStatus !== 'unpaid' && paymentStatus !== 'partial') {
      excludedRecords++;
      continue;
    }
    const amount = finite(ap?.amount);
    let balance: number | null = null;
    if (amount !== null && amount > 0) {
      balance = dollarsToCents(amount);
      if (paymentStatus === 'partial') {
        const paidAmount = finite(ap?.paidAmount);
        balance = paidAmount !== null && paidAmount >= 0
          ? dollarsToCents(amount) - dollarsToCents(paidAmount)
          : null;
      }
    }
    if (balance !== null && balance <= 0) continue; // partial paid in full / overpaid
    place('out', balance, ymd(ap?.dueDate), {
      pendingReview: reviewStatus === 'pending_review',
    });
  }

  // An undated unknown could land in any week, so cumulative cash is
  // unknown from the start — not just the horizon total.
  let cumulative: number | null = opening === null
    || unknownUndatedIn > 0 || unknownUndatedOut > 0
    ? null : Math.round(opening);
  const weeks: CashflowWeek[] = buckets.map((b, i) => {
    const inflowCents = b.unknownInflow ? null : b.inflowCents;
    const outflowCents = b.unknownOutflow ? null : b.outflowCents;
    const netCents = inflowCents !== null && outflowCents !== null
      ? inflowCents - outflowCents : null;
    cumulative = cumulative !== null && netCents !== null
      ? cumulative + netCents : null;
    return {
      week: i + 1,
      startDate: addDays(today, i * 7),
      endDate: addDays(today, i * 7 + 6),
      inflowCents,
      outflowCents,
      netCents,
      cumulativeCents: cumulative,
      inflowCount: b.inflowCount,
      outflowCount: b.outflowCount,
      pendingReviewOutflowCents: b.unknownOutflow ? null : b.pendingReviewOutflowCents,
      overdueInflowCents: i === 0 ? (b.unknownInflow ? null : b.overdueInflowCents) : 0,
      overdueOutflowCents: i === 0 ? (b.unknownOutflow ? null : b.overdueOutflowCents) : 0,
      unknownInflowCount: b.unknownInflowCount,
      unknownOutflowCount: b.unknownOutflowCount,
    };
  });

  const horizonUnknownIn = buckets.some((b) => b.unknownInflow) || unknownUndatedIn > 0;
  const horizonUnknownOut = buckets.some((b) => b.unknownOutflow) || unknownUndatedOut > 0;
  const sum = (pick: (b: Bucket) => number) =>
    buckets.reduce((s, b) => s + pick(b), 0);
  const totalIn = horizonUnknownIn ? null : sum((b) => b.inflowCents);
  const totalOut = horizonUnknownOut ? null : sum((b) => b.outflowCents);

  return {
    asOf: today,
    weeks,
    openingBalanceCents: opening === null ? null : Math.round(opening),
    totals: {
      inflowCents: totalIn,
      outflowCents: totalOut,
      netCents: totalIn !== null && totalOut !== null ? totalIn - totalOut : null,
      pendingReviewOutflowCents: horizonUnknownOut
        ? null : sum((b) => b.pendingReviewOutflowCents),
      inflowCount: sum((b) => b.inflowCount),
      outflowCount: sum((b) => b.outflowCount),
    },
    beyondHorizon: {
      inflowCents: beyond.unknownInflow ? null : beyond.inflowCents,
      outflowCents: beyond.unknownOutflow ? null : beyond.outflowCents,
      inflowCount: beyond.inflowCount,
      outflowCount: beyond.outflowCount,
      unknownCount: beyond.unknownInflowCount + beyond.unknownOutflowCount,
    },
    unscheduled: {
      inflowCents: unscheduled.inflowCents,
      outflowCents: unscheduled.outflowCents,
      inflowCount: unscheduled.inflowCount,
      outflowCount: unscheduled.outflowCount,
    },
    unknownUndatedCount: unknownUndatedIn + unknownUndatedOut,
    notYetBilledCount,
    excludedRecords,
  };
}
