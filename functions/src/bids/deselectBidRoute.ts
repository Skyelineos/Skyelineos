// POST /api/bids/deselect
//
// The inverse of /api/bids/award (awardBidRoute.ts). Until now an
// awarded or selected-pending-paperwork bid was a one-way door: the
// only way back was hand-editing Firestore, which left the bid
// request still pointing at the winner, the pending-paperwork hold
// in place, a live PO, and the award's budget/estimate sync behind.
//
// This endpoint unwinds the whole award in ONE transaction:
//   • bid: status reverts to its pre-award status (previousStatus,
//     stamped by executeAward; legacy awards fall back to 'received'),
//     award/selection/paperwork stamps cleared, audit stamp added
//     (deselectedAt / deselectedByUserId / deselectReason /
//     deselectedFromStatus / deselectCount).
//   • bid request: status back to 'open', awardedBidId/selectedBidId
//     cleared, paperwork hold released — another bid can be selected
//     or awarded immediately.
//   • purchase orders for this bid (projects/{pid}/purchaseOrders and
//     the legacy top-level purchaseOrders): draft/sent POs are voided
//     in the same transaction (no orphan PO). A SIGNED PO blocks the
//     deselect with 409 — a signed PO is a contract; void it
//     explicitly first. An invoice (financials doc) linked to any of
//     the bid's POs also blocks with 409 — money may have moved.
//   • budget sync: the budgetItems doc the award wrote
//     (source:'bid_award', bidId match) is zeroed + stamped so draws
//     stop treating the deselected amount as contract; the
//     project.budget[trade] entry is removed when it still equals
//     the bid amount; the approved estimate's line item loses its
//     awardedBidId pointer (subCost is left — it is still the trade's
//     estimated cost, and the pre-award value is not recorded).
//   • queued PM approval requests for this bid are denied so a stale
//     approval cannot re-award it afterwards.
//
// Authorized: gc / admin only (APPROVER_ROLES in awardBidRoute — a PM
// queues awards, they do not unwind them). Same self-verified token +
// session-cutoff pattern as the award handler, and the same
// production write-suspension gate.

import type { Express } from 'express';
import { effectiveRole } from '../middleware/authMiddleware';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { isSessionAfterCutoff } from '../middleware/authMiddleware';
import { isBidsWriteSuspended, BIDS_SUSPENDED_MESSAGE } from '../lib/maintenance';
import { SELECTED_PENDING_PAPERWORK } from './awardBidRoute';

const DESELECT_ROLES = new Set(['gc', 'admin']);
const DESELECTABLE = new Set(['awarded', SELECTED_PENDING_PAPERWORK]);
const REVERTABLE = new Set(['received', 'pending_review']);

function deselectError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

