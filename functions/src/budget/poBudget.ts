// POs tied to budget — commitment accounting (Dec 17, 2026).
//
// Before this slice a bid-award PO (projects/{id}/purchaseOrders) was a
// standalone document: no link to the Internal Budget Baseline slot for
// its trade, no committed/actual/remaining math, and AP invoices could
// not be matched to a PO, so paying a sub never decremented anything.
//
// Model (integer cents everywhere in this module; legacy PO/AP dollar
// floats are converted once, at read time, with round-half-up via
// Math.round — new stamps are always integer cents):
//
//   budget line   = one tradeBudgets slot. Its budget is awardedCents
//                   once awarded, else baselineCents (the internal
//                   placeholder). budgetSource says which. A trade
//                   with NO slot has budget UNKNOWN (null) — never $0,
//                   never blocked, always flagged no_budget_line.
//   committed     = POs in COMMITTED_PO_STATUSES (signed/approved/…),
//                   the same set enhancedSummary.ts + cashPosition.ts
//                   pin. Draft does not commit; 'sent' (issued, awaiting
//                   vendor signature) is PENDING commitment — counted
//                   in exposure so two POs cannot both pass an
//                   over-budget check against the same remaining money.
//   actual        = invoiced: AP invoices matched to the line's POs,
//                   plus unmatched AP invoices on the project whose
//                   trade resolves to this line. Rejected invoices
//                   never count. Paid is the paid subset of actual.
//   exposure      = Σ over committed+pending POs of
//                   max(poAmount, invoicedAgainstIt)  (an over-invoiced
//                   PO exposes the invoiced amount, not the PO amount;
//                   a matched invoice is never double-counted)
//                   + unmatched actual for the line.
//   remaining     = budget − exposure (null when budget unknown).
//   over budget   = remaining < 0. Issuing (draft → sent) an
//                   over-budget PO is BLOCKED (422) unless a GC/admin
//                   supplies an override reason, which is stamped on
//                   the PO — never silent (same pattern as the
//                   lien-waiver override in ap/apRoutes.ts). A PM can
//                   send within-budget POs but cannot override.
//
// AP matching: PATCH /api/ap/invoices/:id { poId } stamps
// matchedPoId/matchedProjectId on the invoice and recomputes the PO's
// invoicedCents / paidCents / remainingCommitmentCents from ALL
// invoices matched to it (idempotent recompute, not increment —
// unmatch, reject, and un-pay all reverse cleanly). Over-invoicing a
// PO is allowed but flagged (overInvoicedCents + response warning):
// change orders are real, and the budget block is the money gate.
//
// Vendor pricing never reaches the client, and the internal budget
// never reaches the vendor: the commitments route is staff-only
// (admin/gc, assigned PM — same as trade-budgets read), the project
// PO list applies filterPurchaseOrdersForRole AND strips the budget
// fields from a sub's projection, and firestore.rules allows NO
// direct sub/client read of the subcollection at all (staff only;
// the vendor's own commitment fields reach them through the API).
//
// The commitment fields stamped on the PO are advisory (any invoice
// mutation path that skips recomputePoCommitment can stale them);
// GET budget-commitments recomputes live and is authoritative.

import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { requireRole } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';
import { isValidCents } from './tradeBudgetRoutes';

/** MUST stay identical to COMMITTED_PO_STATUSES in
 *  financial/enhancedSummary.ts + client cashPosition.ts. */
export const COMMITTED_PO_STATUSES = new Set([
  'approved', 'issued', 'signed', 'active', 'received', 'paid',
]);
/** Issued to the vendor, not yet signed — pending commitment. */
export const PENDING_PO_STATUSES = new Set(['sent']);
export const VOID_PO_STATUSES = new Set(['void', 'voided', 'cancelled', 'canceled']);

/** Legacy dollar float → integer cents. Null for anything unusable
 *  (non-finite, negative, non-number) — corrupt money is unknown. */
export function dollarsToCents(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const cents = Math.round(value * 100);
  return Number.isSafeInteger(cents) ? cents : null;
}

/** PO amount in cents: the stamped integer wins, legacy dollars convert. */
export function poAmountCents(po: Record<string, any>): number | null {
  if (isValidCents(po?.amountCents)) return po.amountCents;
  return dollarsToCents(po?.amount) ?? dollarsToCents(po?.totalAmount);
}

