// POST /api/projects/:projectId/selections/:selectionId/approve
//
// P0 round 4 (Blocker C) — extracted from index.ts so it can be driven
// route-level in tests. Three defects fixed:
//
//  1. WHO: was requireProjectAccess alone, so ANY project member — an
//     assigned PM, sub, or designer — could approve a homeowner's selection
//     and mint an overage change order. Now requireRole('admin','gc',
//     'client') + requireProjectAccess: the OWNING client (ownership checked
//     by requireProjectAccess via clientOwnsProject) or GC/admin (offline
//     approval on the client's behalf). PM / sub / designer → 403; a client
//     of another project → 403.
//  2. IDENTITY: `approvedBy` came from the request body (any value). The
//     approver is now the verified caller: approvedBy = auth uid, plus
//     approvedByName / approvedByEmail / approvedByRole from the resolved
//     profile. CO initiatedBy is the same uid. Body identity fields are
//     ignored.
//  3. ATOMICITY: the CO was created with .add() and the selection updated
//     afterwards in separate writes, so a double-click / retry / concurrent
//     approve created DUPLICATE change orders. Now one Firestore transaction
//     reads the selection, and:
//       - already approved / pending_change_order with the SAME option →
//         idempotent: returns the existing state, no write, no second CO;
//       - already approved with a DIFFERENT option → 409 (re-selection is a
//         staff action: reset the selection first);
//       - otherwise writes the selection + (if over allowance) a CO at the
//         DETERMINISTIC id selectionOverageCoId(projectId, selectionId,
//         optionId). The CO doc is read inside the transaction; if it
//         already exists it is reused, never duplicated.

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

// Tagged error (checked by property, not instanceof, so it survives any
// downlevel Error-subclass prototype quirks).
function approveError(httpStatus: number, message: string): Error & { httpStatus: number } {
  return Object.assign(new Error(message), { httpStatus });
}

export function registerSelectionApproveRoute(app: any, db: admin.firestore.Firestore): void {
  app.post(
    '/api/projects/:projectId/selections/:selectionId/approve',
    requireSelectionApprover,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId, selectionId } = req.params;
        const optionId = req.body?.optionId;
        if (typeof optionId !== 'string' || optionId.trim() === '') {
          return res.status(400).json({ error: 'optionId required' });
        }

        // Identity comes from the verified token + resolved profile, NEVER
        // the body (body.approvedBy / initiatedBy are ignored).
        const uid: string = req.user.uid;
        const approver = {
          approvedBy: uid,
          approvedByName: String(req.userProfile?.name || req.user?.name || ''),
          approvedByEmail: String(req.user?.email || req.userProfile?.email || ''),
          approvedByRole: String(req.userRole || req.userProfile?.role || ''),
        };

        const selRef = db.collection('projects').doc(projectId).collection('selections').doc(selectionId);

        const outcome = await db.runTransaction(async (tx: any) => {
          const selSnap = await tx.get(selRef);
          if (!selSnap.exists) throw approveError(404, 'Selection not found');
          const sel = (selSnap.data() || {}) as any;
          const option = Array.isArray(sel.options) ? sel.options.find((o: any) => o?.id === optionId) : null;
          if (!option) throw approveError(404, 'Option not found');

          if (APPROVED_STATES.has(sel.status)) {
            if (sel.selectedOptionId === optionId) {
              // Idempotent replay — same option already approved.
              return { changeOrderId: (sel.changeOrderId ?? null) as string | null, replay: true };
            }
            throw approveError(409,'Selection already approved — ask the builder to reset it before choosing another option');
          }

          const overage = (Number(option.totalCost) || 0) - (Number(sel.allowanceAmount) || 0);
          let changeOrderId: string | null = null;
          let coRef: any = null;
          let coExists = false;
          if (overage > 0) {
            changeOrderId = selectionOverageCoId(projectId, selectionId, optionId);
            coRef = db.collection('changeOrders').doc(changeOrderId);
            // Reads before writes (Firestore transaction rule).
            const coSnap = await tx.get(coRef);
            coExists = coSnap.exists;
          }

          // ── writes ──────────────────────────────────────────────────────
          if (coRef && !coExists) {
            // SOURCE OF TRUTH: top-level `changeOrders/{coId}` keyed by projectId.
            tx.set(coRef, {
              projectId,
              title: `${sel.category} Selection Overage`,
              description: `Approved selection "${option.name}" exceeds the $${Number(sel.allowanceAmount || 0).toLocaleString()} allowance by $${overage.toLocaleString()}.`,
              amount: overage,
              status: 'pending',
              sourceSelectionId: selectionId,
              sourceOptionId: optionId,
              initiatedBy: uid,
              initiatedByName: approver.approvedByName,
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
          tx.update(selRef, {
            selectedOptionId: optionId,
            ...approver,
            approvedAt: admin.firestore.FieldValue.serverTimestamp(),
            status: changeOrderId ? 'pending_change_order' : 'approved',
            changeOrderId,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          return { changeOrderId, replay: false };
        });

        const updated = await selRef.get();
        return res.json({
          id: updated.id,
          ...updated.data(),
          changeOrderId: outcome.changeOrderId,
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
