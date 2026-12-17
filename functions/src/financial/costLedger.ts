// One cost ledger / invoice register — first slice (read model only).
//
// SkyelineOS keeps money in three places that never added up in one view:
//   - ap_invoices (top-level)          sub/vendor bills, keyed by jobName
//   - projects/{id}/expenses           captured costs (receipts, direct buys)
//   - projects/{id}/clientInvoices     what the client owes us per draw
//
// This module aggregates those EXISTING collections into one register:
// unified entries + per-project totals, all integer cents. It writes
// nothing, migrates nothing, and creates no parallel records — the source
// docs stay the only truth; this is a lens over them.
//
// Semantics (the parts that must not lie):
//   - AP invoice marked paid auto-creates projects/{id}/expenses/ap-{id}
//     (ap/apRoutes.ts). That expense is the SAME money as the AP invoice,
//     so an expense linked to a counted AP invoice is listed in the
//     register but excluded from expense totals (duplicateExcluded*).
//     Counting both would double every paid sub bill.
//   - AP `pending_review` invoices are candidates, not confirmed bills:
//     listed, but kept out of billed totals in their own bucket until a
//     human approves them. `rejected` never counts.
//   - Client invoice `draft` is not billed yet; `void` never counts.
//     `overdue` is derived at read time (payments/clientInvoice.ts).
//   - Unknown amounts are unknown, never zero: an AP invoice whose amount
//     was never extracted (null/0) is listed with billedCents=null and
//     counted in unknownAmountCount, not folded into totals as $0.
//   - AP invoices carry a jobName string and, since wave 3B, a stamped
//     projectId when assignment was explicit or the name matched exactly
//     one project (ap/projectAttribution.ts). The stamp wins over the
//     name (rename-proof); a dangling stamp (project deleted) lands in
//     unassigned rather than falling back to a possibly stale name.
//     Unstamped legacy invoices join only on an exact, unambiguous name
//     match. No match — or a name shared by two projects — lands in the
//     unassigned bucket. Never guessed onto a job. One exception above
//     even the stamp: a paid AP invoice's auto-created expense lives
//     under projects/{id}/expenses, and that path is authoritative — the
//     cost stays on the project whose draw billed it.
//   - An overpaid AP invoice (paidAmount > amount) never offsets other
//     subs' balances: balance totals clamp per invoice at $0 and the
//     excess surfaces as overpaidCents.
//   - Expenses are costs already incurred (receipt captured = money out),
//     so they add to incurred + paid-out, never to "owed to subs". Only
//     unpaid/partial AP balances are owed.
//   - cashNet / openNet are labeled arithmetic, NOT profit: recorded
//     records only, contract value and un-entered costs are not in here.

import { deriveEffectiveStatus, dollarsToCents } from '../payments/clientInvoice';

export type LedgerSource = 'ap_invoice' | 'expense' | 'client_invoice';

export interface LedgerEntry {
  id: string;
  source: LedgerSource;
  projectId: string | null;
  /** Project name, or the raw AP jobName when unassigned. */
  projectName: string | null;
  counterparty: string | null; // vendor (AP/expense) or client/project (invoice)
  description: string | null;
  trade: string | null;
  date: string | null; // YYYY-MM-DD when known
  dueDate: string | null;
  status: string;
  paymentStatus: string | null;
  /** Null = amount unknown (never extracted / not recorded), not $0. */
  billedCents: number | null;
  paidCents: number | null;
  balanceCents: number | null;
  countedInTotals: boolean;
  exclusionReason:
    | 'rejected'
    | 'void'
    | 'draft'
    | 'pending_review'
    | 'duplicate_of_ap_invoice'
    | 'unknown_amount'
    | null;
  /** apInvoiceId on an expense; drawPeriodId on a client invoice. */
  linkedId: string | null;
}

export interface ApTotals {
  billedCents: number;
  paidCents: number;
  balanceCents: number;
  count: number;
  pendingReviewCents: number;
  pendingReviewCount: number;
  unknownAmountCount: number;
  unknownPaidCount: number;
  /** Paid beyond billed, kept OUT of balanceCents so an overpayment
   *  never masks what other subs are still owed. */
  overpaidCents: number;
}