export function invoiceAmountCents(inv: Record<string, any>): number | null {
  if (isValidCents(inv?.amountCents)) return inv.amountCents;
  return dollarsToCents(inv?.amount);
}

/** Paid portion of an AP invoice in cents. paid → paidAmount ?? amount;
 *  partial → paidAmount ?? 0 (unknown partial is not the full amount). */
export function invoicePaidCents(inv: Record<string, any>): number {
  const status = String(inv?.paymentStatus || 'unpaid').toLowerCase();
  if (status === 'paid') {
    return dollarsToCents(inv?.paidAmount) ?? invoiceAmountCents(inv) ?? 0;
  }
  if (status === 'partial') return dollarsToCents(inv?.paidAmount) ?? 0;
  return 0;
}

const norm = (v: unknown): string => String(v ?? '').trim().toLowerCase();

export type SlotResolution =
  | { slot: Record<string, any>; reason: 'matched' }
  | { slot: null; reason: 'no_budget_line' | 'ambiguous_budget_line' };

/**
 * Resolve the budget slot for a trade (+ optional cost code). Exact
 * trade+costCode wins; a cost-code-less PO matches only when exactly
 * one slot carries the trade. Ambiguity is reported, never guessed —
 * same rule as AP project attribution.
 */
export function resolveBudgetSlot(
  slots: Array<Record<string, any>>,
  trade: unknown,
  costCode?: unknown,
): SlotResolution {
  const t = norm(trade);
  if (!t) return { slot: null, reason: 'no_budget_line' };
  const byTrade = (slots || []).filter((s) => norm(s?.trade) === t);
  if (byTrade.length === 0) return { slot: null, reason: 'no_budget_line' };
  const cc = norm(costCode);
  if (cc) {
    const exact = byTrade.filter((s) => norm(s?.costCode) === cc);
    if (exact.length === 1) return { slot: exact[0], reason: 'matched' };
    if (exact.length > 1) return { slot: null, reason: 'ambiguous_budget_line' };
    // Cost code names no slot on this trade — do not fall back to a
    // different cost code's money.
    return { slot: null, reason: 'no_budget_line' };
  }
  if (byTrade.length === 1) return { slot: byTrade[0], reason: 'matched' };
  return { slot: null, reason: 'ambiguous_budget_line' };
}

export interface PoCommitment {
  invoicedCents: number;
  paidCents: number;
  matchedInvoiceIds: string[];
  remainingCommitmentCents: number | null;
  overInvoicedCents: number;
}

/** Commitment state of one PO from the invoices matched to it.
 *  Rejected invoices do not decrement. Pure — unit-tested directly. */
export function summarizePoInvoices(
  po: Record<string, any>,
  invoices: Array<Record<string, any>>,
): PoCommitment {
  let invoicedCents = 0;
  let paidCents = 0;
  const matchedInvoiceIds: string[] = [];
  for (const inv of invoices || []) {
    if (norm(inv?.status) === 'rejected') continue;
    const amt = invoiceAmountCents(inv);
    if (amt === null) continue;
    invoicedCents += amt;
    paidCents += invoicePaidCents(inv);
    if (inv?.id) matchedInvoiceIds.push(String(inv.id));
  }
  const amount = poAmountCents(po);
  return {
    invoicedCents,
    paidCents,
    matchedInvoiceIds,
    remainingCommitmentCents: amount === null ? null : amount - invoicedCents,
    overInvoicedCents: amount === null ? 0 : Math.max(0, invoicedCents - amount),
  };
}

export interface BudgetLine {
  slotId: string;
  trade: string;
  costCode: string | null;
  status: string;
  budgetCents: number;
  budgetSource: 'awarded' | 'baseline';
  committedCents: number;
  pendingCents: number;
  actualCents: number;
  paidCents: number;
  unmatchedActualCents: number;
  exposureCents: number;
  remainingCents: number;
  overBudget: boolean;
  pos: Array<Record<string, any>>;
}

function poSummary(
  po: Record<string, any>,
  matched: Array<Record<string, any>>,
): Record<string, any> {
  const amountCents = poAmountCents(po);
  const c = summarizePoInvoices(po, matched);
  return {
    id: po.id,
    poNumber: po.poNumber || null,
    vendorName: po.vendorName || null,
    trade: po.trade || null,
    costCode: po.costCode || null,
    status: norm(po.status) || 'draft',
    amountCents,
    invoicedCents: c.invoicedCents,
    paidCents: c.paidCents,
    remainingCommitmentCents: c.remainingCommitmentCents,
    overInvoicedCents: c.overInvoicedCents,
    budgetOverride: po.budgetOverride || null,
  };
}

