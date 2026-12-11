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
 * and flip the vendor row in ONE TRANSACTION (round 12, Fix 5 — the
 * old batch used a vendors array read earlier, outside the batch, so
 * a manual recording could race a portal submission and lose the
 * other's flip) → return { bidId, ownerDisputed } so the modal can
 * tell the GC when a bid was held as disputed. The modal keeps the
 * attachment upload client-side (Storage) and finalizes via direct
 * updateDoc (status 'received' + attachment) — the GC update branch
 * allows it.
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
import { reResolveVendorRow } from './vendorTx';
import { isBidsWriteSuspended, BIDS_SUSPENDED_MESSAGE } from '../lib/maintenance';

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

export interface ManualRowInput {
  vendorIndex?: number;
  contactId?: string;
  email?: string;
  vendorName?: string;
}

/**
 * Find the vendor row — the modal's matching order (vendorIndex, then
 * contactId, then email, then name). Pure function of the vendors
 * array, so the pre-transaction resolution and the in-transaction
 * re-resolution use the SAME matching (SKY-003 round 12, Fix 5).
 * No match is not an error: -1 means the bid is recorded with the
 * supplied identifiers as labels and stamped disputed (the staff
 * paper-trail shape), exactly like the submit route.
 */
export function resolveManualRow(vendors: any[], input: ManualRowInput): number {
  if (typeof input.vendorIndex === 'number' && Number.isInteger(input.vendorIndex)
    && input.vendorIndex >= 0 && input.vendorIndex < vendors.length) {
    return input.vendorIndex;
  }
  const targetContactId = typeof input.contactId === 'string' ? input.contactId : '';
  const targetEmail = typeof input.email === 'string' ? input.email.toLowerCase().trim() : '';
  const targetName = typeof input.vendorName === 'string' ? input.vendorName.toLowerCase().trim() : '';
  let idx = -1;
  if (targetContactId) {
    idx = vendors.findIndex((v) => v && v.contactId === targetContactId);
  }
  if (idx < 0 && targetEmail) {
    idx = vendors.findIndex((v) => typeof v?.email === 'string' && v.email.toLowerCase().trim() === targetEmail);
  }
  if (idx < 0 && targetName) {
    idx = vendors.findIndex((v) => typeof v?.vendorName === 'string' && v.vendorName.toLowerCase().trim() === targetName);
  }
  return idx;
}

/**
 * Ownership provenance for a resolved row (round 11, Fix 1): the same
 * proof the submit route applies to staff submissions. A resolved row
 * naming an owner stamps undisputed ONLY when the backing contact doc
 * proves the pair (linkedUserId == the row uid AND linkedVia trusted);
 * otherwise disputed. A resolved row naming no owner (linkedUserId
 * empty) stamps false (nobody to expose). A contact that cannot be
 * read is treated as unproven, never as proof.
 *
 * SKY-003 round 12 (Fix 5): the contact is read through `getContact`
 * so the caller can pass the transaction reader — the provenance is
 * recomputed INSIDE the transaction from the FRESH contact doc, so a
 * link revoked between the pre-transaction read and the commit cannot
 * leave an unproven owner stamped undisputed.
 */
async function rowProven(
  getContact: (contactId: string) => Promise<{ exists: boolean; data: () => any }>,
  rowContactId: string,
  rowLinkedUid: string,
): Promise<boolean> {
  if (rowLinkedUid === '') return true;
  if (rowContactId === '') return false;
  try {
    const contactSnap = await getContact(rowContactId);
    const contactData = contactSnap.exists ? (contactSnap.data() as any) : null;
    return !!contactData
      && contactData.linkedUserId === rowLinkedUid
      && TRUSTED_LINKED_VIA.has(typeof contactData.linkedVia === 'string' ? contactData.linkedVia : '');
  } catch {
    return false;
  }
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

      // SKY-003 round 13 (Fix 4): production write suspension — see
      // submitBidRoute.ts. 503 before any write while the flag is on.
      if (await isBidsWriteSuspended(db)) {
        return res.status(503).json({ error: BIDS_SUSPENDED_MESSAGE });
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

      // Find the vendor row — the modal's matching order (vendorIndex,
      // then contactId, email, name). No match is not an error: the bid
      // is recorded with the supplied identifiers as labels and stamped
      // disputed (the staff paper-trail shape), exactly like the submit
      // route.
      const rowInput: ManualRowInput = {
        vendorIndex: body.vendorIndex,
        contactId: typeof vendor.subContactId === 'string' ? vendor.subContactId : '',
        email: typeof vendor.email === 'string' ? vendor.email : '',
        vendorName: typeof vendor.vendorName === 'string' ? vendor.vendorName : '',
      };
      const idx = resolveManualRow(vendors, rowInput);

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

      // SKY-003 round 12 (Fix 5 — serialization): the old code read
      // the vendors array, flipped vendors[idx], and wrote the bid +
      // the whole array back in a batch — using an array read EARLIER,
      // outside the batch. A manual recording could race a legitimate
      // portal submission (quotes routinely arrive both by email and
      // through the portal) and the last writer overwrote the other's
      // flip. The final read-modify-write now runs inside
      // db.runTransaction, the same pattern as the submit route: the
      // request is re-read, the row re-resolved from the FRESH array
      // with the same matching, the re-picked row must still be the
      // same invitation, and the ownership provenance is recomputed
      // from the FRESH contact doc — so a link revoked mid-flight
      // stamps the bid disputed instead of undisputed. The bid doc
      // and the vendor flip commit atomically, so they can never
      // diverge. A reassignment mid-flight aborts with 409 and
      // nothing is written.
      let txResult: { ownerDisputed: boolean };
      try {
        txResult = await db.runTransaction(async (tx) => {
          const { request: txBr, vendors: freshVendors, idx: txIdx } = await reResolveVendorRow(
            tx,
            bidRequestRef,
            idx >= 0 ? vendors[idx] : null,
            (vs) => resolveManualRow(vs, rowInput),
          );
          // Ownership provenance (round 11, Fix 1), recomputed
          // inside the transaction from the FRESH contact doc.
          let ownerDisputed = txIdx < 0;
          let rowContactId = '';
          let rowLinkedUid = '';
          if (txIdx >= 0) {
            const row = freshVendors[txIdx];
            rowContactId = typeof row.contactId === 'string' ? row.contactId : '';
            rowLinkedUid = typeof row.linkedUserId === 'string' ? row.linkedUserId : '';
            if (rowLinkedUid !== '') {
              const proven = await rowProven(
                (contactId) => tx.get(db.collection('contacts').doc(contactId)),
                rowContactId,
                rowLinkedUid,
              );
              ownerDisputed = !proven;
            } else {
              ownerDisputed = false;
            }
          }

          // Canonicalize ownership from the resolved row (round 4,
          // P0-2): the row is the invitation; the payload's
          // identifiers are resolution hints only. With no row, the
          // supplied identifiers stand as labels (staff paper-trail)
          // and the dispute marker keeps the bid staff-only.
          const subUserId = txIdx >= 0 ? rowLinkedUid : (typeof vendor.linkedUserId === 'string' ? vendor.linkedUserId : '');
          const subContactId = txIdx >= 0
            ? rowContactId
            : (typeof vendor.subContactId === 'string' ? vendor.subContactId : '');

          const bidPayload: Record<string, any> = {
            bidRequestId: body.bidRequestId,
            projectId: body.projectId,
            projectName: typeof body.projectName === 'string' ? body.projectName : '',
            trade: typeof body.trade === 'string' ? body.trade : (txBr.trade || ''),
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

          tx.set(bidRef, bidPayload);

          let allResponsesIn = false;
          if (txIdx >= 0) {
            freshVendors[txIdx] = {
              ...freshVendors[txIdx],
              bidStatus: 'submitted',
              bidResponseId: bidRef.id,
              respondedAt: admin.firestore.Timestamp.now(),
            };
            allResponsesIn = freshVendors.length > 0 && freshVendors.every((v) =>
              v && (v.bidStatus === 'submitted' || v.bidStatus === 'declined'),
            );
          }

          const brUpdate: Record<string, any> = {
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          };
          if (txIdx >= 0) brUpdate.vendors = freshVendors;
          if (allResponsesIn) brUpdate.allResponsesIn = true;
          tx.update(bidRequestRef, brUpdate);

          return { ownerDisputed };
        });
      } catch (txErr: any) {
        // A re-validation abort carries its own status; a real
        // Firestore transaction failure (contention after retries)
        // surfaces as 409 so the caller can retry.
        const status = typeof txErr?.status === 'number' ? txErr.status : 409;
        return res.status(status).json({ error: txErr?.message || 'Manual bid could not be recorded — please try again.' });
      }

      return res.json({
        ok: true,
        bidId: bidRef.id,
        ownerDisputed: txResult.ownerDisputed,
      });
    } catch (e: any) {
      console.error('[recordManualBidRoute] error:', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });
}