export interface ExpenseTotals {
  /** Direct (non-AP-duplicate) recorded costs. */
  totalCents: number;
  count: number;
  duplicateExcludedCents: number;
  duplicateExcludedCount: number;
  unknownAmountCount: number;
}

export interface ClientInvoiceTotals {
  billedCents: number;
  paidCents: number;
  balanceCents: number;
  overdueBalanceCents: number;
  count: number;
  draftCents: number;
  draftCount: number;
  voidCount: number;
  unknownAmountCount: number;
  unknownPaidCount: number;
  /** Collected beyond billed, clamped out of balance totals. */
  overpaidCents: number;
}

export interface ProjectLedger {
  projectId: string | null;
  projectName: string;
  ap: ApTotals;
  expenses: ExpenseTotals;
  clientInvoices: ClientInvoiceTotals;
  cost: {
    /** AP billed (approved) + direct expenses. */
    incurredCents: number;
    /** AP paid + direct expenses (expenses are money already out). */
    paidOutCents: number;
    /** Unpaid/partial AP balance — what subs/vendors are still owed. */
    owedToSubsCents: number;
  };
  receivable: {
    billedCents: number;
    collectedCents: number;
    outstandingCents: number;
    overdueCents: number;
  };
  /** Collected from client − paid out. Recorded records only; not profit. */
  cashNetCents: number;
  /** Client still owes − subs still owed. */
  openNetCents: number;
  hasUnknownAmounts: boolean;
  entryCount: number;
}

export interface CostLedger {
  generatedAt: string;
  projects: ProjectLedger[];
  /** AP invoices with no resolvable project (unmatched/ambiguous name, dangling stamp). Never guessed. */
  unassigned: ProjectLedger;
  totals: ProjectLedger;
  entries: LedgerEntry[];
}

export interface LedgerInput {
  projects: Array<{ id: string; name?: string }>;
  apInvoices: Array<{ id: string; data: any }>;
  /** projectId from the doc path (projects/{id}/expenses/{doc}), not the body. */
  expenses: Array<{ id: string; projectId: string; data: any }>;
  clientInvoices: Array<{ id: string; projectId: string; data: any }>;
  /** YYYY-MM-DD (America/Denver) for derived overdue. Injected: pure. */
  today: string;
}

const finite = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/** Float dollars → cents, or null when the amount is genuinely unknown. */
function knownDollarsToCents(v: unknown): number | null {
  const n = finite(v);
  if (n === null || n === 0) return null;
  return dollarsToCents(n);
}

