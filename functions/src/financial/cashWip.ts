// Cross-job cash / WIP first slice — per-project contract, billed,
// collected, balance due, AP unpaid, and overdue counts, aggregated from
// records already in Firestore. No new collection, no migration.
//
// Sources (all pre-existing):
//   projects/{id}                        contractAmount (legacy: contractValue)
//   projects/{id}/clientInvoices/{id}    payments core (integer cents)
//   projects/{id}/drawPeriods/{id}       legacy draws with NO client invoice
//   ap_invoices/{id}                     AP, attributed by stamped projectId, else exact jobName
//
// Honesty rules (same house style as enhancedSummary.ts / cashPosition.ts):
//   - Unknown is null, never zero. A project with no contract amount has
//     contractTotal: null; a project with no billing records has
//     billed/collected/balanceDue: null (absence of records cannot prove
//     "$0 billed" — it may just mean nothing was entered yet).
//   - A client invoice is the canonical billing record for its draw
//     (deterministic id inv-{drawPeriodId}); a draw that has an invoice is
//     NEVER also counted as a legacy draw, whatever the invoice status —
//     counting both would double-bill, and counting a void invoice's draw
//     would resurrect voided billing.
//   - Draft invoices and open draws are not billed yet; void invoices and
//     rejected AP invoices are not owed. None of them enter the sums.
//   - AP invoices carry a job NAME and, since wave 3B, a stamped
//     projectId when assignment was explicit or unambiguous
//     (ap/projectAttribution.ts). The stamp wins over the name; a
//     dangling stamp lands in `unassignedAp`, never a stale-name
//     fallback. Unstamped AP attributes exact-name to exactly one
//     project; unmatched or ambiguous-name AP is unassigned, never
//     guessed onto a job.
//   - Records with missing/non-numeric amounts are excluded and counted in
//     excludedRecords, not silently treated as $0 — and they poison their
//     project's figure to null: a partial sum is never presented as a
//     complete known number (Claude check, Dec 17). An AP amount of 0 is
//     the OCR-failed placeholder (see /api/ap/ocr-backfill), so it is
//     unknown, not "nothing owed". Billing totals cover one consistent
//     project set (billed+collected both known) so the footer adds up.
//   - Invoice amountDueCents is the full draw total (ensureClientInvoice-
//     ForDraw converts totalDraw once), the same basis as legacy
//     totalDraw and contractTotal — no retainage netting anywhere.
//   - Overdue is derived at read time (balance > 0 and today > due date),
//     reusing deriveEffectiveStatus from the payments core for invoices.

import {
  projectsMatchingName,
  resolveApProjectId,
} from '../ap/projectAttribution';
import {
  centsToDollars,
  deriveEffectiveStatus,
  dollarsToCents,
  invoiceIdForDraw,
  type StoredClientInvoiceStatus,
} from '../payments/clientInvoice';

export interface CashWipProjectRow {
  projectId: string;
  projectName: string | null;
  projectStatus: string | null;
  /** Recorded contract amount; null = unknown, never zero-filled. */
  contractTotal: number | null;
  /** Client invoices + legacy submitted/paid draws. Null = no billing records. */
  billed: number | null;
  /** Payments recorded against the above. Null = no records, or a paid
   *  legacy draw whose paidAmount was never recorded. */
  collected: number | null;
  /** billed - collected. Null whenever either side is unknown. */
  balanceDue: number | null;
  /** contractTotal - billed (remaining to bill). Null if either unknown. */
  unbilledContract: number | null;
  /** billed / contractTotal * 100, 1dp. Null unless contractTotal > 0. */
  percentBilled: number | null;
  /** AP still owed on this job. Null = no AP records attributed, or a
   *  partial AP invoice whose paidAmount is unknown. */
  apUnpaid: number | null;
  apUnpaidCount: number;
  apOverdueCount: number;
  /** Client invoices / legacy draws past due with a balance. */
  overdueCount: number;
  invoiceCount: number;
  legacyDrawCount: number;
  /** Billed-status draw suppressed by a draft/void/unknown invoice —
   *  billing for this job is ambiguous, so billed figures are null. */
  drawInvoiceConflicts: number;
  excludedRecords: number;
}