/**
 * Committed vs actual vs remaining per budget line. `pos` are the
 * project's subcollection POs (with id), `apInvoices` the project's
 * AP invoices (with id). POs that resolve to no slot are returned in
 * unassignedPos with their commitment state — visible, never dropped
 * and never folded into a guessed line.
 */
export function computeBudgetLines(
  slots: Array<Record<string, any>>,
  pos: Array<Record<string, any>>,
  apInvoices: Array<Record<string, any>>,
): { lines: BudgetLine[]; unassignedPos: Array<Record<string, any>>; unmatchedUnassignedCents: number } {
  const matchedByPo = new Map<string, Array<Record<string, any>>>();
  const unmatched: Array<Record<string, any>> = [];
  for (const inv of apInvoices || []) {
    if (norm(inv?.status) === 'rejected') continue;
    const poId = typeof inv?.matchedPoId === 'string' && inv.matchedPoId ? inv.matchedPoId : null;
    if (poId) {
      const list = matchedByPo.get(poId) || [];
      list.push(inv);
      matchedByPo.set(poId, list);
    } else {
      unmatched.push(inv);
    }
  }

  const lines: BudgetLine[] = (slots || []).map((slot) => {
    const awarded = slot.status === 'awarded' && isValidCents(slot.awardedCents);
    return {
      slotId: String(slot.id),
      trade: String(slot.trade || ''),
      costCode: slot.costCode || null,
      status: String(slot.status || 'placeholder'),
      budgetCents: awarded ? slot.awardedCents : (isValidCents(slot.baselineCents) ? slot.baselineCents : 0),
      budgetSource: awarded ? 'awarded' : 'baseline',
      committedCents: 0,
      pendingCents: 0,
      actualCents: 0,
      paidCents: 0,
      unmatchedActualCents: 0,
      exposureCents: 0,
      remainingCents: 0,
      overBudget: false,
      pos: [],
    };
  });
  const lineBySlotId = new Map(lines.map((l) => [l.slotId, l]));
  const unassignedPos: Array<Record<string, any>> = [];

  for (const po of pos || []) {
    const status = norm(po.status);
    if (VOID_PO_STATUSES.has(status)) {
      // Invoices matched to a voided PO are real money — they fall
      // back to the unmatched pool instead of vanishing from actual.
      unmatched.push(...(matchedByPo.get(String(po.id)) || []));
      continue;
    }
    const summary = poSummary(po, matchedByPo.get(String(po.id)) || []);
    // Stamped slot wins when it still exists; else resolve by trade.
    let line: BudgetLine | undefined =
      po.budgetSlotId ? lineBySlotId.get(String(po.budgetSlotId)) : undefined;
    if (!line) {
      const r = resolveBudgetSlot(slots, po.trade, po.costCode);
      if (r.slot) line = lineBySlotId.get(String(r.slot.id));
    }
    if (!line) {
      unassignedPos.push(summary);
      if (status === 'draft') {
        unmatched.push(...(matchedByPo.get(String(po.id)) || []));
      }
      continue;
    }
    line.pos.push(summary);
    const amount = summary.amountCents ?? 0;
    if (COMMITTED_PO_STATUSES.has(status)) line.committedCents += amount;
    else if (status === 'draft') {
      // Draft commits nothing, but invoices matched to it are actual
      // money — count them unmatched rather than dropping them.
      // (Matching to a draft PO is also rejected at the AP endpoint;
      // this covers legacy/voided-after-match.)
      unmatched.push(...(matchedByPo.get(String(po.id)) || []));
      continue;
    } else {
      // 'sent' and ANY unknown status (acknowledged, accepted, …)
      // count as pending commitment — an unrecognized lifecycle
      // state must never fail open to $0 committed.
      line.pendingCents += amount;
    }
    line.actualCents += summary.invoicedCents;
    line.paidCents += summary.paidCents;
    line.exposureCents += Math.max(amount, summary.invoicedCents);
  }

  // Invoices matched to a PO that is not in the list at all (deleted
  // PO, stale stamp) are still actual money — never dropped.
  const knownPoIds = new Set((pos || []).map((po) => String(po.id)));
  for (const [poId, invs] of matchedByPo) {
    if (!knownPoIds.has(poId)) unmatched.push(...invs);
  }

  let unmatchedUnassignedCents = 0;
  for (const inv of unmatched) {
    const amt = invoiceAmountCents(inv);
    if (amt === null) continue;
    const r = resolveBudgetSlot(slots, inv.trade, inv.costCode);
    const line = r.slot ? lineBySlotId.get(String(r.slot.id)) : undefined;
    if (!line) {
      unmatchedUnassignedCents += amt;
      continue;
    }
    line.unmatchedActualCents += amt;
    line.actualCents += amt;
    line.paidCents += invoicePaidCents(inv);
    line.exposureCents += amt;
  }

  for (const line of lines) {
    line.remainingCents = line.budgetCents - line.exposureCents;
    line.overBudget = line.remainingCents < 0;
  }
  return { lines, unassignedPos, unmatchedUnassignedCents };
}

