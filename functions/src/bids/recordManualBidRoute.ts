/**
 * POST /api/bids/record-manual — server-side manual bid recording
 * (SKY-003 round 11, Fix 1, ChatGPT tenth review).
 *
 * Tyler often receives sub quotes via email (PDF attachment) instead of
 * through the magic-link bid portal. RecordManualBidModal used to write
 * the bid DIRECTLY (addDoc with ownerDisputed: false) and flip the
 * vendor row with a client-side read-modify-write. That direct path had
 * the tenth review's C1 weakness: pair consistency is not proof of
 * ownership — a vendor row's linkedUserId may be an unproven legacy
 * stamp (a contact of sub A incorrectly linked to sub B with linkedVia
 * missing/untrusted), and stamping the bid undisputed exposed A's
 * pricing to B through the sub read rule. The modal now calls this
 * endpoint, which validates ownership provenance server-side (the same
 * proof submitBidRoute uses for staff submissions) and stamps
 * ownerDisputed accordingly — one implementation of the rule, not two.
 *
 * Flow: auth + session cutoff + staff role gate (gc/admin anywhere; PM
 * only on an assigned project, mirroring the rules create branch) →
 * load the bid request (project comes from the request itself) → find
 * the vendor row (by vendorIndex, else contactId, then email, then
 * name — the modal's matching order) → verify the row's provenance →
 * create the bid (status 'pending_review', submissionMethod 'manual')
 * and flip the vendor row in ONE batch → return { bidId,
 * ownerDisputed } so the modal can tell the GC when a bid was held as
 * disputed. The modal keeps the attachment upload client-side
 * (Storage) and finalizes via direct updateDoc (status 'received' +
 * attachment) — the GC update branch allows it.
 *
 * The stamp: no resolved row → ownerDisputed true (labels only,
 * staff-only until reconciled, mirroring the submit route's staff
 * paper-trail). Resolved row naming an owner → false ONLY when the
 * backing contact doc proves the pair (linkedUserId == the row uid
 * AND linkedVia trusted); otherwise true. Resolved row naming no
 * owner (linkedUserId empty) → false (nobody to expose).
 *
 * Validation mirrors the submit route: a flat total must be a finite
 * positive number (the client cannot smuggle a negative/zero total
 * through the Admin SDK write), and a client-supplied ownerDisputed
 * is never read — the server computes the stamp.
 */
import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { isSessionAfterCutoff } from '../middleware/authMiddleware';
import { isPmAssignedToProject } from './pmAssignment';

const STAFF_ROLES = new Set(['admin', 'gc', 'projectManager']);
// Same trusted set as submitBidRoute / awardBidRoute / the migration.
const TRUSTED_LINKED_VIA = new Set(['verified_email', 'invite', 'staff', 'staff_approved']);

async function getCallerRole(db: admin.firestore.Firestore, uid: string): Promise<string> {
  try {
    const snap = await db.collection('users').doc(uid).get();
    if (!snap.exists) return '';
    return String((snap.data() as any)?.role ?? '');
  } catch {
    return '';
  }
}

interface ManualBidVendor {
  subContactId?: string;
  linkedUserId?: string;
  vendorName?: string;
  email?: string;
  phone?: string;
}

interface RecordManualBidBody {
  bidRequestId?: string;
  projectId?: string;
  projectName?: string;
  trade?: string;
  vendorIndex?: number;
  vendor?: ManualBidVendor;
  totalAmount?: number;
  notes?: string;
  inclusions?: string;
  exclusions?: string;
}

