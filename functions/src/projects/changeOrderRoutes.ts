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
// Round 6 (ChatGPT P1): GC ChangeOrders.tsx approved/rejected/voided via
// direct updateDoc — no contractAmount update, non-canonical 'rejected',
// no audit. The page now calls this endpoint for all three; canonical
// statuses are approved/declined/voided. Void is GC/admin-only:
// pending→voided (no contract effect) and approved→voided (contractAmount
// decremented exactly once, reversing the approval bump). Replay of the
// same decision is an idempotent no-op. firestore.rules also forbids
// direct status/amount/origin/decided* updates, so this route is the
// only decision path for every role.
// Round 7 (pre-production): contractAmountApplied marker. A new approval
// sets it true in the SAME transaction that bumps contractAmount, so the
// marker is proof the bump happened. Voiding an approved CO subtracts
// only when the marker is exactly true (then flips it false); explicit
// false = known not applied, void proceeds with no subtraction; a
// missing/non-boolean marker on an approved CO is legacy-ambiguous
// (pre-round-7 approvals may or may not have bumped) → 409, manual
// reconciliation, no writes. Voiding an approved selection-overage CO
// also returns its selection to GC review ('Checking w/ Builder') in
// the same transaction.

import * as admin from 'firebase-admin';
import { requireRole, requireFinance } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';

/** Origins a homeowner is allowed to decide on. */
export const CLIENT_DECIDABLE_ORIGINS = new Set(['gc', 'server']);

function coError(httpStatus: number, message: string): Error & { httpStatus: number } {
  return Object.assign(new Error(message), { httpStatus });
}

