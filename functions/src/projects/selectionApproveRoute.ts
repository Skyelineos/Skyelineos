// POST /api/projects/:projectId/selections/:selectionId/approve
//
// P0 round 4 (Blocker C) + round 5 (ChatGPT round-4 HOLD: the ACTIVE portal
// path, SelectionsBoard.tsx, bypassed this route and wrote the selection +
// overage CO directly from the browser). This route is now the ONLY way a
// homeowner approval happens; firestore.rules denies direct client CO
// creation and restricts direct client selection updates to preference /
// needs-more-time fields.
//
// Two selection shapes are supported, both priced SERVER-side from the
// stored selection doc (the request body never carries money):
//   - options shape: body { optionId } — overage = option.totalCost − allowance
//   - items shape (SelectionsBoard / ClientDecisions): no optionId —
//     overage = Σ proposed items' totalCost (fallback: non-removed items)
//     − allowanceAmount. Proposed items flip to 'approved'.
// Round 7: a legacy options selection REQUIRES optionId. Without it the
// route used to fall through to the items total (usually 0) and approve
// with no overage CO. Server-minted COs also start with
// contractAmountApplied:false; the CO decision route flips it true in the
// same transaction that bumps contractAmount.
//
// Guarantees:
//  1. WHO: owning client or GC/admin (requireRole + requireProjectAccess).
//     PM / sub / designer / other-project client → 403.
//  2. IDENTITY: approvedBy / initiatedBy from the verified auth uid; body
//     identity fields ignored.
//  3. LOCK/STATE: a locked selection cannot be approved (403, checked
//     server-side — Admin SDK bypasses rules). A client may only approve a
//     selection awaiting them, FAIL-CLOSED (round 6): items shape requires
//     clientApprovalStatus exactly 'Checking w/ Client'; legacy options
//     shape (field absent) requires status exactly 'pending_approval'.
//     Missing/null/unexpected state → 409, never an implicit yes.
//  4. ATOMICITY: one transaction; deterministic CO id; same-option /
//     already-approved replay is idempotent (no second CO); approving a
//     different option after approval → 409.
//  5. CO ORIGIN: the overage CO is stamped origin:'server' — the marker the
//     CO decision route requires before a homeowner may approve a CO.
//  6. FULFILLMENT: pipelineStatus ordered/delivered/installed → 409 on
//     approve AND deselect/reopen, unless GC/admin sends explicit
//     { staffOverride: true }. Approval history is internal-only
//     (selections/{id}/internal/data), never on the client-readable doc.

import * as admin from 'firebase-admin';
import { requireRole } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';
import { sanitizeSelectionForRole } from './selectionDto';
import { selectionInternalRef, mergeSelectionInternal } from './selectionInternal';

/** Who may approve: the owning client, or GC/admin on their behalf. */
export const requireSelectionApprover = requireRole('admin', 'gc', 'client');

/** Deterministic CO id for a selection overage (one per project+selection+option). */
export function selectionOverageCoId(projectId: string, selectionId: string, optionId: string): string {
  const clean = (s: string) => String(s).replace(/[^A-Za-z0-9_-]/g, '_');
  return `sel-${clean(projectId)}-${clean(selectionId)}-${clean(optionId)}`;
}

const APPROVED_STATES = new Set(['approved', 'pending_change_order']);

/** Pipeline states past approval: the item is being fulfilled. */
export const FULFILLMENT_PIPELINE_STATES = new Set(['ordered', 'delivered', 'installed']);

/**
 * Effective pipeline status for the fulfillment guard: explicit
 * pipelineStatus wins; legacy rows derive from designStatus so an
 * ordered legacy selection is not reopenable just because the new
 * field was never backfilled.
 */
export function effectivePipelineStatus(sel: any): string {
  const explicit = String(sel?.pipelineStatus || '').toLowerCase().trim();
  if (['proposed', 'approved', 'ordered', 'delivered', 'installed'].includes(explicit)) {
    return explicit;
  }
  const legacy = String(sel?.designStatus || '').toLowerCase().replace(/[\s_-]/g, '');
  if (legacy === 'ordered') return 'ordered';
  if (legacy === 'delivered') return 'delivered';
  if (legacy === 'installed') return 'installed';
  if (legacy === 'approved') return 'approved';
  return 'proposed';
}