function ymd(v: unknown): string | null {
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const d = (v as any)?.toDate?.();
  if (d instanceof Date && !Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return null;
}

function emptyLedger(projectId: string | null, projectName: string): ProjectLedger {
  return {
    projectId,
    projectName,
    ap: {
      billedCents: 0, paidCents: 0, balanceCents: 0, count: 0,
      pendingReviewCents: 0, pendingReviewCount: 0,
      unknownAmountCount: 0, unknownPaidCount: 0, overpaidCents: 0,
    },
    expenses: {
      totalCents: 0, count: 0,
      duplicateExcludedCents: 0, duplicateExcludedCount: 0,
      unknownAmountCount: 0,
    },
    clientInvoices: {
      billedCents: 0, paidCents: 0, balanceCents: 0, overdueBalanceCents: 0,
      count: 0, draftCents: 0, draftCount: 0, voidCount: 0,
      unknownAmountCount: 0, unknownPaidCount: 0, overpaidCents: 0,
    },
    cost: { incurredCents: 0, paidOutCents: 0, owedToSubsCents: 0 },
    receivable: { billedCents: 0, collectedCents: 0, outstandingCents: 0, overdueCents: 0 },
    cashNetCents: 0,
    openNetCents: 0,
    hasUnknownAmounts: false,
    entryCount: 0,
  };
}

function finalize(l: ProjectLedger): ProjectLedger {
  l.cost = {
    incurredCents: l.ap.billedCents + l.expenses.totalCents,
    paidOutCents: l.ap.paidCents + l.expenses.totalCents,
    owedToSubsCents: l.ap.balanceCents,
  };
  l.receivable = {
    billedCents: l.clientInvoices.billedCents,
    collectedCents: l.clientInvoices.paidCents,
    outstandingCents: l.clientInvoices.balanceCents,
    overdueCents: l.clientInvoices.overdueBalanceCents,
  };
  l.cashNetCents = l.receivable.collectedCents - l.cost.paidOutCents;
  l.openNetCents = l.receivable.outstandingCents - l.cost.owedToSubsCents;
  l.hasUnknownAmounts =
    l.ap.unknownAmountCount > 0 ||
    l.ap.unknownPaidCount > 0 ||
    l.expenses.unknownAmountCount > 0 ||
    l.clientInvoices.unknownAmountCount > 0 ||
    l.clientInvoices.unknownPaidCount > 0;
  return l;
}

function addInto(target: ProjectLedger, src: ProjectLedger): void {
  for (const k of Object.keys(target.ap) as Array<keyof ApTotals>) target.ap[k] += src.ap[k];
  for (const k of Object.keys(target.expenses) as Array<keyof ExpenseTotals>) {
    target.expenses[k] += src.expenses[k];
  }
  for (const k of Object.keys(target.clientInvoices) as Array<keyof ClientInvoiceTotals>) {
    target.clientInvoices[k] += src.clientInvoices[k];
  }
  target.entryCount += src.entryCount;
}

export function buildCostLedger(input: LedgerInput): CostLedger {
  const entries: LedgerEntry[] = [];

  // Project buckets + exact-name index for the AP jobName join. A name
  // shared by two projects is ambiguous → unassigned, never a coin flip.
  const byProject = new Map<string, ProjectLedger>();
  const nameToIds = new Map<string, string[]>();
  for (const p of input.projects || []) {
    const name = String(p?.name || '').trim() || p.id;
    byProject.set(p.id, emptyLedger(p.id, name));
    const key = name.toLowerCase();
    nameToIds.set(key, [...(nameToIds.get(key) || []), p.id]);
  }
  const unassigned = emptyLedger(null, 'Unassigned (no matching job)');
  const bucketForProjectId = (projectId: string): ProjectLedger => {
    let b = byProject.get(projectId);
    if (!b) {
      // Expense/invoice under a project doc that no longer lists — keep it
      // visible under its id rather than dropping money from the register.
      b = emptyLedger(projectId, projectId);
      byProject.set(projectId, b);
    }
    return b;
  };
  const bucketForJobName = (jobName: unknown): ProjectLedger => {
    const key = String(jobName || '').trim().toLowerCase();
    const ids = key ? nameToIds.get(key) : undefined;
    return ids && ids.length === 1 ? byProject.get(ids[0])! : unassigned;
  };

  // AP invoice → project of its linked (non-void) expense, when exactly
  // one project claims it. Authoritative over the jobName join (above).
  const apLinkedProjects = new Map<string, Set<string>>();
  for (const { id, projectId, data } of input.expenses || []) {
    if (String(data?.status || 'pending') === 'void') continue;
    const apId =
      (typeof data?.apInvoiceId === 'string' && data.apInvoiceId) ||
      (id.startsWith('ap-') ? id.slice(3) : null);
    if (!apId) continue;
    const set = apLinkedProjects.get(apId) || new Set<string>();
    set.add(projectId);
    apLinkedProjects.set(apId, set);
  }

  // ── AP invoices ──────────────────────────────────────────────────────────
  // First pass decides which AP invoices count, so the expense pass can
  // tell a true duplicate (AP counted) from the only record of a cost
  // (AP rejected/pending/missing → the expense itself counts).
  const countedApIds = new Set<string>();
  for (const { id, data } of input.apInvoices || []) {
    const inv = data || {};
    const status = String(inv.status || 'pending_review');
    const paymentStatus = String(inv.paymentStatus || 'unpaid');
    const billedCents = knownDollarsToCents(inv.amount);
    const linked = apLinkedProjects.get(id);
    const stampedId =
      typeof inv.projectId === 'string' && inv.projectId.trim()
        ? inv.projectId.trim() : null;
    const bucket =
      linked && linked.size === 1
        ? bucketForProjectId([...linked][0])
        : stampedId
          ? (byProject.has(stampedId) ? byProject.get(stampedId)! : unassigned)
          : bucketForJobName(inv.jobName);
    bucket.entryCount++;

    let paidCents: number | null = 0;
    if (paymentStatus === 'paid') {
      // UI marks paid with a date but sometimes no amount → paid in full.
      paidCents = knownDollarsToCents(inv.paidAmount) ?? billedCents;
    } else if (paymentStatus === 'partial') {
      paidCents = knownDollarsToCents(inv.paidAmount); // null = unknown
    }
    const balanceCents =
      billedCents !== null && paidCents !== null ? billedCents - paidCents : null;

    let exclusion: LedgerEntry['exclusionReason'] = null;
    if (status === 'rejected') exclusion = 'rejected';
    else if (status === 'pending_review') exclusion = 'pending_review';
    else if (billedCents === null) exclusion = 'unknown_amount';

    if (exclusion === 'pending_review') {
      bucket.ap.pendingReviewCount++;
      if (billedCents !== null) bucket.ap.pendingReviewCents += billedCents;
      else bucket.ap.unknownAmountCount++;
    } else if (exclusion === 'unknown_amount') {
      bucket.ap.unknownAmountCount++;
    } else if (exclusion === null) {
      countedApIds.add(id);
      bucket.ap.count++;
      bucket.ap.billedCents += billedCents!;
      if (paidCents !== null) bucket.ap.paidCents += paidCents;
      else bucket.ap.unknownPaidCount++;
      if (balanceCents !== null) {
        bucket.ap.balanceCents += Math.max(0, balanceCents);
        if (balanceCents < 0) bucket.ap.overpaidCents += -balanceCents;
      }
    }

    entries.push({
      id, source: 'ap_invoice',
      projectId: bucket.projectId,
      projectName: bucket.projectId ? bucket.projectName : (inv.jobName || null),
      counterparty: inv.vendor || inv.fromName || null,
      description: inv.subject || null,
      trade: inv.trade || null,
      date: ymd(inv.invoiceDate),
      dueDate: ymd(inv.dueDate),
      status, paymentStatus,
      billedCents, paidCents, balanceCents,
      countedInTotals: exclusion === null,
      exclusionReason: exclusion,
      linkedId: null,
    });
  }

  // ── Expenses ─────────────────────────────────────────────────────────────
  for (const { id, projectId, data } of input.expenses || []) {
    const exp = data || {};
    const status = String(exp.status || 'pending');
    const amountCents = knownDollarsToCents(exp.amount);
    const bucket = bucketForProjectId(projectId);
    bucket.entryCount++;

    const apInvoiceId =
      (typeof exp.apInvoiceId === 'string' && exp.apInvoiceId) ||
      (id.startsWith('ap-') ? id.slice(3) : null);

    let exclusion: LedgerEntry['exclusionReason'] = null;
    if (status === 'void') exclusion = 'void';
    else if (apInvoiceId && countedApIds.has(apInvoiceId)) {
      exclusion = 'duplicate_of_ap_invoice';
    } else if (amountCents === null) exclusion = 'unknown_amount';

    if (exclusion === 'duplicate_of_ap_invoice') {
      bucket.expenses.duplicateExcludedCount++;
      if (amountCents !== null) bucket.expenses.duplicateExcludedCents += amountCents;
    } else if (exclusion === 'unknown_amount') {
      bucket.expenses.unknownAmountCount++;
    } else if (exclusion === null) {
      bucket.expenses.count++;
      bucket.expenses.totalCents += amountCents!;
    }

    entries.push({
      id, source: 'expense',
      projectId, projectName: bucket.projectName,
      counterparty: exp.vendor || null,
      description: exp.description || null,
      trade: exp.tradeCategory || exp.category || null,
      date: ymd(exp.date),
      dueDate: null,
      status, paymentStatus: null,
      billedCents: amountCents,
      paidCents: amountCents, // captured cost = money already out
      balanceCents: amountCents === null ? null : 0,
      countedInTotals: exclusion === null,
      exclusionReason: exclusion,
      linkedId: apInvoiceId,
    });
  }

  // ── Client invoices ──────────────────────────────────────────────────────
  for (const { id, projectId, data } of input.clientInvoices || []) {
    const inv = data || {};
    const status = String(inv.status || 'draft');
    // amountDueCents is the invoice TOTAL (payments/clientInvoice.ts:
    // balance = amountDue − amountPaid). Missing/non-finite is unknown,
    // never a silent $0 — same rule as the AP/expense paths.
    const billedRaw = finite(inv.amountDueCents);
    const billedCents = billedRaw === null ? null : Math.round(billedRaw);
    const paidRaw = finite(inv.amountPaidCents);
    const paidCents = paidRaw === null ? null : Math.round(paidRaw);
    const balanceRaw = finite(inv.balanceCents);
    const balanceCents =
      balanceRaw !== null
        ? Math.round(balanceRaw)
        : billedCents !== null && paidCents !== null
          ? billedCents - paidCents
          : null;
    // Unknown balance: neither "overdue" nor "paid" can be claimed —
    // keep the stored status rather than deriving from a fake $0.
    const effective =
      balanceCents === null
        ? (status as ReturnType<typeof deriveEffectiveStatus>)
        : deriveEffectiveStatus(
            { status: status as any, balanceCents, dueDate: inv.dueDate || null },
            input.today,
          );
    const bucket = bucketForProjectId(projectId);
    bucket.entryCount++;

    let exclusion: LedgerEntry['exclusionReason'] = null;
    if (status === 'void') { exclusion = 'void'; bucket.clientInvoices.voidCount++; }
    else if (status === 'draft') {
      // Drafts are excluded anyway; a draft with no amount yet is not an
      // unknown-amount warning.
      exclusion = 'draft';
      bucket.clientInvoices.draftCount++;
      if (billedCents !== null) bucket.clientInvoices.draftCents += billedCents;
    } else if (billedCents === null) {
      exclusion = 'unknown_amount';
      bucket.clientInvoices.unknownAmountCount++;
    } else {
      bucket.clientInvoices.count++;
      bucket.clientInvoices.billedCents += billedCents;
      if (paidCents !== null) bucket.clientInvoices.paidCents += paidCents;
      else bucket.clientInvoices.unknownPaidCount++;
      if (balanceCents !== null) {
        bucket.clientInvoices.balanceCents += Math.max(0, balanceCents);
        if (balanceCents < 0) bucket.clientInvoices.overpaidCents += -balanceCents;
        if (effective === 'overdue') {
          bucket.clientInvoices.overdueBalanceCents += Math.max(0, balanceCents);
        }
      }
    }

    entries.push({
      id, source: 'client_invoice',
      projectId, projectName: bucket.projectName,
      counterparty: inv.projectName || bucket.projectName,
      description: inv.periodLabel
        ? `Draw ${inv.drawNumber ?? ''} — ${inv.periodLabel}`.trim()
        : null,
      trade: null,
      date: ymd(inv.createdAt),
      dueDate: ymd(inv.dueDate),
      status: effective, paymentStatus: status,
      billedCents, paidCents, balanceCents,
      countedInTotals: exclusion === null,
      exclusionReason: exclusion,
      linkedId: inv.drawPeriodId || null,
    });
  }

  const projects = [...byProject.values()]
    .map(finalize)
    .sort((a, b) => b.cost.incurredCents - a.cost.incurredCents);
  finalize(unassigned);

  const totals = emptyLedger(null, 'All jobs');
  for (const p of projects) addInto(totals, p);
  addInto(totals, unassigned);
  finalize(totals);

  entries.sort((a, b) => {
    if (a.date === b.date) return a.id < b.id ? -1 : 1;
    if (!a.date) return 1;
    if (!b.date) return -1;
    return a.date < b.date ? 1 : -1; // newest first
  });

  return {
    generatedAt: new Date().toISOString(),
    projects,
    unassigned,
    totals,
    entries,
  };
}
