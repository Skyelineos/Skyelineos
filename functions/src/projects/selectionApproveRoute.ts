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

import * as admin from 'firebase-admin';
import { requireRole } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';

/** Who may approve: the owning client, or GC/admin on their behalf. */
export const requireSelectionApprover = requireRole('admin', 'gc', 'client');

/** Deterministic CO id for a selection overage (one per project+selection+option). */
export function selectionOverageCoId(projectId: string, selectionId: string, optionId: string): string {
  const clean = (s: string) => String(s).replace(/[^A-Za-z0-9_-]/g, '_');
  return `sel-${clean(projectId)}-${clean(selectionId)}-${clean(optionId)}`;
}

const APPROVED_STATES = new Set(['approved', 'pending_change_order']);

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

        const outcome = await db.runTransaction(async (tx: any) => {
          const selSnap = await tx.get(selRef);
          if (!selSnap.exists) throw approveError(404, 'Selection not found');
          const sel = (selSnap.data() || {}) as any;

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
          if (overage > 0) {
            changeOrderId = selectionOverageCoId(projectId, selectionId, optionId || 'items');
            coRef = db.collection('changeOrders').doc(changeOrderId);
            const coSnap = await tx.get(coRef);
            coExists = coSnap.exists;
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
              sourceSelectionId: selectionId,
              ...(optionId ? { sourceOptionId: optionId } : {}),
              initiatedBy: uid,
              initiatedByName: approver.approvedByName,
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }

          const update: Record<string, any> = {
            ...approver,
            approvedAt: admin.firestore.FieldValue.serverTimestamp(),
            clientApprovalStatus: 'Approved',
            status: changeOrderId ? 'pending_change_order' : 'approved',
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

        const updated = await selRef.get();
        return res.json({
          id: updated.id,
          ...updated.data(),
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
}