/**
 * Dec 17 NO-GO: approve/reopen must not silently rewind a selection
 * that is already ordered/delivered/installed — re-approving would
 * reset purchase authorization and mint a fresh overage CO for an
 * item already bought; reopening would orphan the order. Staff
 * (gc/admin) may override explicitly with { staffOverride: true };
 * a client can never override.
 */
export function assertNotInFulfillment(
  sel: any,
  role: string,
  staffOverride: unknown,
  action: string,
): void {
  const pipeline = effectivePipelineStatus(sel);
  if (!FULFILLMENT_PIPELINE_STATES.has(pipeline)) return;
  if (staffOverride === true && (role === 'gc' || role === 'admin')) return;
  throw approveError(
    409,
    `Selection is already ${pipeline} — it cannot be ${action} without an explicit staff override`,
  );
}

/**
 * Approval history lives in selections/{id}/internal/data (Dec 17
 * NO-GO: snapshots carry vendor/sku/manufacturer/unitPrice + approver
 * uid; the main doc is client-readable and the DTO never exposes
 * history). Union internal + any legacy main-doc history by version,
 * internal entry wins on clash.
 */
export function mergeApprovalHistory(internalHist: unknown, mainHist: unknown): any[] {
  const byVersion = new Map<number, any>();
  for (const h of Array.isArray(mainHist) ? mainHist : []) {
    const v = Number(h?.version);
    if (Number.isFinite(v)) byVersion.set(v, h);
  }
  for (const h of Array.isArray(internalHist) ? internalHist : []) {
    const v = Number(h?.version);
    if (Number.isFinite(v)) byVersion.set(v, h);
  }
  return [...byVersion.entries()].sort((a, b) => a[0] - b[0]).map(([, h]) => h);
}

function approveError(httpStatus: number, message: string): Error & { httpStatus: number } {
  return Object.assign(new Error(message), { httpStatus });
}

/** Items-shape total, mirroring SelectionsBoard's display math. */
export function selectionItemsTotal(sel: any): number {
  const items = Array.isArray(sel?.items) ? sel.items : [];
  const proposed = items.filter((i: any) => i?.status === 'proposed');
  const counted = proposed.length > 0 ? proposed : items.filter((i: any) => i?.status !== 'removed');
  return counted.reduce((sum: number, i: any) => sum + (Number(i?.totalCost) || 0), 0);
}

/**
 * Approval audit stamp (Slice D): versioned, append-only history plus the
 * canonical pipeline status. Approval is NOT purchase authorization — this
 * explicitly resets purchaseAuthorization to 'not_authorized'; ordering
 * requires the separate staff authorization action.
 */
export function buildApprovalAudit(
  sel: any,
  approver: { approvedBy: string; approvedByName: string },
  nowIso: string,
): Record<string, any> {
  const history = Array.isArray(sel?.approvalHistory) ? [...sel.approvalHistory] : [];
  const version =
    Math.max(Number(sel?.approvalVersion) || 0, ...history.map((h: any) => Number(h?.version) || 0)) + 1;
  const num = (v: any) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const str = (v: any) => (v ? String(v) : null);
  history.push({
    version,
    approvedBy: approver.approvedBy,
    approvedByName: approver.approvedByName,
    approvedAt: nowIso,
    snapshot: {
      itemName: str(sel?.itemName),
      room: str(sel?.room),
      category: str(sel?.category),
      vendor: str(sel?.vendor),
      sku: str(sel?.sku),
      manufacturer: str(sel?.manufacturer),
      unitPrice: num(sel?.unitPrice),
      quantity: num(sel?.quantity),
      selectedAmount: num(sel?.selectedAmount),
      leadTimeDays: num(sel?.leadTimeDays),
    },
  });
  return {
    pipelineStatus: 'approved',
    designStatus: 'approved',
    approvalVersion: version,
    approvalHistory: history,
    purchaseAuthorization: 'not_authorized',
    purchaseAuthorizedBy: null,
    purchaseAuthorizedAt: null,
    approvedAtIso: nowIso,
  };
}

