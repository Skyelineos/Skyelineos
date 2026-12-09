// POST /api/bids/unaward
//
// Reverse of /api/bids/award (simple-bids layer, Dec 2026). Tyler-only:
// GC / admin. PMs cannot un-award — same APPROVER_ROLES split as the award
// route, so a PM can't quietly undo an award that went through the queue.
//
// What it reverses (the two primary award writes, in one batch):
//   bids/{bidId}            → status 'received'; clears awardedAt,
//                             awardedByUserId, complianceVerifiedAt, the
//                             client-confirmation fields, and visibleToClient
//   bidRequests/{requestId} → status 'open'; clears awardedBidId
//   budgetItems/{trade}     → deleted, but ONLY when its bidId is this bid
//                             (best-effort; if the item was edited since, it
//                             stays and the GC fixes it by hand)
//
// What it deliberately does NOT touch:
//   - Estimate lines. The award's estimate step (AwardBidModal's client-side
//     applyToEstimateLine + the server's approved-estimate reconciliation)
//     writes subCost / awardedBidId into the working estimate, and that line
//     may have been edited since. Tyler reviews the estimate line after an
//     un-award instead of us silently rewriting his numbers.
//   - Generated POs. A PO is a record; un-awarding doesn't delete it.
//   - projects/{id}.budget[trade]. The prior value is unknown (the award
//     overwrote it with a merge set), so we leave it for the GC to correct.
//
// Authorized: gc / admin only.

import type { Express } from 'express';
import * as admin from 'firebase-admin';

interface UnawardPayload {
  bidId: string;
  projectId: string;
  bidRequestId?: string;
}

const APPROVER_ROLES = new Set(['gc', 'admin']);

export function registerUnawardBidRoute(
  app: Express,
  db: admin.firestore.Firestore,
) {
  // POST /api/bids/unaward
  app.post('/api/bids/unaward', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Sign in required' });
      }
      const decoded = await admin.auth().verifyIdToken(authHeader.substring(7));
      const reviewerUid = decoded.uid;

      const reviewerSnap = await db.collection('users').doc(reviewerUid).get();
      const reviewerRole = reviewerSnap.exists
        ? (reviewerSnap.data() as any).role
        : null;
      if (!reviewerRole || !APPROVER_ROLES.has(String(reviewerRole))) {
        return res.status(403).json({ error: 'Only an admin or GC can un-award a bid' });
      }

      const data = (req.body || {}) as UnawardPayload;
      if (!data.bidId || !data.projectId) {
        return res.status(400).json({ error: 'Missing bidId or projectId' });
      }

      const bidRef = db.collection('bids').doc(data.bidId);
      const bidSnap = await bidRef.get();
      if (!bidSnap.exists) return res.status(404).json({ error: 'Bid not found' });
      const bid = bidSnap.data() as any;
      if (bid.status !== 'awarded') {
        return res.status(409).json({ error: 'Bid is not awarded — nothing to undo' });
      }
      if (bid.projectId && bid.projectId !== data.projectId) {
        return res.status(400).json({ error: 'Bid does not belong to this project' });
      }

      const del = admin.firestore.FieldValue.delete();
      const batch = db.batch();
      batch.update(bidRef, {
        status: 'received',
        awardedAt: del,
        awardedByUserId: del,
        complianceVerifiedAt: del,
        clientConfirmedAt: del,
        clientConfirmedBy: del,
        visibleToClient: false,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      if (data.bidRequestId) {
        const reqRef = db
          .collection('projects')
          .doc(data.projectId)
          .collection('bidRequests')
          .doc(data.bidRequestId);
        const reqSnap = await reqRef.get();
        if (reqSnap.exists) {
          batch.update(reqRef, {
            status: 'open',
            awardedBidId: del,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        }
      }
      await batch.commit();

      // Best-effort: remove the budget item the award created, but only if
      // it still points at this bid (it may have been edited since).
      try {
        const trade = String(bid.trade || '').trim();
        if (trade) {
          const itemRef = db
            .collection('projects')
            .doc(data.projectId)
            .collection('budgetItems')
            .doc(trade);
          const itemSnap = await itemRef.get();
          if (
            itemSnap.exists &&
            (itemSnap.data() as any)?.bidId === data.bidId &&
            (itemSnap.data() as any)?.source === 'bid_award'
          ) {
            await itemRef.delete();
          }
        }
      } catch (budgetErr) {
        console.warn('[unawardBid] budget cleanup failed (non-blocking):', budgetErr);
      }

      return res.json({ ok: true, bidId: data.bidId });
    } catch (e: any) {
      console.error('unaward bid error:', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });
}
