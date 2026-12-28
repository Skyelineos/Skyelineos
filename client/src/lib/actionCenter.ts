/**
 * Action Center — pure exception ranking for the GC dashboard.
 *
 * One ranked list of "things that will cost money or time if nobody
 * acts", built from records that already exist in Firestore:
 *
 *   - AP invoices due soon / overdue, and unpaid invoices whose lien
 *     waiver is missing (payment is blocked without one — see the
 *     lien-waiver pay gate in AccountsPayable / apRoutes).
 *   - Bid requests subs have not answered.
 *   - Bids received but not yet leveled/awarded (status 'received' is
 *     the only pre-decision state; there is no separate leveled flag).
 *   - Selections waiting on a client decision past their due date, or
 *     sitting in Client-Reviewing for a week+.
 *   - Change orders pending a decision.
 *   - Estimates sent to the client with no answer.
 *
 * Auto-dismiss is structural: an item exists only while the underlying
 * record is in the unresolved state. Pay the invoice, record the
 * waiver, award the bid, approve the CO, accept the estimate, or lock
 * the selection and the next snapshot simply produces no item — there
 * is no dismiss state to store or go stale.
 *
 * This module is pure (no Firebase imports) so ranking is unit-tested
 * directly. ActionCenterCard owns the listeners and feeds plain rows in.
 */

export type ActionKind =
  | 'ap_due'
  | 'ap_waiver'
  | 'bid_unanswered'
  | 'bid_unleveled'
  | 'selection_due'
  | 'co_pending'
  | 'estimate_unanswered';

export type ActionSeverity = 'critical' | 'high' | 'medium';

export interface ActionItem {
  /** Stable across snapshots: kind + source record id(s). */
  id: string;
  kind: ActionKind;
  title: string;
  /** Plain-words "what happens if this sits". */
  consequence: string;
  /** Deep link to the screen where it gets resolved. */
  href: string;
  /** Money at stake, exact dollars. Undefined when not a money item. */
  amount?: number;
  /** ISO date (YYYY-MM-DD) the item is due, when one exists. */
  dueDate?: string;
  /** Whole days past due (0 when not overdue). */
  daysOverdue: number;
  /** Whole days the record has been waiting. */
  ageDays: number;
  score: number;
  severity: ActionSeverity;
  /** AP rows only: invoice id + waiver state for inline payment logging. */
  apInvoiceId?: string;
  lienWaiverReceived?: boolean;
  apPaymentStatus?: string;
}

/** Anything Firestore hands back for a date field. */
export type DateLike =
  | string
  | number
  | Date
  | { toDate: () => Date }
  | { seconds: number }
  | null
  | undefined;

export interface ApInvoiceLike {
  id: string;
  vendor?: string;
  amount?: number | null;
  paidAmount?: number | null;
  dueDate?: DateLike;
  invoiceDate?: DateLike;
  status?: string; // auto_approved | pending_review | approved | rejected
  paymentStatus?: string; // unpaid | paid | partial | unknown
  lienWaiverReceived?: boolean;
  jobName?: string | null;
  paidDate?: DateLike;
  paymentPayer?: string | null;
}

export interface BidRequestLike {
  id: string;
  projectId?: string;
  projectName?: string;
  trade?: string;
  scope?: string;
  status?: string; // open | closed | awarded | selected_pending_paperwork
  dueDate?: DateLike;
  createdAt?: DateLike;
  invitedSubIds?: string[];
  vendors?: Array<{ vendorName?: string; name?: string; bidStatus?: string }>;
}

export interface BidLike {
  id: string;
  bidRequestId?: string;
  projectId?: string;
  projectName?: string;
  trade?: string;
  status?: string; // received | awarded | declined | expired | selected_pending_paperwork
  totalAmount?: number;
  submittedAt?: DateLike;
}

export interface SelectionLike {
  id: string;
  projectId?: string;
  projectName?: string;
  category?: string;
  area?: string;
  room?: string;
  lifecycle?: string;
  clientApprovalStatus?: string;
  dueDate?: DateLike;
  updatedAt?: DateLike;
  createdAt?: DateLike;
  gcApproved?: boolean;
  clientPreference?: { optionId?: string } | null;
  selectedOptionId?: string;
  locked?: boolean;
}