export interface CashWipTotals {
  contractTotal: number | null;
  projectsMissingContract: number;
  billed: number | null;
  collected: number | null;
  balanceDue: number | null;
  /** Projects whose billed/collected could not be fully known. */
  projectsMissingBilling: number;
  /** Attributed AP only; unassigned AP is reported separately below. */
  apUnpaid: number | null;
  /** Projects whose apUnpaid is null (no AP records, or unknown amount). */
  projectsMissingAp: number;
  apUnpaidCount: number;
  apOverdueCount: number;
  overdueCount: number;
  projectCount: number;
}

export interface CashWipSummary {
  asOf: string; // YYYY-MM-DD (America/Denver, from caller)
  projects: CashWipProjectRow[];
  totals: CashWipTotals;
  /** AP that matched no project (or an ambiguous duplicate name). */
  unassignedAp: {
    apUnpaid: number | null;
    apUnpaidCount: number;
    apOverdueCount: number;
    /** Of the unassigned, how many matched a duplicate project name. */
    ambiguousCount: number;
  };
  excludedRecords: number;
}

const finite = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const isPastDue = (dueDate: unknown, today: string): boolean =>
  typeof dueDate === 'string' && YMD_RE.test(dueDate) && today > dueDate;

/** Same contract rule as enhancedSummary: a present-but-corrupt
 *  contractAmount does not fall through to the legacy contractValue. */
function contractTotalOf(proj: any): number | null {
  const present = proj?.contractAmount !== undefined && proj?.contractAmount !== null;
  const v = present ? finite(proj.contractAmount) : finite(proj?.contractValue);
  return v !== null && v >= 0 ? v : null; // negative contract = corrupt
}

const BILLED_INVOICE_STATUSES = new Set(['submitted', 'sent', 'partially_paid', 'paid']);
const BILLED_DRAW_STATUSES = new Set(['submitted', 'paid', 'reconciled']);
const AP_REVIEW_STATUSES = new Set(['auto_approved', 'approved', 'pending_review']);
/** AP review statuses that mean "not owed" — skipped, not unknown. */
const AP_TERMINAL_STATUSES = new Set(['rejected', 'void', 'voided', 'duplicate', 'cancelled', 'canceled']);

interface Acc {
  row: CashWipProjectRow;
  billedCents: number;
  collectedCents: number;
  billingRecords: number;
  collectedUnknown: boolean;
  /** A billing record was excluded/conflicting: billed figures are null,
   *  never a partial sum presented as complete (Claude check). */
  billingUnknown: boolean;
  apRecords: number;
  apUnpaidCents: number;
  apUnknown: boolean;
}