export function registerRecordManualBidRoute(app: Express, db: admin.firestore.Firestore): void {
  app.post('/api/bids/record-manual', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Sign in required' });
      }
      const decoded = await admin.auth().verifyIdToken(authHeader.substring(7));
      // Same self-verifying cutoff as the other bid routes (round 9,
      // Issue 2): this handler verifies its own token, so it must not
      // depend on the global /api middleware having run first.
      if (!isSessionAfterCutoff(decoded)) {
        return res.status(401).json({ error: 'Session expired — please sign in again' });
      }
      const callerUid = decoded.uid;

      // Staff-only: the manual modal runs as the GC user. A sub, client,
      // or designer gets 403 even if they name a vendor row — recording
      // a bid on someone else's behalf is a staff action.
      const callerRole = await getCallerRole(db, callerUid);
      if (!STAFF_ROLES.has(callerRole)) {
        return res.status(403).json({ error: 'Only staff can record a manual bid' });
      }

      const body = (req.body || {}) as RecordManualBidBody;
      if (!body.bidRequestId || !body.projectId) {
        return res.status(400).json({ error: 'Missing bidRequestId or projectId' });
      }
      const total = body.totalAmount;
      if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) {
        return res.status(400).json({ error: 'Bid totalAmount must be a positive number' });
      }
      const vendor = body.vendor || {};

      const bidRequestRef = db
        .collection('projects').doc(body.projectId)
        .collection('bidRequests').doc(body.bidRequestId);
      const bidRequestSnap = await bidRequestRef.get();
      if (!bidRequestSnap.exists) {
        return res.status(404).json({ error: 'Bid request not found' });
      }
      const br = bidRequestSnap.data() as any;

      // The request's project comes from the REQUEST ITSELF, never the
      // caller's claim (round 9, Issue 1).
      const requestProjectId =
        typeof br.projectId === 'string' && br.projectId !== '' ? br.projectId : body.projectId;
      if (
        typeof br.projectId === 'string' && br.projectId !== ''
        && br.projectId !== body.projectId
      ) {
        return res.status(400).json({ error: 'Bid request project mismatch' });
      }

      // PMs may record only on a project they are assigned to
      // (round 9, Issue 1); GC/admin keep company-wide access.
      if (callerRole === 'projectManager') {
        const assigned = await isPmAssignedToProject(db, requestProjectId, callerUid);
        if (!assigned) {
          return res.status(403).json({ error: 'You are not assigned to this project' });
        }
      }

      const vendors: any[] = Array.isArray(br.vendors) ? [...br.vendors] : [];

      // Find the vendor row — the modal's matching order (contactId,
      // then email, then name), plus an explicit vendorIndex when the
      // caller knows it. No match is not an error: the bid is recorded
      // with the supplied identifiers as labels and stamped disputed
      // (the staff paper-trail shape), exactly like the submit route.
      let idx = -1;
      if (typeof body.vendorIndex === 'number' && Number.isInteger(body.vendorIndex)
        && body.vendorIndex >= 0 && body.vendorIndex < vendors.length) {
        idx = body.vendorIndex;
      } else {
        const targetContactId = typeof vendor.subContactId === 'string' ? vendor.subContactId : '';
        const targetEmail = typeof vendor.email === 'string' ? vendor.email.toLowerCase().trim() : '';
        const targetName = typeof vendor.vendorName === 'string' ? vendor.vendorName.toLowerCase().trim() : '';
        if (targetContactId) {
          idx = vendors.findIndex((v) => v && v.contactId === targetContactId);
        }
        if (idx < 0 && targetEmail) {
          idx = vendors.findIndex((v) => typeof v?.email === 'string' && v.email.toLowerCase().trim() === targetEmail);
        }
        if (idx < 0 && targetName) {
          idx = vendors.findIndex((v) => typeof v?.vendorName === 'string' && v.vendorName.toLowerCase().trim() === targetName);
        }
      }

      // Ownership provenance (round 11, Fix 1): the same proof the
      // submit route applies to staff submissions. A resolved row
      // naming an owner stamps undisputed ONLY when the backing
      // contact doc proves the pair; an unproven owner stays disputed.
      let ownerDisputed = idx < 0;
      let rowContactId = '';
      let rowLinkedUid = '';
      if (idx >= 0) {
        const row = vendors[idx];
        rowContactId = typeof row.contactId === 'string' ? row.contactId : '';
        rowLinkedUid = typeof row.linkedUserId === 'string' ? row.linkedUserId : '';
        if (rowLinkedUid !== '') {
          let proven = false;
          if (rowContactId !== '') {
            const contactSnap = await db.collection('contacts').doc(rowContactId).get();
            const contactData = contactSnap.exists ? (contactSnap.data() as any) : null;
            proven = !!contactData
              && contactData.linkedUserId === rowLinkedUid
              && TRUSTED_LINKED_VIA.has(typeof contactData.linkedVia === 'string' ? contactData.linkedVia : '');
          }
          ownerDisputed = !proven;
        } else {
          ownerDisputed = false;
        }
      }

      // Canonicalize ownership from the resolved row (round 4, P0-2):
      // the row is the invitation; the payload's identifiers are
      // resolution hints only. With no row, the supplied identifiers
      // stand as labels (staff paper-trail) and the dispute marker
      // keeps the bid staff-only.
      const subUserId = idx >= 0 ? rowLinkedUid : (typeof vendor.linkedUserId === 'string' ? vendor.linkedUserId : '');
      const subContactId = idx >= 0
        ? rowContactId
        : (typeof vendor.subContactId === 'string' ? vendor.subContactId : '');

      // The caller's display name for the submittedBy stamp
      // (best-effort; the uid is the authoritative stamp).
      let callerName = '';
      try {
        const callerSnap = await db.collection('users').doc(callerUid).get();
        if (callerSnap.exists) callerName = String((callerSnap.data() as any)?.name ?? '');
      } catch {
        callerName = '';
      }

      const bidRef = db.collection('bids').doc();
      const bidPayload: Record<string, any> = {
        bidRequestId: body.bidRequestId,
        projectId: body.projectId,
        projectName: typeof body.projectName === 'string' ? body.projectName : '',
        trade: typeof body.trade === 'string' ? body.trade : (br.trade || ''),
        subContactId,
        subUserId,
        subId: subUserId,
        ownerDisputed,
        subName: typeof vendor.vendorName === 'string' && vendor.vendorName !== '' ? vendor.vendorName : 'Unknown',
        subCompany: '',
        subEmail: typeof vendor.email === 'string' ? vendor.email : '',
        subPhone: typeof vendor.phone === 'string' ? vendor.phone : '',
        bidMode: 'pdfQuote',
        lineItems: [],
        subtotal: total,
        totalAmount: total,
        notes: typeof body.notes === 'string' ? body.notes : '',
        inclusions: typeof body.inclusions === 'string' ? body.inclusions : '',
        exclusions: typeof body.exclusions === 'string' ? body.exclusions : '',
        insurance: {},
        contractorLicense: {},
        agreementAcknowledged: false,
        visibleToClient: false,
        submittedViaPortal: true,
        submissionMethod: 'manual',
        submittedByUid: callerUid,
        submittedByName: callerName,
        recordedAt: admin.firestore.FieldValue.serverTimestamp(),
        submittedAt: admin.firestore.FieldValue.serverTimestamp(),
        status: 'pending_review',
      };

      const batch = db.batch();
      batch.set(bidRef, bidPayload);

      let allResponsesIn = false;
      if (idx >= 0) {
        vendors[idx] = {
          ...vendors[idx],
          bidStatus: 'submitted',
          bidResponseId: bidRef.id,
          respondedAt: admin.firestore.Timestamp.now(),
        };
        allResponsesIn = vendors.length > 0 && vendors.every((v) =>
          v && (v.bidStatus === 'submitted' || v.bidStatus === 'declined'),
        );
      }

      const brUpdate: Record<string, any> = {
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      if (idx >= 0) brUpdate.vendors = vendors;
      if (allResponsesIn) brUpdate.allResponsesIn = true;
      batch.update(bidRequestRef, brUpdate);

      await batch.commit();

      return res.json({
        ok: true,
        bidId: bidRef.id,
        ownerDisputed,
      });
    } catch (e: any) {
      console.error('[recordManualBidRoute] error:', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });
}