export interface ChangeOrderLike {
  id: string;
  title?: string;
  projectId?: string;
  projectName?: string;
  amount?: number;
  status?: string; // pending | approved | declined | rejected | voided
  createdAt?: DateLike;
}

export interface EstimateLike {
  id: string;
  title?: string;
  clientName?: string;
  projectName?: string;
  status?: string; // draft | sent | accepted | rejected | revised
  totalAmount?: number;
  sentAt?: DateLike;
  validUntil?: DateLike;
  updatedAt?: DateLike;
}

export interface ActionCenterInput {
  apInvoices?: ApInvoiceLike[];
  bidRequests?: BidRequestLike[];
  bids?: BidLike[];
  selections?: SelectionLike[];
  changeOrders?: ChangeOrderLike[];
  estimates?: EstimateLike[];
}

export const ACTION_CENTER_LIMIT = 8;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Base urgency per kind. Money already owed outranks decisions waiting. */
const BASE_SCORE: Record<ActionKind, number> = {
  ap_due: 100,
  ap_waiver: 70,
  bid_unanswered: 60,
  bid_unleveled: 55,
  selection_due: 50,
  co_pending: 45,
  estimate_unanswered: 40,
};

export function parseDateLike(value: DateLike): Date | null {
  if (value == null) return null;
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') {
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === 'string') {
    // Date-only strings parse as UTC midnight; pin them to local noon so
    // day math does not shift by timezone.
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
    if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d;
  }
  if (typeof (value as { toDate?: unknown }).toDate === 'function') {
    const d = (value as { toDate: () => Date }).toDate();
    return d instanceof Date && !isNaN(d.getTime()) ? d : null;
  }
  if (typeof (value as { seconds?: unknown }).seconds === 'number') {
    return new Date((value as { seconds: number }).seconds * 1000);
  }
  return null;
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Whole calendar days from `now` until `date` (negative = past). */
export function daysUntil(date: Date, now: Date): number {
  return Math.round((startOfDay(date) - startOfDay(now)) / DAY_MS);
}

export function ageInDays(date: Date | null, now: Date): number {
  if (!date) return 0;
  return Math.max(0, Math.floor((now.getTime() - date.getTime()) / DAY_MS));
}

function amountTier(amount: number | undefined): number {
  if (amount == null || !(amount > 0)) return 0;
  if (amount >= 50_000) return 25;
  if (amount >= 10_000) return 15;
  if (amount >= 1_000) return 8;
  return 3;
}

function scoreItem(
  kind: ActionKind,
  opts: { daysOverdue: number; ageDays: number; amount?: number; bonus?: number },
): number {
  return (
    BASE_SCORE[kind] +
    Math.min(60, opts.daysOverdue * 3) +
    Math.min(30, opts.ageDays) +
    amountTier(opts.amount) +
    (opts.bonus ?? 0)
  );
}

export function severityForScore(score: number): ActionSeverity {
  if (score >= 130) return 'critical';
  if (score >= 85) return 'high';
  return 'medium';
}

