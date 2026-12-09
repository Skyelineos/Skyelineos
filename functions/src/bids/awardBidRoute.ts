// POST /api/bids/award
//
// Server-side bid award + compliance gate (D-016).
//
// Today the GC can press "Award" on any bid from the PortalBidsPanel
// AwardBidModal. Per D-016, this endpoint REQUIRES the winning sub to have
// all four compliance items on file BEFORE the award can land:
//   1. W-9 (users/{uid}.w9Filed === true)
//   2. Insurance current (users/{uid}.insuranceCurrent === true)
//   3. Signed Subcontractor Agreement (users/{uid}.agreementSigned === true)
//   4. Contractor license number (users/{uid}.contractorLicenseNumber non-empty)
//
// If any are missing → 400 with { error, missingItems: [...] } so the modal
// can show the GC exactly what's missing. If all present → the award lands
// atomically: bid status → awarded, parent bidRequest status → awarded,
// sub gets an in-app notification.
//
// Authorized: gc / projectManager / admin.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { fireTrigger } from '../notifications/fireTrigger';
import { generatePo } from './generatePoRoute';

interface AwardPayload {
  bidId: string;
  projectId: string;
  bidRequestId?: string;       // optional — parent bidRequest, if known
}

interface ComplianceCheckResult {
  ok: boolean;
  missingItems: string[];      // user-facing labels
  resolvedUid?: string;        // the sub's Firebase Auth UID if found
}

const STAFF_ROLES = new Set(['gc', 'admin', 'projectManager']);
// Who can finalize an award directly, and who can approve a PM's request.
// PMs deliberately excluded — their awards go through the approval queue.
const APPROVER_ROLES = new Set(['gc', 'admin']);

interface AwardResult {
  ok: boolean;
  awardedSubUid?: string | null;
  status?: number;        // HTTP status to return on failure
  error?: string;
  missingItems?: string[];
}

/**
 * Resolve a bid → the sub's users/{uid} doc.
 *
 * Order matters (SKY-003 round 4, P0-4): the FIRST key tried must be the
 * bid's OWNER, not its recorder. The old order tried submittedByUid
 * first — for a GC-recorded paper bid that is the GC, so the D-016
 * compliance check inspected the GC's profile instead of the vendor's
 * and could award a non-compliant sub (or block on the GC's paperwork).
 *
 *  1. subUserId — the one authoritative owner (P0-3).
 *  2. subId — the legacy owner field the portal form writes.
 *  3. subContactId → contacts/{id}.linkedUserId — paper bids whose
 *     vendor has a linked portal account but no subUserId on the bid.
 *  4. submittedByUid — LAST, and only when the submitter is themselves
 *     a sub. A portal bid's submittedByUid IS the sub, so this still
 *     resolves those; a paper bid's submittedByUid is the GC and must
 *     never be used as the vendor.
 */
async function resolveSubUserDoc(
  db: admin.firestore.Firestore,
  bid: any,
): Promise<admin.firestore.DocumentSnapshot | null> {
  // 1. subUserId — the authoritative owner.
  if (bid.subUserId) {
    const s = await db.collection('users').doc(bid.subUserId).get();
    if (s.exists) return s;
  }
  // 2. subId — the legacy owner field (portal form writes it).
  if (bid.subId) {
    const s = await db.collection('users').doc(bid.subId).get();
    if (s.exists) return s;
  }
  // 3. subContactId points at contacts/{id} which has linkedUserId.
  if (bid.subContactId) {
    const c = await db.collection('contacts').doc(bid.subContactId).get();
    if (c.exists) {
      const linkedUid = (c.data() as any)?.linkedUserId;
      if (linkedUid) {
        const s = await db.collection('users').doc(linkedUid).get();
        if (s.exists) return s;
      }
    }
  }
  // 4. submittedByUid — only when the submitter is a sub. Never the GC
  // who recorded a paper bid.
  if (bid.submittedByUid) {
    const s = await db.collection('users').doc(bid.submittedByUid).get();
    if (s.exists) {
      const role = (s.data() as any)?.role;
      if (role === 'sub' || role === 'subcontractor') return s;
    }
  }
  return null;
}