export function registerChangeOrderRoutes(app: any, db: admin.firestore.Firestore): void {
  // Record contract total: GC/admin only, server-side (direct client
  // updateDoc on projects is swept-forbidden). Only fills a missing/
  // invalid total — correcting an existing one is a deliberate admin
  // reconciliation, not a dialog side-effect.
  app.post('/api/projects/:projectId/contract-amount',
    requireFinance, requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId } = req.params;
        const value = req.body?.contractAmount;
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
          return res.status(400).json({ error: 'contractAmount must be a number greater than 0' });
        }
        const ref = db.collection('projects').doc(projectId);
        const result = await db.runTransaction(async (tx: any) => {
          const snap = await tx.get(ref);
          if (!snap.exists) throw coError(404, 'Project not found');
          const cur = snap.data()?.contractAmount;
          if (typeof cur === 'number' && Number.isFinite(cur) && cur > 0) {
            throw coError(409, 'Contract total already recorded');
          }
          tx.update(ref, {
            contractAmount: value,
            contractAmountRecordedBy: req.user.uid,
            contractAmountRecordedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          return { contractAmount: value };
        });
        res.json({ success: true, ...result });
      } catch (e: any) {
        res.status(e?.httpStatus || 500).json({ error: e?.message || 'Failed to record contract total' });
      }
    });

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
        const { origin: _o, createdBy: _c, decidedBy: _d, decidedAt: _da, contractAmountApplied: _caa, sourceSelectionId: _ss, sourceOptionId: _so, ...body } = req.body || {};
        const ref = await db.collection('changeOrders').add({
          ...body,
          projectId,
          status: 'pending',
          origin: 'gc',
          contractAmountApplied: false,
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
        if (!['approved', 'declined', 'voided'].includes(decision)) {
          return res.status(400).json({ error: 'Invalid decision' });
        }
        const uid: string = req.user.uid;
        const role = String(req.userRole || req.userProfile?.role || '');
        // Voiding is a builder action; homeowners approve/decline only.
        if (decision === 'voided' && role === 'client') {
          return res.status(403).json({ error: 'Only your builder can void a change order' });
        }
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

          // Transition validation. Canonical: pending → approved/declined/
          // voided; approved → voided (GC/admin, reverses the contract
          // bump). Legacy 'rejected' is terminal-declined. Same-decision
          // replay is an idempotent no-op (exactly-once contract effect).
          if (co.status === decision
              || (decision === 'declined' && co.status === 'rejected')) {
            return { sourceSelectionId: co.sourceSelectionId || null, replay: true, contractAmountApplied: co.contractAmountApplied === true };
          }
          const allowed = co.status === 'pending'
            || (co.status === 'approved' && decision === 'voided');
          if (!allowed) {
            throw coError(409, `Change order is already ${co.status || 'resolved'}`);
          }

          const delta = Number(co.totalAmount ?? co.amount ?? 0);
          const marker = co.contractAmountApplied;
          let contractDelta = 0;
          let nextMarker = marker === true;
          if (decision === 'approved') {
            if (marker === true) {
              throw coError(409, 'Change order amount is already applied to the contract — manual reconciliation required');
            }
            if (!Number.isFinite(delta)) throw coError(400, 'Change order amount is invalid');
            contractDelta = delta;
            nextMarker = true;
          } else if (decision === 'voided' && co.status === 'approved') {
            if (marker === true) {
              if (!Number.isFinite(delta)) throw coError(400, 'Change order amount is invalid');
              contractDelta = -delta;
              nextMarker = false;
            } else if (marker === false) {
              nextMarker = false; // known not applied: no subtraction
            } else {
              throw coError(409, 'Legacy approved change order has no contractAmountApplied marker — manual reconciliation required before voiding');
            }
          } else {
            // pending → declined/voided: no contract effect. A true marker
            // here is inconsistent (applied but never approved) — fail
            // closed rather than silently losing the reversal.
            if (marker === true) {
              throw coError(409, 'Change order amount is marked applied but the change order is not approved — manual reconciliation required');
            }
            nextMarker = false;
          }

          // All reads before writes (Firestore transaction rule).
          let projSnap: any = null;
          let contractBase: number | null = null;
          if (decision === 'approved' || contractDelta !== 0) {
            projSnap = await tx.get(projectRef);
            if (!projSnap.exists) {
              throw coError(409, 'Project not found — contract amount cannot be updated');
            }
            if (contractDelta !== 0) {
              // Guard (Dec 16, 2026): 10 of 11 projects had no numeric
              // contractAmount. Defaulting the base to 0 would make the
              // first approved CO overwrite the contract with just the
              // CO amount. Fail closed until a real contract amount is
              // recorded on the project — before any write. There is NO
              // budget fallback (Claude NO-GO): budget is an estimate,
              // not the contract, and a present-but-invalid
              // contractAmount (imported string, NaN, …) is corrupt
              // data that must be fixed, never silently routed around.
              const proj = projSnap.data() as any;
              const present = proj.contractAmount !== undefined && proj.contractAmount !== null;
              if (present && !(typeof proj.contractAmount === 'number' && Number.isFinite(proj.contractAmount))) {
                throw coError(409, 'Project contract amount is not a valid number — fix the contract amount on the project before approving or voiding a change order that changes it');
              }
              contractBase = present ? proj.contractAmount : null;
              if (contractBase === null) {
                throw coError(409, 'Project has no contract amount recorded — set the contract amount on the project before approving or voiding a change order that changes it');
              }
            }
          }
          const selectionRef = typeof co.sourceSelectionId === 'string' && co.sourceSelectionId
            ? db.collection('projects').doc(projectId).collection('selections').doc(co.sourceSelectionId)
            : null;
          const selSnap = selectionRef ? await tx.get(selectionRef) : null;
          const sel = selSnap && selSnap.exists ? (selSnap.data() as any) : null;
          const selectionLinked = !!sel && sel.changeOrderId === coId;

          tx.update(coRef, {
            status: decision,
            previousStatus: co.status,
            contractAmountApplied: nextMarker,
            decidedBy: uid,
            decidedByName: String(req.userProfile?.name || req.user?.name || ''),
            decidedByRole: role,
            ...(typeof note === 'string' && note ? { decisionNote: note } : {}),
            decidedAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });

          if (projSnap && projSnap.exists && contractDelta !== 0 && contractBase !== null) {
            tx.update(projectRef, {
              contractAmount: contractBase + contractDelta,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }

          if (selectionRef && selectionLinked && decision === 'approved') {
            tx.update(selectionRef, {
              status: 'approved',
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
          if (selectionRef && selectionLinked && decision === 'voided' && co.status === 'approved') {
            // Approved overage CO voided: selection goes back to GC
            // review, unlinked from the voided CO, items proposed again
            // so a later re-approval re-prices from the stored items.
            tx.update(selectionRef, {
              clientApprovalStatus: 'Checking w/ Builder',
              status: 'pending_approval',
              changeOrderId: null,
              approvedOverage: 0,
              ...(Array.isArray(sel.items)
                ? { items: sel.items.map((i: any) => (i?.status === 'approved' ? { ...i, status: 'proposed' } : i)) }
                : {}),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
          return { sourceSelectionId: co.sourceSelectionId || null, replay: false, contractAmountApplied: nextMarker };
        });

        res.json({ success: true, decision, alreadyDecided: result.replay, contractAmountApplied: result.contractAmountApplied });
      } catch (e: any) {
        if (e && typeof e.httpStatus === 'number') return res.status(e.httpStatus).json({ error: e.message });
        console.error('CO decision failed', e?.message || e);
        res.status(500).json({ error: 'Failed to process decision' });
      }
    });
}