/** Exact money, tabular-friendly: $12,345.67 — never rounded to $12K. */
export function fmtMoney(amount: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

function dueLabel(daysOverdue: number, dueIn: number | null): string {
  if (daysOverdue > 0) return `${daysOverdue}d overdue`;
  if (dueIn === 0) return 'due today';
  if (dueIn != null) return `due in ${dueIn}d`;
  return '';
}

// ── Per-source builders ──────────────────────────────────────────────────────

function apItems(invoices: ApInvoiceLike[], now: Date): ActionItem[] {
  const out: ActionItem[] = [];
  for (const inv of invoices) {
    const payment = String(inv.paymentStatus || '').toLowerCase();
    if (String(inv.status || '').toLowerCase() === 'rejected') continue;
    const vendor0 = inv.vendor || 'Vendor';
    const job0 = inv.jobName ? ` · ${inv.jobName}` : '';
    // Paid in full but waiver still missing: payment logging must never
    // fake the waiver, so the chase row stays until the real one lands.
    if (payment === 'paid') {
      if (inv.lienWaiverReceived === true) continue;
      const paidAmt = Number(inv.paidAmount ?? inv.amount ?? 0);
      const ageDays = ageInDays(parseDateLike(inv.paidDate) ?? parseDateLike(inv.invoiceDate), now);
      const score = scoreItem('ap_waiver', { daysOverdue: 0, ageDays, amount: paidAmt, bonus: 20 });
      const payer = inv.paymentPayer === 'homeowner' ? ' by the homeowner'
        : inv.paymentPayer === 'skyeline' ? ' by Skyeline'
        : inv.paymentPayer === 'other' ? ' by someone else' : '';
      out.push({
        id: `ap_waiver:${inv.id}`, kind: 'ap_waiver',
        title: `Get lien waiver from ${vendor0}${job0}`,
        consequence: `${fmtMoney(paidAmt)} paid${payer}, but no lien waiver is on file. Logging the payment did not record a waiver — chase the signed waiver so the job is protected.`,
        href: '/ap', amount: paidAmt, daysOverdue: 0, ageDays, score,
        severity: severityForScore(score), apInvoiceId: inv.id, lienWaiverReceived: false, apPaymentStatus: 'paid',
      });
      continue;
    }
    const outstanding = Math.max(
      0,
      Number(inv.amount ?? 0) - Number(inv.paidAmount ?? 0),
    );
    if (!(outstanding > 0)) continue;

    const due = parseDateLike(inv.dueDate);
    const dueIn = due ? daysUntil(due, now) : null;
    const daysOverdue = dueIn != null && dueIn < 0 ? -dueIn : 0;
    const waiverMissing = inv.lienWaiverReceived !== true;
    const vendor = inv.vendor || 'Vendor';
    const job = inv.jobName ? ` · ${inv.jobName}` : '';
    const ageDays = ageInDays(
      parseDateLike(inv.invoiceDate),
      now,
    );

    if (dueIn != null && dueIn <= 7) {
      // Due within a week (or overdue): the payment itself is the action.
      const bonus = (waiverMissing ? 20 : 0) + (dueIn <= 2 ? 15 : 0);
      const score = scoreItem('ap_due', {
        daysOverdue,
        ageDays,
        amount: outstanding,
        bonus,
      });
      out.push({
        id: `ap_due:${inv.id}`,
        kind: 'ap_due',
        title: `Pay ${vendor}${job}`,
        consequence:
          `${fmtMoney(outstanding)} ${dueLabel(daysOverdue, dueIn)}.` +
          (waiverMissing
            ? ' No lien waiver on file — payment is blocked until it arrives, and an unpaid sub can lien the job.'
            : ' Late payment risks a lien and the sub walking off the next job.'),
        href: '/ap',
        amount: outstanding,
        dueDate: due ? due.toISOString().slice(0, 10) : undefined,
        daysOverdue,
        ageDays,
        score,
        severity: severityForScore(score),
        apInvoiceId: inv.id,
        lienWaiverReceived: !waiverMissing,
        apPaymentStatus: payment,
      });
    } else if (
      waiverMissing &&
      ((dueIn != null && dueIn <= 14) || (dueIn == null && ageDays >= 21))
    ) {
      // Not due yet, but the waiver chase has to start now or payment
      // day arrives with the gate shut.
      const score = scoreItem('ap_waiver', {
        daysOverdue: 0,
        ageDays,
        amount: outstanding,
      });
      out.push({
        id: `ap_waiver:${inv.id}`,
        kind: 'ap_waiver',
        title: `Get lien waiver from ${vendor}${job}`,
        consequence: `${fmtMoney(outstanding)} unpaid with no lien waiver on file${
          dueIn != null ? `, ${dueLabel(0, dueIn)}` : ''
        }. Without the waiver the payment cannot go out.`,
        href: '/ap',
        amount: outstanding,
        dueDate: due ? due.toISOString().slice(0, 10) : undefined,
        daysOverdue: 0,
        ageDays,
        score,
        severity: severityForScore(score),
        apInvoiceId: inv.id,
        lienWaiverReceived: false,
        apPaymentStatus: payment,
      });
    }
  }
  return out;
}

function bidUnansweredItems(
  requests: BidRequestLike[],
  now: Date,
): ActionItem[] {
  const out: ActionItem[] = [];
  for (const req of requests) {
    if (String(req.status || '').toLowerCase() !== 'open') continue;
    const vendors = Array.isArray(req.vendors) ? req.vendors : [];
    let waiting: number;
    if (vendors.length > 0) {
      waiting = vendors.filter((v) => {
        const s = String(v.bidStatus || 'pending').toLowerCase();
        return s !== 'submitted' && s !== 'declined' && s !== 'expired';
      }).length;
    } else {
      waiting = Array.isArray(req.invitedSubIds) ? req.invitedSubIds.length : 0;
    }
    if (waiting === 0) continue;

    const due = parseDateLike(req.dueDate);
    const dueIn = due ? daysUntil(due, now) : null;
    const daysOverdue = dueIn != null && dueIn < 0 ? -dueIn : 0;
    const ageDays = ageInDays(parseDateLike(req.createdAt), now);
    // Surface when the deadline is close/past, or the invite has sat
    // unanswered for 5+ days (same threshold as the old follow-up card).
    if (!((dueIn != null && dueIn <= 3) || ageDays >= 5)) continue;

    const trade = req.trade || req.scope || 'Trade';
    const project = req.projectName || 'Project';
    const score = scoreItem('bid_unanswered', {
      daysOverdue,
      ageDays,
      bonus: dueIn != null && dueIn <= 1 ? 15 : 0,
    });
    out.push({
      id: `bid_unanswered:${req.id}`,
      kind: 'bid_unanswered',
      title: `${waiting} sub${waiting === 1 ? '' : 's'} haven't answered — ${trade}, ${project}`,
      consequence:
        (dueIn != null
          ? `Bids ${dueLabel(daysOverdue, dueIn)}. `
          : `Invited ${ageDays}d ago. `) +
        'No answer means no number to level, and the trade starts late or gets priced blind.',
      href: req.projectId ? `/projects/${req.projectId}/bids` : '/projects',
      dueDate: due ? due.toISOString().slice(0, 10) : undefined,
      daysOverdue,
      ageDays,
      score,
      severity: severityForScore(score),
    });
  }
  return out;
}

function bidUnleveledItems(
  bids: BidLike[],
  requests: BidRequestLike[],
  now: Date,
): ActionItem[] {
  const requestById = new Map(requests.map((r) => [r.id, r]));
  const groups = new Map<string, BidLike[]>();
  for (const bid of bids) {
    if (String(bid.status || '').toLowerCase() !== 'received') continue;
    // If the request is already decided, a stray 'received' bid is not
    // an open decision.
    const req = bid.bidRequestId ? requestById.get(bid.bidRequestId) : undefined;
    if (
      req &&
      ['awarded', 'closed', 'selected_pending_paperwork'].includes(
        String(req.status || '').toLowerCase(),
      )
    ) {
      continue;
    }
    const key =
      bid.bidRequestId ||
      `${bid.projectId || 'unknown'}:${(bid.trade || 'trade').toLowerCase()}`;
    const list = groups.get(key) ?? [];
    list.push(bid);
    groups.set(key, list);
  }

  const out: ActionItem[] = [];
  for (const [key, group] of groups) {
    const ages = group.map((b) => ageInDays(parseDateLike(b.submittedAt), now));
    const ageDays = Math.max(0, ...ages);
    // Give fresh bids two days to accumulate before calling it a stall.
    if (ageDays < 2) continue;
    const first = group[0];
    const req = first.bidRequestId
      ? requestById.get(first.bidRequestId)
      : undefined;
    const trade = first.trade || req?.trade || 'Trade';
    const project = first.projectName || req?.projectName || 'Project';
    const totals = group
      .map((b) => Number(b.totalAmount ?? 0))
      .filter((n) => n > 0);
    const low = totals.length ? Math.min(...totals) : undefined;
    const high = totals.length ? Math.max(...totals) : undefined;
    const score = scoreItem('bid_unleveled', {
      daysOverdue: 0,
      ageDays,
      amount: low,
    });
    out.push({
      id: `bid_unleveled:${key}`,
      kind: 'bid_unleveled',
      title: `${group.length} ${trade} bid${group.length === 1 ? '' : 's'} to level — ${project}`,
      consequence:
        `Oldest bid in ${ageDays}d ago, none awarded.` +
        (low != null && high != null && group.length > 1
          ? ` Spread ${fmtMoney(low)}–${fmtMoney(high)}.`
          : '') +
        ' Until one is picked, the budget number for this trade is a guess.',
      href: first.projectId
        ? `/projects/${first.projectId}/bids`
        : '/projects',
      amount: low,
      daysOverdue: 0,
      ageDays,
      score,
      severity: severityForScore(score),
    });
  }
  return out;
}

// Mirrors FINAL_LIFECYCLE_STATES in lib/selectionsProgress.ts — kept
// local so this module stays Firebase-free. Change both together.
const FINAL_SELECTION_LIFECYCLE = new Set([
  'GC-Approved',
  'Ordered',
  'Received',
  'Installed',
]);

function selectionDecided(s: SelectionLike): boolean {
  if (s.locked || s.gcApproved) return true;
  if (s.clientPreference?.optionId) return true;
  if (s.selectedOptionId) return true;
  if (s.lifecycle && FINAL_SELECTION_LIFECYCLE.has(s.lifecycle)) return true;
  return String(s.clientApprovalStatus || '').toLowerCase() === 'approved';
}

function selectionItems(selections: SelectionLike[], now: Date): ActionItem[] {
  // Group by project: one ranked row per job, scored by its worst item,
  // so 30 waiting selections on one house cannot flood the list.
  interface Bucket {
    projectId?: string;
    projectName?: string;
    count: number;
    worstOverdue: number;
    oldestAge: number;
    nearestDueIn: number | null;
    exampleLabel: string;
  }
  const buckets = new Map<string, Bucket>();
  for (const s of selections) {
    if (selectionDecided(s)) continue;
    const due = parseDateLike(s.dueDate);
    const dueIn = due ? daysUntil(due, now) : null;
    const ageDays = ageInDays(
      parseDateLike(s.updatedAt) ?? parseDateLike(s.createdAt),
      now,
    );
    const dueSoon = dueIn != null && dueIn <= 7;
    const waitingOnClient =
      s.lifecycle === 'Client-Reviewing' && ageDays >= 7;
    if (!dueSoon && !waitingOnClient) continue;

    const key = s.projectId || 'unknown-project';
    const label = [s.category, s.area || s.room].filter(Boolean).join(' — ');
    const bucket = buckets.get(key) ?? {
      projectId: s.projectId,
      projectName: s.projectName,
      count: 0,
      worstOverdue: 0,
      oldestAge: 0,
      nearestDueIn: null,
      exampleLabel: label || 'Selection',
    };
    bucket.count += 1;
    bucket.worstOverdue = Math.max(
      bucket.worstOverdue,
      dueIn != null && dueIn < 0 ? -dueIn : 0,
    );
    bucket.oldestAge = Math.max(bucket.oldestAge, ageDays);
    if (dueIn != null) {
      bucket.nearestDueIn =
        bucket.nearestDueIn == null
          ? dueIn
          : Math.min(bucket.nearestDueIn, dueIn);
    }
    if (!bucket.projectName && s.projectName) bucket.projectName = s.projectName;
    buckets.set(key, bucket);
  }

  const out: ActionItem[] = [];
  for (const [key, b] of buckets) {
    const score = scoreItem('selection_due', {
      daysOverdue: b.worstOverdue,
      ageDays: b.oldestAge,
      bonus: Math.min(15, (b.count - 1) * 3),
    });
    const where = b.projectName ? ` — ${b.projectName}` : '';
    out.push({
      id: `selection_due:${key}`,
      kind: 'selection_due',
      title: `${b.count} selection${b.count === 1 ? '' : 's'} waiting on the client${where}`,
      consequence:
        (b.worstOverdue > 0
          ? `Oldest is ${b.worstOverdue}d past its decision date (${b.exampleLabel}). `
          : b.nearestDueIn != null
            ? `Next decision ${dueLabel(0, b.nearestDueIn)} (${b.exampleLabel}). `
            : `Waiting ${b.oldestAge}d (${b.exampleLabel}). `) +
        'Late picks push ordering, and ordering pushes the install date.',
      href: b.projectId ? `/projects/${b.projectId}/design` : '/projects',
      daysOverdue: b.worstOverdue,
      ageDays: b.oldestAge,
      score,
      severity: severityForScore(score),
    });
  }
  return out;
}

function changeOrderItems(
  orders: ChangeOrderLike[],
  now: Date,
): ActionItem[] {
  const out: ActionItem[] = [];
  for (const co of orders) {
    if (String(co.status || '').toLowerCase() !== 'pending') continue;
    const ageDays = ageInDays(parseDateLike(co.createdAt), now);
    // Same-day pending is normal workflow; two days is a stall.
    if (ageDays < 2) continue;
    const amount = Number(co.amount ?? 0);
    const score = scoreItem('co_pending', {
      daysOverdue: 0,
      ageDays,
      amount: amount !== 0 ? Math.abs(amount) : undefined,
    });
    out.push({
      id: `co_pending:${co.id}`,
      kind: 'co_pending',
      title: `Change order waiting: ${co.title || 'Untitled'}${
        co.projectName ? ` · ${co.projectName}` : ''
      }`,
      consequence: `${fmtMoney(amount)} undecided for ${ageDays}d. Work done before approval is work you may not get paid for; work held up is schedule lost.`,
      href: co.projectId
        ? `/projects/${co.projectId}/change-orders`
        : '/change-orders',
      amount,
      daysOverdue: 0,
      ageDays,
      score,
      severity: severityForScore(score),
    });
  }
  return out;
}

function estimateItems(estimates: EstimateLike[], now: Date): ActionItem[] {
  const out: ActionItem[] = [];
  for (const est of estimates) {
    if (String(est.status || '').toLowerCase() !== 'sent') continue;
    const sentAt = parseDateLike(est.sentAt) ?? parseDateLike(est.updatedAt);
    const ageDays = ageInDays(sentAt, now);
    const valid = parseDateLike(est.validUntil);
    const validIn = valid ? daysUntil(valid, now) : null;
    const daysOverdue = validIn != null && validIn < 0 ? -validIn : 0;
    if (!(ageDays >= 5 || (validIn != null && validIn <= 7))) continue;
    const amount = Number(est.totalAmount ?? 0);
    const score = scoreItem('estimate_unanswered', {
      daysOverdue,
      ageDays,
      amount: amount > 0 ? amount : undefined,
    });
    const who = est.clientName || est.projectName || est.title || 'Client';
    out.push({
      id: `estimate_unanswered:${est.id}`,
      kind: 'estimate_unanswered',
      title: `Estimate unanswered — ${who}`,
      consequence:
        `${fmtMoney(amount)} sent ${ageDays}d ago with no answer` +
        (validIn != null
          ? validIn < 0
            ? `; the price expired ${daysOverdue}d ago.`
            : `; price holds ${validIn} more day${validIn === 1 ? '' : 's'}.`
          : '.') +
        ' Silence usually means a competitor is answering instead.',
      href: '/estimates',
      amount: amount > 0 ? amount : undefined,
      dueDate: valid ? valid.toISOString().slice(0, 10) : undefined,
      daysOverdue,
      ageDays,
      score,
      severity: severityForScore(score),
    });
  }
  return out;
}

/**
 * Build every current exception, ranked worst-first and capped.
 * Returns the capped list plus the uncapped total so the UI can say
 * "+N more" instead of pretending the list is everything.
 */
export function buildActionItems(
  input: ActionCenterInput,
  now: Date = new Date(),
  limit: number = ACTION_CENTER_LIMIT,
): { items: ActionItem[]; total: number } {
  const all = [
    ...apItems(input.apInvoices ?? [], now),
    ...bidUnansweredItems(input.bidRequests ?? [], now),
    ...bidUnleveledItems(input.bids ?? [], input.bidRequests ?? [], now),
    ...selectionItems(input.selections ?? [], now),
    ...changeOrderItems(input.changeOrders ?? [], now),
    ...estimateItems(input.estimates ?? [], now),
  ];
  return { items: rankActionItems(all, limit), total: all.length };
}

/**
 * Deterministic ranking: score desc, then earliest due date, then id —
 * so the list never reshuffles between snapshots for equal items.
 */
export function rankActionItems(
  items: ActionItem[],
  limit: number = ACTION_CENTER_LIMIT,
): ActionItem[] {
  return [...items]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const ad = a.dueDate ?? '9999-12-31';
      const bd = b.dueDate ?? '9999-12-31';
      if (ad !== bd) return ad < bd ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })
    .slice(0, Math.max(0, limit));
}

export const ACTION_KIND_LABEL: Record<ActionKind, string> = {
  ap_due: 'Pay',
  ap_waiver: 'Waiver',
  bid_unanswered: 'Bids',
  bid_unleveled: 'Level bids',
  selection_due: 'Selections',
  co_pending: 'Change order',
  estimate_unanswered: 'Estimate',
};