export interface PoBudgetCheck {
  status: 'within' | 'over' | 'no_budget_line' | 'ambiguous_budget_line' | 'unpriced';
  slotId: string | null;
  budgetCents: number | null;
  budgetSource: 'awarded' | 'baseline' | null;
  // The placeholder the awarded number replaced — an award above
  // baseline stays visible even though the gate uses awardedCents.
  baselineCents: number | null;
  overBaselineByCents: number;
  // Unmatched invoices already eating this line (why remaining is low).
  unmatchedActualCents: number;
  exposureAfterCents: number | null;
  remainingAfterCents: number | null;
  overByCents: number;
}

/**
 * Would issuing this PO (counted as pending commitment) put its
 * budget line over? Used at PO generation (warning snapshot) and at
 * send (the block). Pure — the caller supplies slots/POs/invoices.
 */
export function evaluatePoBudget(
  slots: Array<Record<string, any>>,
  pos: Array<Record<string, any>>,
  apInvoices: Array<Record<string, any>>,
  po: Record<string, any>,
): PoBudgetCheck {
  // An unpriced PO (missing/corrupt/zero amount) commits unknown
  // money — never $0, never "within". Issue is blocked until priced.
  const amountCents = poAmountCents(po);
  if (amountCents === null || amountCents === 0) {
    return {
      status: 'unpriced', slotId: null, budgetCents: null,
      budgetSource: null, baselineCents: null, overBaselineByCents: 0,
      unmatchedActualCents: 0, exposureAfterCents: null,
      remainingAfterCents: null, overByCents: 0,
    };
  }
  const stamped = po.budgetSlotId
    ? (slots || []).find((s) => String(s.id) === String(po.budgetSlotId))
    : undefined;
  const resolved = stamped
    ? { slot: stamped, reason: 'matched' as const }
    : resolveBudgetSlot(slots, po.trade, po.costCode);
  if (!resolved.slot) {
    return {
      status: resolved.reason === 'ambiguous_budget_line'
        ? 'ambiguous_budget_line' : 'no_budget_line',
      slotId: null,
      budgetCents: null,
      budgetSource: null,
      baselineCents: null,
      overBaselineByCents: 0,
      unmatchedActualCents: 0,
      exposureAfterCents: null,
      remainingAfterCents: null,
      overByCents: 0,
    };
  }
  // Count the candidate PO as pending even if it is still a draft (or
  // not yet persisted, at generation time).
  const candidate = { ...po, status: 'sent', budgetSlotId: String(resolved.slot.id) };
  const others = (pos || []).filter((p) => String(p.id) !== String(po.id ?? ''));
  const { lines } = computeBudgetLines(slots, [...others, candidate], apInvoices);
  const line = lines.find((l) => l.slotId === String(resolved.slot!.id))!;
  const baselineCents = isValidCents(resolved.slot!.baselineCents)
    ? resolved.slot!.baselineCents : null;
  return {
    status: line.overBudget ? 'over' : 'within',
    slotId: line.slotId,
    budgetCents: line.budgetCents,
    budgetSource: line.budgetSource,
    baselineCents,
    overBaselineByCents: baselineCents === null
      ? 0 : Math.max(0, line.exposureCents - baselineCents),
    unmatchedActualCents: line.unmatchedActualCents,
    exposureAfterCents: line.exposureCents,
    remainingAfterCents: line.remainingCents,
    overByCents: Math.max(0, -line.remainingCents),
  };
}