export function registerSelectionApproveRoute(app: any, db: admin.firestore.Firestore): void {
  app.post(
    '/api/projects/:projectId/selections/:selectionId/approve',
    requireSelectionApprover,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId, selectionId } = req.params;
        const optionId = typeof req.body?.optionId === 'string' && req.body.optionId.trim() !== ''
          ? req.body.optionId
          : null;
        const uid: string = req.user.uid;
        const role = String(req.userRole || req.userProfile?.role || '');
        const approver = {
          approvedBy: uid,
          approvedByName: String(req.userProfile?.name || req.user?.name || ''),
          approvedByEmail: String(req.user?.email || req.userProfile?.email || ''),
          approvedByRole: role,
        };

        const selRef = db.collection('projects').doc(projectId).collection('selections').doc(selectionId);

        const staffOverride = req.body?.staffOverride === true;
        const internalRef = selectionInternalRef(db, projectId, selectionId);
        const outcome = await db.runTransaction(async (tx: any) => {
          const [selSnap, internalSnap] = await Promise.all([
            tx.get(selRef), tx.get(internalRef),
          ]);
          if (!selSnap.exists) throw approveError(404, 'Selection not found');
          const sel = (selSnap.data() || {}) as any;
          const internal = (internalSnap.exists ? internalSnap.data() : {}) as any;

          // Ordered/delivered/installed: no re-approve (even as an
          // idempotent replay) without explicit staff override.
          assertNotInFulfillment(sel, role, staffOverride, 'approved again');

          const alreadyApproved = APPROVED_STATES.has(sel.status) || sel.clientApprovalStatus === 'Approved';
          if (alreadyApproved) {
            if (optionId && sel.selectedOptionId && sel.selectedOptionId !== optionId) {
              throw approveError(409, 'Selection already approved — ask the builder to reset it before choosing another option');
            }
            return {
              changeOrderId: (sel.changeOrderId ?? null) as string | null,
              overage: Number(sel.approvedOverage) || 0,
              replay: true,
            };
          }

          // Locked = finalized; Admin SDK writes bypass the rules' locked
          // check, so enforce it here (after the idempotent-replay return).
          if (sel.locked === true) throw approveError(403, 'Selection is locked');

          // A homeowner approves only what is awaiting them, fail-closed:
          // exactly 'Checking w/ Client' (items shape), or — only when the
          // field is absent/null — legacy status 'pending_approval'
          // (options shape). Missing/null/unexpected → 409. GC/admin may
          // record an offline approval from any non-approved state.
          if (role === 'client') {
            const awaiting = sel.clientApprovalStatus === 'Checking w/ Client'
              || ((sel.clientApprovalStatus === undefined || sel.clientApprovalStatus === null)
                && sel.status === 'pending_approval');
            if (!awaiting) {
              throw approveError(409, 'Selection is not awaiting client approval');
            }
          }

          // Legacy options shape must name the option being approved.
          // (Defined by the round-6 state — pending_approval with no
          // clientApprovalStatus — or structurally: options present and
          // no items to price.) Fail before any write.
          const hasOptions = Array.isArray(sel.options) && sel.options.length > 0;
          const hasItems = Array.isArray(sel.items) && sel.items.length > 0;
          const legacyOptions = ((sel.clientApprovalStatus === undefined || sel.clientApprovalStatus === null)
              && sel.status === 'pending_approval')
            || (hasOptions && !hasItems);
          if (legacyOptions && !optionId) {
            throw approveError(400, 'optionId is required to approve an options selection');
          }

          // Price it from the STORED selection, never the body.
          let total: number;
          let option: any = null;
          if (optionId) {
            option = Array.isArray(sel.options) ? sel.options.find((o: any) => o?.id === optionId) : null;
            if (!option) throw approveError(404, 'Option not found');
            total = Number(option.totalCost) || 0;
          } else {
            total = selectionItemsTotal(sel);
          }
          const allowance = Number(sel.allowanceAmount) || 0;
          const overage = total - allowance;

          let changeOrderId: string | null = null;
          let coRef: any = null;
          let coExists = false;
          let coAlreadyApproved = false;
          if (overage > 0) {
            // Deterministic id, revision-suffixed when a prior CO for this
            // selection was voided/declined (round 7: voiding an approved
            // overage CO returns the selection to GC review; re-approval
            // must mint a fresh CO, never re-point at the voided one).
            // A pending/approved CO at the same amount is reused as-is.
            const baseId = selectionOverageCoId(projectId, selectionId, optionId || 'items');
            for (let revision = 1; revision <= 100; revision++) {
              const candidateId = revision === 1 ? baseId : `${baseId}-r${revision}`;
              const candidateRef = db.collection('changeOrders').doc(candidateId);
              const candidateSnap = await tx.get(candidateRef);
              if (!candidateSnap.exists) {
                changeOrderId = candidateId;
                coRef = candidateRef;
                coExists = false;
                break;
              }
              const existing = candidateSnap.data() as any;
              const sameAmount = Number(existing.totalAmount ?? existing.amount ?? NaN) === overage;
              if (sameAmount && (existing.status === 'pending' || existing.status === 'approved')) {
                changeOrderId = candidateId;
                coRef = candidateRef;
                coExists = true;
                coAlreadyApproved = existing.status === 'approved';
                break;
              }
            }
            if (!changeOrderId) throw approveError(409, 'Too many prior change orders for this selection — ask the builder to reconcile');
          }

          if (coRef && !coExists) {
            tx.set(coRef, {
              projectId,
              title: option
                ? `${sel.category} Selection Overage`
                : `Selection Overage — ${sel.room || ''} ${sel.area || ''}`.trim(),
              description: option
                ? `Approved selection "${option.name}" exceeds the $${allowance.toLocaleString()} allowance by $${overage.toLocaleString()}.`
                : `Client approved ${sel.room || ''} ${sel.area || ''} (${sel.category || 'selection'}). Total exceeds allowance by $${overage.toLocaleString()}.`,
              amount: overage,
              status: 'pending',
              origin: 'server',
              contractAmountApplied: false,
              budgetApplied: false,
              drawPeriodId: null,
              drawPeriodLabel: null,
              sourceSelectionId: selectionId,
              ...(optionId ? { sourceOptionId: optionId } : {}),
              initiatedBy: uid,
              initiatedByName: approver.approvedByName,
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }

          // approvedByEmail + approvalHistory are internal fields —
          // they go to selections/{id}/internal/data, never the
          // client-readable doc (history snapshots carry vendor/sku/
          // manufacturer/unitPrice). Any legacy history still on the
          // main doc is folded into internal and deleted from main.
          const { approvedByEmail, ...approverMain } = approver;
          const audit = buildApprovalAudit(
            {
              ...sel,
              approvalHistory: mergeApprovalHistory(
                internal.approvalHistory, sel.approvalHistory,
              ),
            },
            approverMain,
            new Date().toISOString(),
          );
          const { approvalHistory, ...auditMain } = audit;
          tx.set(
            internalRef,
            { approvedByEmail, approvalHistory },
            { merge: true },
          );
          const update: Record<string, any> = {
            ...approverMain,
            ...auditMain,
            ...(Object.prototype.hasOwnProperty.call(sel, 'approvalHistory')
              ? { approvalHistory: admin.firestore.FieldValue.delete() }
              : {}),
            approvedAt: admin.firestore.FieldValue.serverTimestamp(),
            clientApprovalStatus: 'Approved',
            status: changeOrderId && !coAlreadyApproved ? 'pending_change_order' : 'approved',
            changeOrderId,
            approvedOverage: Math.max(0, overage),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          };
          if (optionId) update.selectedOptionId = optionId;
          if (Array.isArray(sel.items)) {
            update.items = sel.items.map((i: any) =>
              i?.status === 'proposed' ? { ...i, status: 'approved' } : i);
          }
          tx.update(selRef, update);
          return { changeOrderId, overage: Math.max(0, overage), replay: false };
        });

        const [updated, updatedInternal] = await Promise.all([
          selRef.get(), internalRef.get(),
        ]);
        // Field-strip for the client (bids/actualCost/approvalHistory
        // stay server-side); GC/admin approving on their behalf get the
        // full doc with internal fields merged back.
        const full = mergeSelectionInternal(
          { id: updated.id, ...(updated.data() || {}) },
          updatedInternal.exists ? updatedInternal.data() : null,
        );
        return res.json({
          ...sanitizeSelectionForRole(role, full),
          changeOrderId: outcome.changeOrderId,
          overage: outcome.overage,
          alreadyApproved: outcome.replay,
        });
      } catch (e: any) {
        if (e && typeof e.httpStatus === 'number') return res.status(e.httpStatus).json({ error: e.message });
        console.error('[selections/approve] error:', e?.message || e);
        return res.status(500).json({ error: 'Failed to approve selection' });
      }
    },
  );

  // POST /api/projects/:projectId/selections/:selectionId/deselect
  //
  // The inverse of approve: GC/admin reset an approved selection back
  // to builder review so another option can be chosen. Until now the
  // approve route's own 409 ("ask the builder to reset it") pointed at
  // a reset that did not exist server-side.
  //
  // Guarantees:
  //   1. WHO: GC/admin only (requireRole + requireProjectAccess). The
  //      client who approved cannot un-approve — that is a builder
  //      decision, same as voiding a CO.
  //   2. LOCK/STATE: a locked selection cannot be deselected (403);
  //      a selection that is not approved → 409, except an idempotent
  //      replay of a deselect that already landed (200, replay:true).
  //   3. CHANGE ORDER: a still-pending overage CO is voided in the
  //      same transaction (no orphan CO billing the client for a
  //      deselected option). An APPROVED CO blocks with 409 — void it
  //      through the CO decision route first, which reverses the
  //      contractAmount bump and already returns the selection to GC
  //      review; duplicating that contract math here would risk a
  //      double reversal.
  //   4. REVERT + AUDIT: status pending_approval, clientApprovalStatus
  //      'Checking w/ Builder' (mirrors the CO-void path), selected
  //      option/overage/approval stamps cleared, items back to
  //      'proposed', deselectedBy/At/Reason + previousSelectedOptionId
  //      stamped. Re-approval then re-prices from the stored doc and
  //      mints a revision-suffixed CO (approve route, round 7).
  app.post(
    '/api/projects/:projectId/selections/:selectionId/deselect',
    requireRole('admin', 'gc'),
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId, selectionId } = req.params;
        const uid: string = req.user.uid;
        const role = String(req.userRole || req.userProfile?.role || '');
        const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
          ? req.body.reason.trim().slice(0, 500)
          : null;
        const selRef = db.collection('projects').doc(projectId).collection('selections').doc(selectionId);

        const staffOverride = req.body?.staffOverride === true;
        const outcome = await db.runTransaction(async (tx: any) => {
          const selSnap = await tx.get(selRef);
          if (!selSnap.exists) throw approveError(404, 'Selection not found');
          const sel = (selSnap.data() || {}) as any;

          // Ordered/delivered/installed: reopening would orphan the
          // order — explicit staff override required (this route is
          // already GC/admin only; the flag makes it deliberate).
          assertNotInFulfillment(sel, role, staffOverride, 'reopened');

          const approved = APPROVED_STATES.has(sel.status) || sel.clientApprovalStatus === 'Approved';
          if (!approved) {
            // Replay only when the selection still sits in the exact
            // state a deselect leaves it in — a selection that has
            // since moved on is a plain 409, not a fake success.
            if (sel.deselectedAt && sel.status === 'pending_approval'
              && sel.clientApprovalStatus === 'Checking w/ Builder') {
              return { replay: true, voidedChangeOrderId: null as string | null };
            }
            throw approveError(409, 'Selection is not approved — nothing to deselect');
          }
          if (sel.locked === true) throw approveError(403, 'Selection is locked — unlock it before deselecting');

          let voidedChangeOrderId: string | null = null;
          if (typeof sel.changeOrderId === 'string' && sel.changeOrderId) {
            const coRef = db.collection('changeOrders').doc(sel.changeOrderId);
            const coSnap = await tx.get(coRef);
            if (coSnap.exists) {
              const co = coSnap.data() as any;
              if (co.status === 'approved') {
                throw approveError(409, 'The overage change order for this selection is already approved — void that change order first, then deselect');
              }
              if (co.status === 'pending') {
                if (co.contractAmountApplied === true) {
                  throw approveError(409, 'Change order amount is marked applied but the change order is not approved — manual reconciliation required');
                }
                tx.update(coRef, {
                  status: 'voided',
                  previousStatus: co.status,
                  contractAmountApplied: false,
                  decidedBy: uid,
                  decidedByName: String(req.userProfile?.name || req.user?.name || ''),
                  decidedByRole: role,
                  decisionNote: 'Selection deselected',
                  decidedAt: admin.firestore.FieldValue.serverTimestamp(),
                  updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                });
                voidedChangeOrderId = sel.changeOrderId;
              }
              else if (!['voided', 'declined', 'rejected'].includes(co.status)) {
                // Unknown/live CO status: unlinking would orphan a CO
                // that may still bill the client. Fail closed.
                throw approveError(409, `The change order for this selection has status '${co.status || 'unknown'}' — reconcile it before deselecting`);
              }
              // voided/declined CO: already inert, just unlink below.
            }
          }

          const ts = admin.firestore.FieldValue.serverTimestamp();
          tx.update(selRef, {
            status: 'pending_approval',
            // Pipeline reopens to proposed; approval history is kept for
            // audit, purchase authorization is cleared.
            pipelineStatus: 'proposed',
            designStatus: 'inReview',
            purchaseAuthorization: 'not_authorized',
            purchaseAuthorizedBy: null,
            purchaseAuthorizedAt: null,
            clientApprovalStatus: 'Checking w/ Builder',
            previousSelectedOptionId: sel.selectedOptionId ?? null,
            selectedOptionId: null,
            changeOrderId: null,
            approvedOverage: 0,
            approvedBy: null,
            approvedByName: null,
            approvedByRole: null,
            approvedAt: null,
            deselectedBy: uid,
            deselectedByName: String(req.userProfile?.name || req.user?.name || ''),
            deselectedByRole: role,
            deselectedAt: ts,
            deselectReason: reason,
            ...(FULFILLMENT_PIPELINE_STATES.has(effectivePipelineStatus(sel))
              ? {
                  deselectPipelineOverride: {
                    fromPipelineStatus: effectivePipelineStatus(sel),
                    byUid: uid,
                    at: new Date().toISOString(),
                  },
                }
              : {}),
            deselectCount: (Number(sel.deselectCount) || 0) + 1,
            ...(Array.isArray(sel.items)
              ? { items: sel.items.map((i: any) => (i?.status === 'approved' ? { ...i, status: 'proposed' } : i)) }
              : {}),
            updatedAt: ts,
          });
          return { replay: false, voidedChangeOrderId };
        });

        const updated = await selRef.get();
        return res.json({
          ...sanitizeSelectionForRole(role, { id: updated.id, ...(updated.data() || {}) }),
          deselected: true,
          alreadyDeselected: outcome.replay,
          voidedChangeOrderId: outcome.voidedChangeOrderId,
        });
      } catch (e: any) {
        if (e && typeof e.httpStatus === 'number') return res.status(e.httpStatus).json({ error: e.message });
        console.error('[selections/deselect] error:', e?.message || e);
        return res.status(500).json({ error: 'Failed to deselect selection' });
      }
    },
  );
}