async function checkSubCompliance(
  db: admin.firestore.Firestore,
  bid: any,
): Promise<ComplianceCheckResult> {
  const userSnap = await resolveSubUserDoc(db, bid);
  if (!userSnap) {
    return {
      ok: false,
      missingItems: [
        'Sub portal account (sub hasn\'t signed up yet — they need a Skyeline portal login)',
      ],
    };
  }
  const u = userSnap.data() as any;
  // SKY-003 round 4 (P0-4): the resolved doc must actually BE a sub.
  // A bid crafted under the old hole could name a client, designer, or
  // GC as its owner; their W-9 / license fields must never satisfy
  // D-016. This also guards the staff role read: the award endpoint
  // trusts users/{uid}.role for the REVIEWER too, and that trust now
  // rests on the P0-1 field-level users rule (a client can no longer
  // promote themselves to gc in their own doc).
  if (u.role !== 'sub' && u.role !== 'subcontractor') {
    return {
      ok: false,
      missingItems: [
        'Sub portal account (the awarded vendor is not registered as a subcontractor)',
      ],
    };
  }
  const missing: string[] = [];
  if (!u.w9Filed) missing.push('W-9 tax form');
  if (!u.insuranceCurrent) {
    missing.push('Certificate of Insurance');
  } else if (u.insuranceExpiresAt) {
    // COI expiration hardening. The compliance upload route already mirrors
    // insuranceExpiresAt from contacts/{id}.compliance.coi.expiresAt at
    // ingest time. If today >= that date, the COI on file has lapsed and
    // the sub is functionally uninsured for this award. Same UX pattern as
    // "missing" — surface WHICH item and WHY so the GC knows the fix.
    const exp = new Date(String(u.insuranceExpiresAt));
    if (Number.isFinite(exp.getTime()) && exp.getTime() < Date.now()) {
      const isoDay = String(u.insuranceExpiresAt).slice(0, 10);
      missing.push(`Certificate of Insurance (expired ${isoDay})`);
    }
  }
  if (!u.agreementSigned) missing.push('Signed Subcontractor Agreement');
  if (!u.contractorLicenseNumber || !String(u.contractorLicenseNumber).trim()) {
    missing.push('Contractor license number');
  } else if (u.contractorLicenseExpiresAt) {
    // Same treatment for the contractor license when an expiration is on
    // file. Not every jurisdiction requires it, so we only enforce when the
    // date is present — silent no-op otherwise.
    const exp = new Date(String(u.contractorLicenseExpiresAt));
    if (Number.isFinite(exp.getTime()) && exp.getTime() < Date.now()) {
      const isoDay = String(u.contractorLicenseExpiresAt).slice(0, 10);
      missing.push(`Contractor license (expired ${isoDay})`);
    }
  }
  return {
    ok: missing.length === 0,
    missingItems: missing,
    resolvedUid: userSnap.id,
  };
}

/**
 * The binding award: compliance gate (D-016) → bid status `awarded`, parent
 * bidRequest `awarded`, sub notified. Used both by the direct GC/admin award
 * and by the admin approval of a PM's queued request.
 */