export function registerDeselectBidRoute(
  app: Express,
  db: admin.firestore.Firestore,
) {
  app.post('/api/bids/deselect', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Sign in required' });
      }
      const decoded = await admin.auth().verifyIdToken(authHeader.substring(7));
      if (!isSessionAfterCutoff(decoded)) {
        return res.status(401).json({ error: 'Session expired — please sign in again' });
      }
      const reviewerUid = decoded.uid;

      const reviewerSnap = await db.collection('users').doc(reviewerUid).get();
      const reviewerRole = reviewerSnap.exists ? effectiveRole(reviewerSnap.data()) : null;
      if (!reviewerRole || !DESELECT_ROLES.has(String(reviewerRole))) {
        return res.status(403).json({ error: 'Only an admin or GC can deselect a bid' });
      }

      if (await isBidsWriteSuspended(db)) {
        return res.status(503).json({ error: BIDS_SUSPENDED_MESSAGE });
      }

      const data = (req.body || {}) as { bidId?: string; projectId?: string; reason?: string };
      if (!data.bidId) {
        return res.status(400).json({ error: 'Missing bidId' });
      }
      const reason = typeof data.reason === 'string' && data.reason.trim()
        ? data.reason.trim().slice(0, 500)
        : null;

      const bidRef = db.collection('bids').doc(data.bidId);
      const bidSnap = await bidRef.get();
      if (!bidSnap.exists) return res.status(404).json({ error: 'Bid not found' });
      const bid = bidSnap.data() as any;

      // The bid's OWN association is authoritative (same rule as award):
      // caller-supplied projectId is a claim to check, never a value to use.
      const bidProjectId = typeof bid.projectId === 'string' && bid.projectId ? bid.projectId : null;
      const bidBidRequestId = typeof bid.bidRequestId === 'string' && bid.bidRequestId ? bid.bidRequestId : null;
      if (!bidProjectId || !bidBidRequestId) {
        return res.status(400).json({ error: 'This bid has no project/bid request — ask staff to reconcile the bid before deselecting.' });
      }
      if (data.projectId && data.projectId !== bidProjectId) {
        return res.status(400).json({ error: 'Project mismatch — this bid belongs to a different project than the one passed. Reconcile before deselecting.' });
      }
      if (!DESELECTABLE.has(bid.status)) {
        return res.status(409).json({ error: `Bid is not awarded or selected (status: ${bid.status || 'unknown'}) — nothing to deselect` });
      }

      const projectRef = db.collection('projects').doc(bidProjectId);
      const bidRequestRef = projectRef.collection('bidRequests').doc(bidBidRequestId);
      const poQuery = projectRef.collection('purchaseOrders').where('bidId', '==', data.bidId);
      const legacyPoQuery = db.collection('purchaseOrders').where('bidId', '==', data.bidId);
      const pendingQuery = db.collection('pendingSubAssignments')
        .where('bidId', '==', data.bidId).where('status', '==', 'pending');
      const estimateQuery = db.collection('estimates')
        .where('projectId', '==', bidProjectId).where('status', '==', 'approved').limit(1);

      const outcome = await db.runTransaction(async (tx) => {
        // ── Reads (all before writes) ──
        const txBidSnap = await tx.get(bidRef);
        if (!txBidSnap.exists) throw deselectError(404, 'Bid not found');
        const txBid = txBidSnap.data() as any;
        if (!DESELECTABLE.has(txBid.status)) {
          throw deselectError(409, `Bid is not awarded or selected (status: ${txBid.status || 'unknown'}) — nothing to deselect`);
        }
        if (txBid.projectId !== bidProjectId || txBid.bidRequestId !== bidBidRequestId) {
          throw deselectError(409, 'Bid association changed during deselect — reconcile before deselecting.');
        }
        const fromStatus = txBid.status;

        const txReqSnap = await tx.get(bidRequestRef);
        if (!txReqSnap.exists) throw deselectError(404, 'Bid request not found');
        const txReq = txReqSnap.data() as any;
        // The request must still point at THIS bid (or at nobody, for a
        // legacy award that never stamped it). Pointing at another bid
        // means the records disagree — fail closed.
        const reqWinner = txReq.awardedBidId || txReq.selectedBidId || null;
        if (reqWinner && reqWinner !== data.bidId) {
          throw deselectError(409, 'Bid request names a different winning bid — reconcile before deselecting.');
        }
        const trade = typeof txReq.trade === 'string' ? txReq.trade.trim() : '';

        const [poSnap, legacyPoSnap, pendingSnap, estSnap, projSnap] = await Promise.all([
          tx.get(poQuery), tx.get(legacyPoQuery), tx.get(pendingQuery),
          tx.get(estimateQuery), tx.get(projectRef),
        ]);
        const poDocs = [...poSnap.docs, ...legacyPoSnap.docs];
        // PO lifecycle is draft → sent → signed | void (generatePoRoute),
        // plus legacy terminal cancelled/voided. Anything else is a
        // status this route does not understand — fail closed rather
        // than voiding a possibly-live commitment.
        for (const poDoc of poDocs) {
          const poStatus = String((poDoc.data() as any)?.status || '');
          if (poStatus === 'signed') {
            throw deselectError(409, `Purchase order ${(poDoc.data() as any)?.poNumber || poDoc.id} for this bid is signed — void the PO explicitly before deselecting.`);
          }
          // Authoritative check (the PO's matchedInvoiceIds stamp is
          // advisory and can stale): any AP invoice matched to this
          // PO blocks voiding it via deselect.
          const matchedSnap = await tx.get(
            db.collection('ap_invoices').where('matchedPoId', '==', poDoc.id).limit(1),
          );
          if (!matchedSnap.empty) {
            throw deselectError(409, `Purchase order ${(poDoc.data() as any)?.poNumber || poDoc.id} for this bid has matched AP invoices — unmatch/reconcile them before deselecting.`);
          }
          if (!['draft', 'sent', 'void', 'voided', 'cancelled', 'canceled'].includes(poStatus)) {
            throw deselectError(409, `Purchase order ${(poDoc.data() as any)?.poNumber || poDoc.id} for this bid has status '${poStatus || 'unknown'}' — reconcile it before deselecting.`);
          }
        }
        // No orphan invoice: a financials doc linked to one of this
        // bid's POs means billing/payment may exist against the award.
        for (const poDoc of poDocs) {
          const linked = await tx.get(
            db.collection('financials').where('linkedPoId', '==', poDoc.id).limit(1),
          );
          if (!linked.empty) {
            throw deselectError(409, `An invoice is linked to purchase order ${(poDoc.data() as any)?.poNumber || poDoc.id} for this bid — reconcile the invoice before deselecting.`);
          }
        }

        const budgetItemRef = trade
          ? projectRef.collection('budgetItems').doc(trade)
          : null;
        const budgetItemSnap = budgetItemRef ? await tx.get(budgetItemRef) : null;

        // ── Writes ──
        const ts = FieldValue.serverTimestamp();
        const revertStatus = REVERTABLE.has(txBid.previousStatus) ? txBid.previousStatus : 'received';
        tx.update(bidRef, {
          status: revertStatus,
          awardedAt: null,
          awardedByUserId: null,
          complianceVerifiedAt: null,
          selectedAt: null,
          selectedByUserId: null,
          paperworkMissingItems: [],
          paperworkRequestedAt: null,
          paperworkEmailSentAt: null,
          paperworkEmailTo: null,
          purchaseOrderId: null,
          purchaseOrderNumber: null,
          poBudgetStatus: null,
          poBudgetSlotId: null,
          poGenerationError: null,
          deselectedAt: ts,
          deselectedByUserId: reviewerUid,
          deselectReason: reason,
          deselectedFromStatus: fromStatus,
          deselectCount: (Number(txBid.deselectCount) || 0) + 1,
          updatedAt: ts,
        });
        tx.update(bidRequestRef, {
          status: 'open',
          awardedBidId: null,
          selectedBidId: null,
          paperworkMissingItems: [],
          deselectedBidId: data.bidId,
          deselectedAt: ts,
          deselectedByUserId: reviewerUid,
          updatedAt: ts,
        });

        let voidedPoCount = 0;
        for (const poDoc of poDocs) {
          if (!['draft', 'sent'].includes(String((poDoc.data() as any)?.status || ''))) continue;
          tx.update(poDoc.ref, {
            status: 'void',
            voidedAt: ts,
            voidedByUid: reviewerUid,
            voidReason: 'bid_deselected',
            updatedAt: ts,
          });
          voidedPoCount += 1;
        }

        let deniedPendingCount = 0;
        for (const pendingDoc of pendingSnap.docs) {
          tx.update(pendingDoc.ref, {
            status: 'denied',
            resolvedByUid: reviewerUid,
            resolvedAt: ts,
            denyReason: 'Bid deselected',
          });
          deniedPendingCount += 1;
        }

        // Budget sync unwind (only the doc the award itself wrote).
        if (budgetItemRef && budgetItemSnap?.exists) {
          const bi = budgetItemSnap.data() as any;
          if (bi.source === 'bid_award' && bi.bidId === data.bidId) {
            tx.update(budgetItemRef, {
              budgetedCost: 0,
              source: 'bid_deselected',
              deselectedAt: ts,
              deselectedByUserId: reviewerUid,
              updatedAt: ts,
            });
          }
        }
        if (projSnap.exists && trade) {
          const proj = projSnap.data() as any;
          const budget = proj?.budget;
          const bidAmount = txBid.totalAmount ?? txBid.amount;
          if (budget && typeof budget === 'object' && budget[trade] === bidAmount) {
            const nextBudget = { ...budget };
            delete nextBudget[trade];
            tx.update(projectRef, { budget: nextBudget, updatedAt: ts });
          }
        }

        // Estimate line: drop the awardedBidId pointer to this bid.
        if (!estSnap.empty) {
          const estDoc = estSnap.docs[0];
          const lineItems: any[] = Array.isArray((estDoc.data() as any)?.lineItems)
            ? [...(estDoc.data() as any).lineItems] : [];
          let changed = false;
          for (let i = 0; i < lineItems.length; i++) {
            if (lineItems[i]?.awardedBidId === data.bidId) {
              lineItems[i] = { ...lineItems[i], awardedBidId: null };
              changed = true;
            }
          }
          if (changed) tx.update(estDoc.ref, { lineItems, updatedAt: ts });
        }

        return { fromStatus, revertStatus, voidedPoCount, deniedPendingCount };
      });

      return res.json({ ok: true, bidId: data.bidId, ...outcome });
    } catch (e: any) {
      if (e && typeof e.status === 'number') {
        return res.status(e.status).json({ error: e.message });
      }
      console.error('deselect bid error:', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });
}
