// Change-order routes — extracted from index.ts in P0 round 5 so the
// decision path can be driven route-level in tests.
//
// Round 5 (ChatGPT round-4 HOLD, blocker C): a homeowner could fabricate a
// pending CO directly in Firestore (round-4 rules allowed the
// selection-overage shape) and then approve it here, inflating
// contractAmount by an arbitrary amount. Fixes:
//   - firestore.rules now denies ALL direct client CO creation.
//   - Every CO carries an `origin` stamp: 'gc' (created by GC/admin, via
//     this API or the staff UI — direct create is isGCOnly in rules) or
//     'server' (minted by selectionApproveRoute with a server-computed
//     amount). A CLIENT decision is accepted only for origin gc/server.
//     Legacy COs with no origin fail closed for clients (403 — builder
//     reissues/confirms); GC/admin can still decide them.
//   - decidedBy comes from the verified auth uid, never the body.
//   - Status transitions are validated: only pending → approved/declined.
//     Re-approving an approved CO is an idempotent no-op (no second
//     contract bump); approved→declined / declined→approved → 409.
//   - Amount must be a finite number before it can touch contractAmount.

import * as admin from 'firebase-admin';
import { requireRole, requireFinance } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';

/** Origins a homeowner is allowed to decide on. */
export const CLIENT_DECIDABLE_ORIGINS = new Set(['gc', 'server']);

function coError(httpStatus: number, message: string): Error & { httpStatus: number } {
  return Object.assign(new Error(message), { httpStatus });
}

export function registerChangeOrderRoutes(app: any, db: admin.firestore.Firestore): void {
  // Read: staff (PM assigned-only) + owning client. Subs/designers excluded
  // (CO amounts are financial).
  app.get('/api/projects/:projectId/change-orders',
    requireRole('admin', 'gc', 'projectManager', 'client'), requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId } = req.params;
        const snap = await db.collection('changeOrders')
          .where('projectId', '==', projectId)
          .orderBy('createdAt', 'desc')
          .get();
        res.json(snap.docs.map((d: any) => ({
          id: d.id, ...d.data(),
          createdAt: d.data().createdAt?.toDate?.()?.toISOString() || null,
        })));
      } catch (e) { res.status(500).json({ error: 'Failed to fetch change orders' }); }
    });

  // Create: GC/admin only. Origin/creator/status are stamped server-side
  // AFTER the body spread so callers cannot spoof them.
  app.post('/api/projects/:projectId/change-orders',
    requireFinance, requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId } = req.params;
        const { origin: _o, createdBy: _c, decidedBy: _d, decidedAt: _da, ...body } = req.body || {};
        const ref = await db.collection('changeOrders').add({
          ...body,
          projectId,
          status: 'pending',
          origin: 'gc',
          createdBy: req.user.uid,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        const doc = await ref.get();
        res.status(201).json({ id: doc.id, ...doc.data() });
      } catch (e) { res.status(500).json({ error: 'Failed to create change order' }); }
    });

  // Decision: owning client or GC/admin.
  app.patch('/api/projects/:projectId/change-orders/:coId/decision',
    requireRole('admin', 'gc', 'client'), requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId, coId } = req.params;
        const { decision, note } = req.body || {};
        if (!['approved', 'declined'].includes(decision)) {
          return res.status(400).json({ error: 'Invalid decision' });
        }
        const uid: string = req.user.uid;
        const role = String(req.userRole || req.userProfile?.role || '');
        const coRef = db.collection('changeOrders').doc(coId);
        const projectRef = db.collection('projects').doc(projectId);

        const result = await db.runTransaction(async (tx: any) => {
          const coSnap = await tx.get(coRef);
          if (!coSnap.exists) throw coError(404, 'Change order not found');
          const co = coSnap.data() as any;
          if (co.projectId !== projectId) throw coError(400, 'Change order does not belong to this project');

          // Origin gate: homeowners decide only builder/server-issued COs.
          if (role === 'client' && !CLIENT_DECIDABLE_ORIGINS.has(co.origin)) {
            throw coError(403, 'This change order was not issued by your builder — ask them to reissue it');
          }

          // Transition validation.
          if (co.status === decision) {
            return { sourceSelectionId: co.sourceSelectionId || null, replay: true };
          }
          if (co.status !== 'pending') {
            throw coError(409, `Change order is already ${co.status || 'resolved'}`);
          }

          const delta = Number(co.totalAmount ?? co.amount ?? 0);
          if (decision === 'approved' && !Number.isFinite(delta)) {
            throw coError(400, 'Change order amount is invalid');
          }
          const shouldBumpContract = decision === 'approved';
          let projSnap: any = null;
          if (shouldBumpContract) projSnap = await tx.get(projectRef);

          tx.update(coRef, {
            status: decision,
            decidedBy: uid,
            decidedByName: String(req.userProfile?.name || req.user?.name || ''),
            decidedByRole: role,
            ...(typeof note === 'string' && note ? { decisionNote: note } : {}),
            decidedAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });

          if (shouldBumpContract && projSnap && projSnap.exists) {
            const proj = projSnap.data() as any;
            const base = Number(proj.contractAmount ?? proj.budget ?? 0) || 0;
            tx.update(projectRef, {
              contractAmount: base + delta,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
          return { sourceSelectionId: co.sourceSelectionId || null, replay: false };
        });

        if (decision === 'approved' && result.sourceSelectionId && !result.replay) {
          await db.collection('projects').doc(projectId)
            .collection('selections').doc(result.sourceSelectionId)
            .update({ status: 'approved', updatedAt: admin.firestore.FieldValue.serverTimestamp() })
            .catch(() => undefined);
        }
        res.json({ success: true, decision, alreadyDecided: result.replay });
      } catch (e: any) {
        if (e && typeof e.httpStatus === 'number') return res.status(e.httpStatus).json({ error: e.message });
        console.error('CO decision failed', e?.message || e);
        res.status(500).json({ error: 'Failed to process decision' });
      }
    });
}