export function computeCashWip(
  projects: any[],
  clientInvoices: any[],
  drawPeriods: any[],
  apInvoices: any[],
  today: string,
): CashWipSummary {
  const accByProject = new Map<string, Acc>();
  let excludedRecords = 0;

  for (const proj of projects || []) {
    const projectId = String(proj?.id || '');
    if (!projectId || accByProject.has(projectId)) { excludedRecords++; continue; }
    const name =
      typeof proj?.name === 'string' && proj.name.trim() ? proj.name
      : typeof proj?.projectName === 'string' && proj.projectName.trim() ? proj.projectName
      : null;
    accByProject.set(projectId, {
      row: {
        projectId,
        projectName: name,
        projectStatus: typeof proj?.status === 'string' ? proj.status : null,
        contractTotal: contractTotalOf(proj),
        billed: null, collected: null, balanceDue: null,
        unbilledContract: null, percentBilled: null,
        apUnpaid: null, apUnpaidCount: 0, apOverdueCount: 0,
        overdueCount: 0, invoiceCount: 0, legacyDrawCount: 0,
        drawInvoiceConflicts: 0, excludedRecords: 0,
      },
      billedCents: 0, collectedCents: 0, billingRecords: 0,
      collectedUnknown: false, billingUnknown: false,
      apRecords: 0, apUnpaidCents: 0, apUnknown: false,
    });
  }

  // Every invoice doc (any status) claims its draw, so the draw is not
  // counted again below. Keyed by project + deterministic invoice id, and
  // also by the invoice's recorded drawPeriodId when present. The claiming
  // invoice's status is kept: a billed-status draw suppressed by a
  // draft/void invoice is a conflict (billing ambiguous), not silence.
  const claimedDraws = new Map<string, string>();
  for (const inv of clientInvoices || []) {
    const projectId = String(inv?.projectId || '');
    const status = String(inv?.status || '').toLowerCase();
    if (inv?.id) claimedDraws.set(`${projectId}/${inv.id}`, status);
    if (inv?.drawPeriodId) {
      claimedDraws.set(`${projectId}/${invoiceIdForDraw(String(inv.drawPeriodId))}`, status);
    }
  }

  for (const inv of clientInvoices || []) {
    const acc = accByProject.get(String(inv?.projectId || ''));
    if (!acc) { excludedRecords++; continue; }
    const status = String(inv?.status || '').toLowerCase();
    if (status === 'draft' || status === 'void') continue; // not billed / not owed
    const dueCents = finite(inv?.amountDueCents);
    const paidCents = finite(inv?.amountPaidCents);
    if (
      !BILLED_INVOICE_STATUSES.has(status) ||
      dueCents === null || paidCents === null || dueCents < 0 || paidCents < 0
    ) {
      // Excluded billing record: the project's billed figures become
      // unknown, not a partial sum shown as complete.
      acc.billingUnknown = true;
      acc.row.excludedRecords++; excludedRecords++; continue;
    }
    acc.billingRecords++;
    acc.row.invoiceCount++;
    acc.billedCents += Math.round(dueCents);
    acc.collectedCents += Math.round(paidCents);
    const effective = deriveEffectiveStatus(
      {
        status: status as StoredClientInvoiceStatus,
        balanceCents: Math.round(dueCents) - Math.round(paidCents),
        dueDate: typeof inv?.dueDate === 'string' ? inv.dueDate : null,
      },
      today,
    );
    if (effective === 'overdue') acc.row.overdueCount++;
  }

  for (const draw of drawPeriods || []) {
    const projectId = String(draw?.projectId || '');
    const acc = accByProject.get(projectId);
    if (!acc) { excludedRecords++; continue; }
    const status = String(draw?.status || '').toLowerCase();
    const claimStatus = claimedDraws.get(
      `${projectId}/${invoiceIdForDraw(String(draw?.id || ''))}`,
    );
    if (claimStatus !== undefined) {
      // The client invoice is this draw's billing record — unless the draw
      // was billed (submitted/paid/reconciled) and its invoice is draft,
      // void, or unknown-status: then real billing would silently vanish.
      // Suppressing the draw is right; silence is not (Claude check).
      if (BILLED_DRAW_STATUSES.has(status) && !BILLED_INVOICE_STATUSES.has(claimStatus)) {
        acc.billingUnknown = true;
        acc.row.drawInvoiceConflicts++;
        acc.row.excludedRecords++; excludedRecords++;
      }
      continue;
    }
    if (status === 'open') continue; // not billed yet
    const totalDraw = finite(draw?.totalDraw);
    if (!BILLED_DRAW_STATUSES.has(status) || totalDraw === null || totalDraw < 0) {
      acc.billingUnknown = true;
      acc.row.excludedRecords++; excludedRecords++; continue;
    }
    acc.billingRecords++;
    acc.row.legacyDrawCount++;
    const billedCents = dollarsToCents(totalDraw);
    acc.billedCents += billedCents;
    let collectedCents: number | null = 0; // submitted = nothing collected yet
    if (status === 'paid' || status === 'reconciled') {
      const paidAmount = finite(draw?.paidAmount);
      collectedCents =
        paidAmount !== null && paidAmount >= 0 ? dollarsToCents(paidAmount) : null;
    }
    if (collectedCents === null) {
      // Paid, but nobody recorded how much — collected/balance are unknown
      // for this project, not $0 and not assumed paid-in-full.
      acc.collectedUnknown = true;
    } else {
      acc.collectedCents += collectedCents;
      const balanceCents = billedCents - collectedCents;
      // processDate is the draw's payment-due date (drawRoutes: "when
      // payment is due"; it becomes the client invoice's dueDate).
      if (
        balanceCents > 0 &&
        status !== 'reconciled' &&
        isPastDue(draw?.processDate, today)
      ) {
        acc.row.overdueCount++;
      }
    }
  }

  const projectRefs = [...accByProject.values()].map((a) => ({
    id: a.row.projectId, name: a.row.projectName || '',
  }));
  const unassigned = {
    apUnpaidCents: 0, apUnpaidCount: 0, apOverdueCount: 0,
    apUnknown: false, apRecords: 0, ambiguousCount: 0,
  };
  for (const ap of apInvoices || []) {
    const reviewStatus = String(ap?.status || '').toLowerCase();
    if (AP_TERMINAL_STATUSES.has(reviewStatus)) continue; // not owed
    // Attribute FIRST (stamped projectId, else exact trimmed job name to
    // a unique project), so a malformed/placeholder invoice marks its
    // job's AP unknown instead of vanishing and leaving a clean-looking
    // partial sum (Claude check). Name join is trimmed + case-insensitive
    // + unique-only, same as the ledger (was case-sensitive here before
    // wave 3B; stamped invoices never depended on it).
    const resolvedId = resolveApProjectId(ap || {}, projectRefs);
    const stamped = typeof ap?.projectId === 'string' && ap.projectId.trim();
    const matches = stamped ? [] : projectsMatchingName(ap?.jobName, projectRefs);
    const acc = resolvedId ? accByProject.get(resolvedId) : undefined;
    const amount = finite(ap?.amount);
    // Missing paymentStatus = unpaid: same default as /api/ap/summary and
    // the AP page. pending_review counts as owed, same as AP summary.
    const paymentStatus = String(ap?.paymentStatus || 'unpaid').toLowerCase();
    if (
      !AP_REVIEW_STATUSES.has(reviewStatus) ||
      amount === null || amount <= 0 || // 0 = OCR placeholder, unknown
      !['paid', 'unpaid', 'partial'].includes(paymentStatus)
    ) {
      excludedRecords++;
      if (acc) { acc.apRecords++; acc.apUnknown = true; }
      else {
        unassigned.apRecords++; unassigned.apUnknown = true;
        if (matches.length > 1) unassigned.ambiguousCount++;
      }
      continue;
    }
    if (acc) acc.apRecords++;
    else {
      unassigned.apRecords++;
      if (matches.length > 1) unassigned.ambiguousCount++;
    }
    if (paymentStatus === 'paid') continue;

    let unpaidCents: number | null = dollarsToCents(amount);
    if (paymentStatus === 'partial') {
      const paidAmount = finite(ap?.paidAmount);
      unpaidCents =
        paidAmount !== null && paidAmount >= 0
          ? Math.max(0, dollarsToCents(amount) - dollarsToCents(paidAmount))
          : null;
    }
    // Partial paid in full (paidAmount >= amount) owes nothing: it is a
    // known $0 record, not an unpaid invoice.
    if (unpaidCents === 0) continue;
    const overdue = isPastDue(ap?.dueDate, today);
    if (acc) {
      acc.row.apUnpaidCount++;
      if (overdue) acc.row.apOverdueCount++;
      if (unpaidCents === null) acc.apUnknown = true;
      else acc.apUnpaidCents += unpaidCents;
    } else {
      unassigned.apUnpaidCount++;
      if (overdue) unassigned.apOverdueCount++;
      if (unpaidCents === null) unassigned.apUnknown = true;
      else unassigned.apUnpaidCents += unpaidCents;
    }
  }

  const rows: CashWipProjectRow[] = [];
  for (const acc of accByProject.values()) {
    const r = acc.row;
    if (acc.billingRecords > 0 && !acc.billingUnknown) {
      r.billed = centsToDollars(acc.billedCents);
      if (!acc.collectedUnknown) {
        r.collected = centsToDollars(acc.collectedCents);
        r.balanceDue = centsToDollars(acc.billedCents - acc.collectedCents);
      }
      if (r.contractTotal !== null) {
        r.unbilledContract = centsToDollars(
          dollarsToCents(r.contractTotal) - acc.billedCents,
        );
        r.percentBilled = r.contractTotal > 0
          ? Math.round((acc.billedCents / dollarsToCents(r.contractTotal)) * 1000) / 10
          : null;
      }
    }
    // No billing records: billed/unbilled stay null — "nothing entered"
    // must not read as "$0 billed, whole contract remaining".
    if (acc.apRecords > 0 && !acc.apUnknown) {
      r.apUnpaid = centsToDollars(acc.apUnpaidCents);
    }
    rows.push(r);
  }
  rows.sort((a, b) => {
    const av = a.balanceDue, bv = b.balanceDue;
    if (av !== null && bv !== null && av !== bv) return bv - av;
    if (av !== null && bv === null) return -1;
    if (av === null && bv !== null) return 1;
    return String(a.projectName || a.projectId).localeCompare(
      String(b.projectName || b.projectId),
    );
  });

  const sumKnown = (vals: (number | null)[]): number | null => {
    const known = vals.filter((v): v is number => v !== null);
    return known.length > 0
      ? centsToDollars(known.reduce((s, v) => s + dollarsToCents(v), 0))
      : null;
  };

  // Billing totals cover ONE consistent project set — rows where billed
  // AND collected are both fully known — so billed = collected +
  // balanceDue in the footer (Claude check: per-field sums mixed scopes).
  // projectsMissingBilling counts every row left out of that set.
  const billingComplete = rows.filter(
    (r) => r.billed !== null && r.collected !== null && r.balanceDue !== null,
  );

  return {
    asOf: today,
    projects: rows,
    totals: {
      contractTotal: sumKnown(rows.map((r) => r.contractTotal)),
      projectsMissingContract: rows.filter((r) => r.contractTotal === null).length,
      billed: sumKnown(billingComplete.map((r) => r.billed)),
      collected: sumKnown(billingComplete.map((r) => r.collected)),
      balanceDue: sumKnown(billingComplete.map((r) => r.balanceDue)),
      projectsMissingBilling: rows.length - billingComplete.length,
      apUnpaid: sumKnown(rows.map((r) => r.apUnpaid)),
      projectsMissingAp: rows.filter((r) => r.apUnpaid === null).length,
      apUnpaidCount: rows.reduce((s, r) => s + r.apUnpaidCount, 0),
      apOverdueCount: rows.reduce((s, r) => s + r.apOverdueCount, 0),
      overdueCount: rows.reduce((s, r) => s + r.overdueCount, 0),
      projectCount: rows.length,
    },
    unassignedAp: {
      apUnpaid:
        unassigned.apRecords > 0 && !unassigned.apUnknown
          ? centsToDollars(unassigned.apUnpaidCents)
          : null,
      apUnpaidCount: unassigned.apUnpaidCount,
      apOverdueCount: unassigned.apOverdueCount,
      ambiguousCount: unassigned.ambiguousCount,
    },
    excludedRecords,
  };
}
