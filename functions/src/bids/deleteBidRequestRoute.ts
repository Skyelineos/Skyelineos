// POST /api/bid-requests/delete
//
// Staff-side endpoint to delete a single bidRequest (a tile in the GC's
// "Open Packages" view). Cascades:
//   1. Deletes every bidInviteTokens/{token} doc for vendors in this request
//   2. Deletes the bidRequest doc itself
//   3. If the parent bidPackages/{id} doc has no other child bidRequests
//      after this deletion, removes it too (so stale packages don't linger)
//
// Authorized: admin/gc on any project; projectManager only on
// projects they are assigned to (assignedUserIds). Everyone else
// (client, sub, designer, missing profile) is refused — see
// staffProjectAccess in ./pmAssignment (SKY-003 round 14 follow-up;
// previously any projectManager could delete on any project).

import type { Express } from 'express';
import { requestedOrgIdFromReq } from '../lib/tenantAuth';
import * as admin from 'firebase-admin';
import { isSessionAfterCutoff } from '../middleware/authMiddleware';
import { isBidsWriteSuspended, BIDS_SUSPENDED_MESSAGE } from '../lib/maintenance';
import { staffProjectAccess } from './pmAssignment';

interface DeletePayload {
  projectId: string;
  bidRequestId: string;
}

export function registerDeleteBidRequestRoute(
  app: Express,
  db: admin.firestore.Firestore,
) {
  app.post('/api/bid-requests/delete', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Sign in required' });
      }
      const decoded = await admin.auth().verifyIdToken(authHeader.substring(7));
      // SKY-003 round 9 (Issue 2): enforce the emergency session cutoff
      // inside this handler too — it verifies its own token, so it must
      // not depend on the global /api middleware having run first. A
      // pre-cutoff session is rejected with 401 before any role check
      // or write.
      if (!isSessionAfterCutoff(decoded)) {
        return res.status(401).json({ error: 'Session expired — please sign in again' });
      }
      const uid = decoded.uid;

      // SKY-003 round 13 (Fix 4): production write suspension — see
      // submitBidRoute.ts. 503 before any write while the flag is on.
      if (await isBidsWriteSuspended(db)) {
        return res.status(503).json({ error: BIDS_SUSPENDED_MESSAGE });
      }

      const data = (req.body || {}) as DeletePayload;
      if (!data.projectId || !data.bidRequestId) {
        return res.status(400).json({ error: 'Missing projectId or bidRequestId' });
      }

      // SKY-003 round 14 follow-up (Claude round-14 verification):
      // assignment-scope the staff gate, mirroring the send route
      // (round 14 Fix 5). Previously any projectManager could
      // delete bid requests (and their invite tokens) on ANY
      // project, assigned or not, while submit / record-manual /
      // award / send all scope PMs to assigned projects. admin/gc
      // anywhere; projectManager only when assignedUserIds contains
      // their uid; everyone else (client, sub, designer — no
      // designer flow calls delete — missing profile) is refused.
      // Checked after payload validation (the projectId is needed)
      // and before the request is loaded or anything is deleted, so
      // an unassigned PM cannot even probe request existence.
      const deleterAccess = await staffProjectAccess(db, uid, data.projectId, { requestedOrgId: requestedOrgIdFromReq(req) });
      if (!deleterAccess.allowed) {
        return res.status(403).json({ error: 'Only staff assigned to this project can delete bid requests' });
      }

      const reqRef = db
        .collection('projects')
        .doc(data.projectId)
        .collection('bidRequests')
        .doc(data.bidRequestId);
      const reqSnap = await reqRef.get();
      if (!reqSnap.exists) {
        return res.status(404).json({ error: 'Bid request not found' });
      }
      const reqData = reqSnap.data() as any;

      // SKY-003 round 13 (Fix 6): invite tokens are no longer stored
      // on the bidRequest's vendors[] rows, so the cleanup cannot read
      // them from the doc. Query the root-level lookup collection by
      // bidRequestId instead — this also catches tokens minted by the
      // dispatch route, which the old vendors[]-based cleanup missed
      // whenever the row had lost its token (e.g. after the migration
      // rebuilds vendors[] without tokens).
      // SKY-003 round 14 (Fix 3, ChatGPT thirteenth review P2): the
      // query is PROJECT-scoped too. A request document id is unique
      // only within its project — querying by bidRequestId alone let
      // deleting a request in one project delete another project's
      // tokens for a same-id request, killing live invitation links
      // on an unrelated job.
      const tokenSnap = await db.collection('bidInviteTokens')
        .where('projectId', '==', data.projectId)
        .where('bidRequestId', '==', data.bidRequestId)
        .get();
      const tokensToDelete = tokenSnap.docs.map((d) => d.id);

      // Batch the deletes (single atomic write).
      const batch = db.batch();
      for (const token of tokensToDelete) {
        batch.delete(db.collection('bidInviteTokens').doc(token));
      }
      batch.delete(reqRef);
      await batch.commit();

      // Orphan-check: if this bidRequest had a parent bidPackage, check
      // whether any sibling bidRequests still reference it. If not, delete
      // the parent so the Bid Packages view doesn't show empty package shells.
      let parentPackageDeleted = false;
      const bidPackageId: string | undefined = reqData.bidPackageId;
      if (bidPackageId) {
        const siblings = await db
          .collection('projects')
          .doc(data.projectId)
          .collection('bidRequests')
          .where('bidPackageId', '==', bidPackageId)
          .limit(1)
          .get();
        if (siblings.empty) {
          await db
            .collection('projects')
            .doc(data.projectId)
            .collection('bidPackages')
            .doc(bidPackageId)
            .delete();
          parentPackageDeleted = true;
        }
      }

      return res.json({
        ok: true,
        deletedBidRequestId: data.bidRequestId,
        deletedTokens: tokensToDelete.length,
        parentPackageDeleted,
      });
    } catch (e: any) {
      console.error('delete bid request error:', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });
}