async function executeAward(
  db: admin.firestore.Firestore,
  data: AwardPayload,
  reviewerUid: string,
): Promise<AwardResult> {
  const bidRef = db.collection('bids').doc(data.bidId);
  const bidSnap = await bidRef.get();
  if (!bidSnap.exists) return { ok: false, status: 404, error: 'Bid not found' };
  const bid = bidSnap.data() as any;
  if (bid.status === 'awarded') return { ok: false, status: 409, error: 'Bid is already awarded' };

  const check = await checkSubCompliance(db, bid);
  if (!check.ok) {
    const subName = bid.subName || bid.subCompany || 'this subcontractor';
    return {
      ok: false,
      status: 400,
      error: `Can't award — ${subName} is missing: ${check.missingItems.join(', ')}.`,
      missingItems: check.missingItems,
    };
  }

  const batch = db.batch();
  batch.update(bidRef, {
    status: 'awarded',
    awardedAt: admin.firestore.FieldValue.serverTimestamp(),
    awardedByUserId: reviewerUid,
    complianceVerifiedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  if (data.bidRequestId) {
    const bidRequestRef = db
      .collection('projects')
      .doc(data.projectId)
      .collection('bidRequests')
      .doc(data.bidRequestId);
    batch.update(bidRequestRef, {
      status: 'awarded',
      awardedBidId: data.bidId,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
  await batch.commit();

  // Best-effort: notify the winning sub through the configurable engine.
  // Channels/templates for 'bid_awarded' (audience: sub) are admin-editable in
  // Settings → Notifications; defaults force SMS on this transactional event
  // (STOP/opt-out still honored).
  if (check.resolvedUid) {
    try {
      await fireTrigger({
        db,
        triggerKey: 'bid_awarded',
        recipientUserId: check.resolvedUid,
        audience: 'sub',
        projectId: data.projectId,
        variables: {
          projectName: bid.projectName || 'this project',
          trade: bid.trade || 'your trade',
          link: '/subcontractor-portal/bids',
          bidId: data.bidId,
        },
      });
    } catch (notifyErr) {
      console.warn('[awardBid] notification write failed (non-blocking):', notifyErr);
    }
  }

  // --- FIX 1: Reconcile estimate line item costs after award ---
  const awardedAmount = bid.totalAmount ?? bid.amount ?? 0;
  const trade: string = bid.trade || '';
  try {
    const estSnap = await db.collection('estimates')
      .where('projectId', '==', data.projectId)
      .where('status', '==', 'approved')
      .limit(1)
      .get();
    if (!estSnap.empty) {
      const estDoc = estSnap.docs[0];
      const estData = estDoc.data() as any;
      const lineItems: any[] = Array.isArray(estData.lineItems) ? [...estData.lineItems] : [];
      let updated = false;
      for (let i = 0; i < lineItems.length; i++) {
        const li = lineItems[i];
        if (trade && String(li.trade || '').toLowerCase() === trade.toLowerCase()) {
          lineItems[i] = {
            ...li,
            subCost: awardedAmount,
            awardedBidId: data.bidId,
            assignedSubIds: check.resolvedUid
              ? [...new Set([...(li.assignedSubIds || []), check.resolvedUid])]
              : (li.assignedSubIds || []),
          };
          updated = true;
        }
      }
      if (updated) {
        const totalSubCost = lineItems.reduce((sum: number, li: any) => sum + (Number(li.subCost) || 0), 0);
        await estDoc.ref.set({ lineItems, totalSubCost, updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      }
    }
  } catch (estErr) {
    console.warn('[awardBid] estimate reconciliation failed (non-blocking):', estErr);
  }

  // --- FIX 3: Sync project.budget and budgetItems subcollection ---
  try {
    const projectRef = db.collection('projects').doc(data.projectId);
    await projectRef.set(
      { budget: { [trade]: awardedAmount }, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true },
    );
    await db.collection('projects').doc(data.projectId)
      .collection('budgetItems').doc(trade || data.bidId).set({
        trade,
        budgetedCost: awardedAmount,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        source: 'bid_award',
        bidId: data.bidId,
      }, { merge: true });
  } catch (budgetErr) {
    console.warn('[awardBid] budget sync failed (non-blocking):', budgetErr);
  }

  // --- FIX 2: Generate Purchase Order ---
  try {
    await generatePo(db, {
      projectId: data.projectId,
      bidId: data.bidId,
      bid,
      awardedSubUid: check.resolvedUid || null,
    });
  } catch (poErr) {
    console.warn('[awardBid] PO generation failed (non-blocking):', poErr);
  }

  return { ok: true, awardedSubUid: check.resolvedUid || null };
}

export function registerAwardBidRoute(
  app: Express,
  db: admin.firestore.Firestore,
) {
  // POST /api/bids/award
  // GC/admin → award immediately. projectManager → queue an approval request
  // (an admin must approve before the sub is bound).
  app.post('/api/bids/award', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Sign in required' });
      }
      const decoded = await admin.auth().verifyIdToken(authHeader.substring(7));
      const reviewerUid = decoded.uid;

      const reviewerSnap = await db.collection('users').doc(reviewerUid).get();
      const reviewerData = reviewerSnap.exists ? (reviewerSnap.data() as any) : null;
      const reviewerRole = reviewerData?.role;
      if (!reviewerRole || !STAFF_ROLES.has(String(reviewerRole))) {
        return res.status(403).json({ error: 'Only Skyeline staff can award bids' });
      }

      const data = (req.body || {}) as AwardPayload;
      if (!data.bidId || !data.projectId) {
        return res.status(400).json({ error: 'Missing bidId or projectId' });
      }

      // Project Manager: queue an approval request instead of awarding.
      if (String(reviewerRole) === 'projectManager') {
        const bidSnap = await db.collection('bids').doc(data.bidId).get();
        if (!bidSnap.exists) return res.status(404).json({ error: 'Bid not found' });
        const bid = bidSnap.data() as any;
        if (bid.status === 'awarded') return res.status(409).json({ error: 'Bid is already awarded' });

        // Don't queue duplicates for the same bid.
        const dupe = await db.collection('pendingSubAssignments')
          .where('bidId', '==', data.bidId)
          .where('status', '==', 'pending')
          .limit(1)
          .get();
        if (!dupe.empty) {
          return res.json({ pendingApproval: true, requestId: dupe.docs[0].id, duplicate: true });
        }

        const reqRef = await db.collection('pendingSubAssignments').add({
          bidId: data.bidId,
          projectId: data.projectId,
          bidRequestId: data.bidRequestId || null,
          projectName: bid.projectName || '',
          subName: bid.subName || '',
          subCompany: bid.subCompany || '',
          trade: bid.trade || '',
          amount: bid.totalAmount ?? null,
          requestedByUid: reviewerUid,
          requestedByName: reviewerData?.name || decoded.email || 'Project Manager',
          status: 'pending',
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        return res.json({ pendingApproval: true, requestId: reqRef.id });
      }

      // GC / admin: award now.
      const result = await executeAward(db, data, reviewerUid);
      if (!result.ok) {
        return res.status(result.status || 500).json({ error: result.error, missingItems: result.missingItems });
      }
      return res.json({ ok: true, bidId: data.bidId, awardedSubUid: result.awardedSubUid });
    } catch (e: any) {
      console.error('award bid error:', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });

  // POST /api/pending-sub-assignments/:id/approve — admin/GC approves a PM's
  // queued sub assignment; the award executes (compliance gate still applies).
  app.post('/api/pending-sub-assignments/:id/approve', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Sign in required' });
      }
      const decoded = await admin.auth().verifyIdToken(authHeader.substring(7));
      const approverUid = decoded.uid;
      const approverSnap = await db.collection('users').doc(approverUid).get();
      const approverRole = approverSnap.exists ? (approverSnap.data() as any).role : null;
      if (!approverRole || !APPROVER_ROLES.has(String(approverRole))) {
        return res.status(403).json({ error: 'Only an admin can approve sub assignments' });
      }

      const reqRef = db.collection('pendingSubAssignments').doc(req.params.id);
      const reqSnap = await reqRef.get();
      if (!reqSnap.exists) return res.status(404).json({ error: 'Request not found' });
      const reqData = reqSnap.data() as any;
      if (reqData.status !== 'pending') {
        return res.status(409).json({ error: `Request already ${reqData.status}` });
      }

      const result = await executeAward(
        db,
        { bidId: reqData.bidId, projectId: reqData.projectId, bidRequestId: reqData.bidRequestId || undefined },
        approverUid,
      );
      if (!result.ok) {
        // Surface the failure (e.g. compliance) but leave the request pending so
        // it can be retried once the sub is compliant.
        return res.status(result.status || 500).json({ error: result.error, missingItems: result.missingItems });
      }

      await reqRef.update({
        status: 'approved',
        resolvedByUid: approverUid,
        resolvedAt: admin.firestore.FieldValue.serverTimestamp(),
        awardedSubUid: result.awardedSubUid,
      });
      return res.json({ ok: true, awardedSubUid: result.awardedSubUid });
    } catch (e: any) {
      console.error('approve sub assignment error:', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });

  // POST /api/pending-sub-assignments/:id/deny — admin/GC rejects the request.
  app.post('/api/pending-sub-assignments/:id/deny', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Sign in required' });
      }
      const decoded = await admin.auth().verifyIdToken(authHeader.substring(7));
      const approverUid = decoded.uid;
      const approverSnap = await db.collection('users').doc(approverUid).get();
      const approverRole = approverSnap.exists ? (approverSnap.data() as any).role : null;
      if (!approverRole || !APPROVER_ROLES.has(String(approverRole))) {
        return res.status(403).json({ error: 'Only an admin can deny sub assignments' });
      }

      const reqRef = db.collection('pendingSubAssignments').doc(req.params.id);
      const reqSnap = await reqRef.get();
      if (!reqSnap.exists) return res.status(404).json({ error: 'Request not found' });
      if ((reqSnap.data() as any).status !== 'pending') {
        return res.status(409).json({ error: 'Request already resolved' });
      }

      await reqRef.update({
        status: 'denied',
        resolvedByUid: approverUid,
        resolvedAt: admin.firestore.FieldValue.serverTimestamp(),
        denyReason: (req.body || {}).reason || null,
      });
      return res.json({ ok: true });
    } catch (e: any) {
      console.error('deny sub assignment error:', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });
}