/** Load the three inputs for a project's budget math. */
export async function loadProjectBudgetInputs(
  db: admin.firestore.Firestore,
  projectId: string,
  tx?: any,
): Promise<{
  slots: Array<Record<string, any>>;
  pos: Array<Record<string, any>>;
  apInvoices: Array<Record<string, any>>;
}> {
  const projectRef = db.collection('projects').doc(projectId);
  const get = (ref: any) => (tx ? tx.get(ref) : ref.get());
  const [slotSnap, poSnap, apSnap] = await Promise.all([
    get(projectRef.collection('tradeBudgets')),
    get(projectRef.collection('purchaseOrders')),
    get(db.collection('ap_invoices').where('projectId', '==', projectId)),
  ]);
  const rows = (snap: any) => snap.docs.map((d: any) => ({ id: d.id, ...(d.data() || {}) }));
  return { slots: rows(slotSnap), pos: rows(poSnap), apInvoices: rows(apSnap) };
}

/**
 * Recompute and stamp a PO's commitment fields from every AP invoice
 * matched to it. Idempotent: match, unmatch, reject, pay, and un-pay
 * all funnel through here. Returns the commitment, or null when the
 * PO no longer exists.
 */
export async function recomputePoCommitment(
  db: admin.firestore.Firestore,
  projectId: string,
  poId: string,
): Promise<PoCommitment | null> {
  const poRef = db.collection('projects').doc(projectId)
    .collection('purchaseOrders').doc(poId);
  // Transactional read-compute-write: concurrent invoice patches
  // serialize on the PO doc instead of last-writer-wins staleness.
  return db.runTransaction(async (tx: any) => {
    const [poSnap, invSnap] = await Promise.all([
      tx.get(poRef),
      tx.get(db.collection('ap_invoices').where('matchedPoId', '==', poId)),
    ]);
    if (!poSnap.exists) return null;
    const invoices = invSnap.docs
      .map((d: any) => ({ id: d.id, ...(d.data() || {}) }))
      // A stale stamp naming another project's PO id collision must
      // never decrement this PO.
      .filter((inv: any) => !inv.matchedProjectId || inv.matchedProjectId === projectId);
    const commitment = summarizePoInvoices(poSnap.data() || {}, invoices);
    tx.update(poRef, {
      invoicedCents: commitment.invoicedCents,
      paidCents: commitment.paidCents,
      matchedInvoiceIds: commitment.matchedInvoiceIds,
      remainingCommitmentCents: commitment.remainingCommitmentCents,
      overInvoicedCents: commitment.overInvoicedCents,
      commitmentUpdatedAt: FieldValue.serverTimestamp(),
    });
    return commitment;
  });
}

export function registerPoBudgetRoutes(
  app: any,
  db: admin.firestore.Firestore,
): void {
  // GET /api/projects/:projectId/budget-commitments
  // Committed vs actual vs remaining per trade-budget line. Staff
  // only — this carries vendor pricing, so client/designer/sub are
  // 403'd by requireRole before any data loads (PM: assigned only,
  // via requireProjectAccess; see-not-edit like the baseline).
  app.get(
    '/api/projects/:projectId/budget-commitments',
    requireRole('admin', 'gc', 'projectManager'),
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId } = req.params;
        const { slots, pos, apInvoices } = await loadProjectBudgetInputs(db, projectId);
        const { lines, unassignedPos, unmatchedUnassignedCents } =
          computeBudgetLines(slots, pos, apInvoices);
        const totals = lines.reduce(
          (t, l) => ({
            budgetCents: t.budgetCents + l.budgetCents,
            committedCents: t.committedCents + l.committedCents,
            pendingCents: t.pendingCents + l.pendingCents,
            actualCents: t.actualCents + l.actualCents,
            paidCents: t.paidCents + l.paidCents,
            exposureCents: t.exposureCents + l.exposureCents,
            remainingCents: t.remainingCents + l.remainingCents,
          }),
          {
            budgetCents: 0, committedCents: 0, pendingCents: 0,
            actualCents: 0, paidCents: 0, exposureCents: 0, remainingCents: 0,
          },
        );
        res.json({ projectId, lines, unassignedPos, unmatchedUnassignedCents, totals });
      } catch (e) {
        console.error('[budget-commitments] failed:', e);
        res.status(500).json({ error: 'Failed to compute budget commitments' });
      }
    },
  );
}
