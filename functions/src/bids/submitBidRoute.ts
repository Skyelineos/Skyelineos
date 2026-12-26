// POST /api/bids/submit
//
// Server-side bid submission that closes the loop between a magic-link
// invite (projects/{p}/bidRequests/{r}.vendors[i]) and the top-level
// `bids` collection a sub writes from the portal.
//
// Previously the sub portal wrote to `bids` directly with `addDoc`, but the
// parent bidRequest's vendor record was NEVER updated — so Tyler's bid
// dashboard kept showing every vendor as "pending" even after they
// submitted. That's the loop break.
//
// This route writes both sides atomically:
//   1. Creates `bids/{bidId}` with the submission payload
//   2. Flips vendors[i].bidStatus → 'submitted' and stamps bidResponseId
//   3. If every vendor on the request is now 'submitted' or 'declined',
//      flags bidRequest.allResponsesIn = true so the UI can offer a
//      one-click "Analyze bids" action.
//
// Auth: Bearer Firebase ID token. The submitting user can be any signed-in
// sub — the bidRequestId + vendor email/uid identify which vendor row to
// flip. Staff (gc/admin/projectManager) can also submit on a sub's behalf
// (rare; lets us paper-trail an offline phone bid).

import type { Express } from 'express';
import { effectiveRole } from '../middleware/authMiddleware';
import * as admin from 'firebase-admin';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { isSessionAfterCutoff } from '../middleware/authMiddleware';
import { fireTrigger } from '../notifications/fireTrigger';
import { computeBidPricing } from './bidPricing';
import { isPmAssignedToProject } from './pmAssignment';
import { vendorRowIdentifiesSub } from './vendorIdentity';
import type { VendorIdentity } from './vendorIdentity';
import { reResolveVendorRow, assertBidRequestOpen, planSupersedePriorBid } from './vendorTx';
import { isBidsWriteSuspended, BIDS_SUSPENDED_MESSAGE } from '../lib/maintenance';
import { resolveOrgIdForWrite } from '../lib/tenantAuth';

interface SubmitBidPayload {
  bidRequestId: string;
  projectId: string;
  // The actual bid payload — passthrough into `bids/{id}`. Keys mirror what
  // SubBidSubmissionForm already builds so we don't double-validate fields
  // the UI just rendered. Server adds bidRequestId/projectId/timestamps.
  bid: Record<string, any>;
  // Optional: if the caller already knows the vendor row to flip (vendorIndex
  // from the magic-link token resolution), pass it. Otherwise we resolve by
  // matching submittedByUid → linkedUserId, then email, then the caller's
  // securely verified contact ids (SKY-003 round 5, Finding 4). The
  // payload's subContactId is NOT a resolution hint — the real portal
  // payload sets it to the caller's Firebase UID, which is not a contact
  // id at all.
  vendorIndex?: number;
}

function pickVendorIndex(
  vendors: any[],
  hint: { vendorIndex?: number; uid?: string; email?: string; contactIds?: string[] },
): number {
  if (typeof hint.vendorIndex === 'number' && vendors[hint.vendorIndex]) {
    return hint.vendorIndex;
  }
  // SKY-003 round 10 (D1): row resolution uses the ONE shared vendor
  // identity resolver (vendorIdentity.ts) — the same precedence the
  // award route enforces. A populated linkedUserId is authoritative:
  // a row whose uid names another sub is never resolved through its
  // email, even when the email matches the caller.
  // SKY-003 round-6 follow-up (Claude P2a gap): the uid arm matches
  // ONLY when the row's contactId is one of the caller's TRUSTED
  // contact associations (hint.contactIds = callerContactIdList:
  // links with trusted linkedVia, or a verified-email match — see
  // callerContactIds). A row's linkedUserId is copied from
  // contacts/{id}.linkedUserId at invite time (SendBidPackageModal),
  // so a LEGACY link — sub A stamped on sub B's contact before round 5
  // closed manual claiming, with no linkedVia — propagates onto every
  // new bid request for B's contact. A bare linkedUserId stamp is NOT
  // proof of vendor identity: without a trusted backing link the uid
  // arm must not match. A row with no contactId fails closed. Staff
  // callers carry an empty trusted list (they resolve by vendorIndex —
  // the documented paper-trail path — or their own verified email);
  // the uid arm never matches for them, which is fine.
  // SKY-003 round 5 (Finding 4): the vendor row is resolved through the
  // caller's SECURELY VERIFIED contact association — the contact ids the
  // server resolved from trusted links (verified email / invite / staff
  // approval; see callerContactIds). The payload's subContactId is NOT
  // consulted: the real portal payload sets it to the caller's Firebase
  // UID (SubBidSubmissionForm), which is not a contact id, and a
  // caller-supplied contact id is an unproven claim. This is what lets a
  // sub who registered with a different email than the GC's contact
  // record resolve their own row — through the verified association,
  // not through a payload field they control.
  const identity: VendorIdentity = {
    uid: hint.uid ?? '',
    verifiedEmail: (hint.email ?? '').toLowerCase().trim(),
    trustedContactIds: hint.contactIds ?? [],
  };
  return vendors.findIndex((v) => {
    if (!v || typeof v !== 'object') return false;
    const linkedUid = typeof v.linkedUserId === 'string' ? v.linkedUserId : '';
    const rowContactId = typeof v.contactId === 'string' ? v.contactId : '';
    // The uid arm needs contact proof (see the P2a note above); rows
    // with no linked UID carry no veto — the email/contact arms decide.
    const contactProvesUid = linkedUid !== ''
      ? (rowContactId !== '' ? (hint.contactIds ?? []).includes(rowContactId) : false)
      : undefined;
    return vendorRowIdentifiesSub(v, identity, { contactProvesUid });
  });
}

// Staff roles, mirroring functions/src/communications/staffAuth.ts
// (users/{uid}.role is the single source of truth). A missing user doc or
// an unreadable role is NOT staff — fail closed.
//
// SKY-003 round 4 (P0-2, ChatGPT third review): the caller's ROLE is now
// an explicit authorization input, not just the vendor-row match. Before
// this, any signed-in user whose email matched an invited vendor row
// could submit — a client or designer with a matching email passed the
// row check. Now non-staff callers must have role 'sub' (the stored role
// for subcontractors; 'subcontractor' accepted as a legacy spelling).
// The role read is trustworthy because round 4 P0-1 locks user-profile
// self-writes at the rules layer — a user can no longer promote
// themselves to 'sub' or staff.
const STAFF_ROLES = new Set(['admin', 'gc', 'projectManager']);
const SUB_ROLES = new Set(['sub', 'subcontractor']);
// SKY-003 round 11 (Fix 1): the trusted linkedVia values — the same set
// awardBidRoute.ts and the migration use. A contact's linkedUserId stamp
// is proof of vendor identity ONLY with one of these provenances.
const TRUSTED_LINKED_VIA = new Set(['verified_email', 'invite', 'staff', 'staff_approved']);

async function getCallerRole(db: admin.firestore.Firestore, uid: string): Promise<string> {
  try {
    const snap = await db.collection('users').doc(uid).get();
    if (!snap.exists) return '';
    return String(effectiveRole(snap.data()) ?? '');
  } catch {
    return '';
  }
}

// Contact ids linked to the caller — TRUSTED links only (SKY-003 round 5,
// Finding 3). A contacts.linkedUserId stamp is proof of vendor identity
// ONLY when its provenance is trusted: the link was created by a verified
// email match, a server-issued invite, or staff approval (linkedVia), or
// the contact's email matches the caller's VERIFIED email. An arbitrary
// stamp — e.g. sub A claiming sub B's contact — is ignored, so A cannot
// bid against B's invitation through a claimed contact. Fail closed (no
// contacts on error).
async function callerContactIds(
  db: admin.firestore.Firestore,
  uid: string,
  verifiedEmail: string,
): Promise<string[]> {
  try {
    const qs = await db.collection('contacts').where('linkedUserId', '==', uid).get();
    return qs.docs
      .filter((d) => {
        const c = d.data() as any;
        const via = String(c.linkedVia || '');
        if (TRUSTED_LINKED_VIA.has(via)) return true;
        if (verifiedEmail && typeof c.email === 'string'
          && c.email.toLowerCase().trim() === verifiedEmail) return true;
        return false;
      })
      .map((d) => d.id);
  } catch (e) {
    console.warn('[submitBidRoute] contacts lookup failed (fail-closed):', e);
    return [];
  }
}

export function registerSubmitBidRoute(app: Express, db: admin.firestore.Firestore): void {
  app.post('/api/bids/submit', async (req: any, res: any) => {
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
      const submitterUid = decoded.uid;
      const submitterEmail = (decoded.email || '').toLowerCase().trim();
      // The verified email, for the trusted-contact check below. An
      // unverified email proves nothing — it is passed as '' so the
      // email fallback in callerContactIds cannot match on it (SKY-003
      // round 5, Finding 2).
      const submitterVerifiedEmail = decoded.email_verified === true ? submitterEmail : '';

      // SKY-003 round 4 (P0-2): role gate FIRST, before the bid request
      // is even loaded (so a rejected caller learns nothing about
      // whether the request exists). Staff may submit on a sub's behalf;
      // anyone else must be a sub. A client or designer gets 403 even if
      // their email matches an invited vendor row — the row match below
      // is an invitation check, not a role check.
      const callerRole = await getCallerRole(db, submitterUid);
      const staffCaller = STAFF_ROLES.has(callerRole);
      const subCaller = SUB_ROLES.has(callerRole);
      if (!staffCaller && !subCaller) {
        return res.status(403).json({ error: 'Only subcontractors can submit bids' });
      }

      // SKY-003 round 13 (Fix 4): production write suspension.
      // While system/maintenance says bid writes are suspended (the
      // production migration window), reject with 503 before any
      // write. The Admin SDK bypasses Firestore rules, so the rules
      // layer cannot stop API writers — each route enforces the flag
      // itself. See functions/src/lib/maintenance.ts.
      if (await isBidsWriteSuspended(db)) {
        return res.status(503).json({ error: BIDS_SUSPENDED_MESSAGE });
      }

      const body = (req.body || {}) as SubmitBidPayload;
      if (!body.bidRequestId || !body.projectId || !body.bid) {
        return res.status(400).json({ error: 'Missing bidRequestId, projectId, or bid' });
      }

      const bidRequestRef = db
        .collection('projects').doc(body.projectId)
        .collection('bidRequests').doc(body.bidRequestId);
      const bidRequestSnap = await bidRequestRef.get();
      if (!bidRequestSnap.exists) {
        return res.status(404).json({ error: 'Bid request not found' });
      }
      const br = bidRequestSnap.data() as any;

      // SKY-003 round 9 (Issue 1, ChatGPT eighth review): the bid
      // request's project comes from the REQUEST ITSELF, never the
      // caller's claim. The doc stores projectId (sendBidRequestRoute
      // writes it); it must agree with the path it was loaded from —
      // a stored projectId naming a different project is corrupt data
      // and fails closed. A request predating the stored field falls
      // back to the path parent, which is equally authoritative
      // (the doc was fetched from that path).
      const requestProjectId =
        typeof br.projectId === 'string' && br.projectId !== '' ? br.projectId : body.projectId;
      if (
        typeof br.projectId === 'string' && br.projectId !== ''
        && br.projectId !== body.projectId
      ) {
        return res.status(400).json({ error: 'Bid request project mismatch' });
      }

      // SKY-003 round 9 (Issue 1): projectManager is in STAFF_ROLES,
      // so for staff callers the vendor-row authorization block below
      // is skipped — with no PM assignment check, a PM could
      // record/submit a bid against an UNASSIGNED project's
      // invitation. A PM may submit only on a project they are
      // assigned to (projects/{id}.assignedUserIds); GC/admin keep
      // company-wide access. This runs BEFORE any vendor-row
      // resolution or write, so a rejected PM submission changes
      // neither the bid nor the vendor record.
      if (callerRole === 'projectManager') {
        const assigned = await isPmAssignedToProject(db, requestProjectId, submitterUid);
        if (!assigned) {
          return res.status(403).json({ error: 'You are not assigned to this project' });
        }
      }
      const vendors: any[] = Array.isArray(br.vendors) ? [...br.vendors] : [];

      // Identify which vendor row this submission satisfies. The contact
      // ids are the caller's securely verified associations (round 5,
      // Finding 4) — fetched once here so resolution AND the authorization
      // check below use the same set. Staff callers don't need them
      // (they submit on a sub's behalf; the row auth is skipped for them).
      // SKY-003 round 6 (P2a, ChatGPT fifth review): the vendor-row
      // selection AND the authorization check below use the VERIFIED
      // email only. The old code passed the raw decoded email: an
      // unverified account registered with an invited vendor's email
      // could match that vendor's unlinked row (email is free-form on
      // registration — anyone can claim someone else's unregistered
      // address). With the verified email, an unverified caller matches
      // no row by email and must prove themselves through a trusted
      // contact association (linkedUserId / linkedVia) instead.
      const callerContactIdList = staffCaller
        ? []
        : await callerContactIds(db, submitterUid, submitterVerifiedEmail);
      const idx = pickVendorIndex(vendors, {
        vendorIndex: body.vendorIndex,
        uid: submitterUid,
        email: submitterVerifiedEmail,
        contactIds: callerContactIdList,
      });

      // AUTHORIZATION for the vendor row (SKY-003 round 2, tightened
      // round 3): the caller may only satisfy a vendor row that identifies
      // THEM. Caller-supplied vendorIndex and subContactId are RESOLUTION
      // hints only — they never authorize. Without this, sub A could pass
      // vendorIndex of sub B (or B's contactId) and flip B's row to
      // 'submitted' with A's bid attached. Staff may submit on a sub's
      // behalf (the documented paper-trail path). This runs BEFORE any
      // write, so a rejected submission changes neither the bid nor the
      // vendor record.
      //
      // Identity precedence (SKY-003 round 3, ChatGPT round-2 review
      // item A): the row identifies its sub three ways, in this order —
      // linkedUserId (strongest: the verified Firebase uid from the ID
      // token), email, then a TRUSTED linked contact doc (a sub who
      // signed up with a different email than the GC put on their
      // contact card, linked by verified email / invite / staff approval
      // — SKY-003 round 5, Finding 3: an arbitrary linkedUserId stamp
      // is NOT trusted). If linkedUserId is present it is AUTHORITATIVE:
      // an email match cannot override it. A row with linkedUserId
      // "sub-B" and email "sub-A@example.com" authorizes NEITHER A
      // (email) NOR anyone but B — the conflict is fail-closed. The old
      // OR match authorized A through the email.
      // (SKY-003 round 3, item B): the check is NOT skipped when no row
      // resolved (idx == -1). A non-staff caller with no vendor row is
      // rejected — the bid must satisfy a real invitation. Staff keep the
      // paper-trail path with an unresolved row (existing behavior).
      // (The role gate above already rejected clients/designers; this
      // block is the invitation check.)
      if (!staffCaller) {
        if (idx < 0) {
          return res.status(403).json({ error: 'No vendor invitation found for your account' });
        }
        const row = vendors[idx];
        // SKY-003 round 10 (D1): authorization uses the ONE shared
        // vendor identity resolver (vendorIdentity.ts) — the same
        // precedence the award route enforces. A populated linkedUserId
        // is authoritative: the row must name the submitter, and no
        // email/contact claim rescues a conflicting uid.
        // SKY-003 round-6 follow-up (Claude P2a gap): the linkedUserId
        // arm authorizes ONLY when the row's contactId is one of the
        // caller's trusted contact associations (callerContactIdList).
        // A legacy link with no linkedVia never lands in that list, so
        // it authorizes nothing here; a row with no contactId fails
        // closed. There is no fall-through to the email/contact arms
        // when a linkedUserId is present — the uid is authoritative
        // when present, and an unproven uid is a conflict, not a weaker
        // claim (round 3, item A).
        // SKY-003 round 6 (P2a): email authorization requires a
        // VERIFIED email. An unverified caller whose (unproven) email
        // matches the row is NOT authorized — they must resolve
        // through a trusted contact association instead.
        const rowLinked = typeof row.linkedUserId === 'string' ? row.linkedUserId : '';
        const rowContactId = typeof row.contactId === 'string' ? row.contactId : '';
        const contactProvesUid = rowLinked !== ''
          ? (rowContactId !== '' ? callerContactIdList.includes(rowContactId) : false)
          : undefined;
        const authorized = vendorRowIdentifiesSub(row, {
          uid: submitterUid,
          verifiedEmail: submitterVerifiedEmail,
          trustedContactIds: callerContactIdList,
        }, { contactProvesUid });
        if (!authorized) {
          return res.status(403).json({ error: 'You can only submit a bid for your own vendor invitation' });
        }
      }

      // Write the bid doc first so we can stamp its id on the vendor row.
      const bidRef = db.collection('bids').doc();
      const bidPayload: Record<string, any> = {
        ...body.bid,
        bidRequestId: body.bidRequestId,
        projectId: body.projectId,
        submittedByUid: submitterUid,
        submittedAt: FieldValue.serverTimestamp(),
        status: 'received',
      };
      // Don't let the caller override the security-relevant fields.
      // (status, bidRequestId, projectId, submittedByUid, submittedAt are
      // set above, after the spread, so a client value cannot survive.)
      delete bidPayload.awardedAt;
      delete bidPayload.awardedByUserId;
      delete bidPayload.complianceVerifiedAt;
      // SKY-003 (Dec 8, 2026): a submitted bid must never surface in the
      // client portal until staff award it (D-013). The direct-Firestore
      // create rule blocks status='awarded' but NOT visibleToClient, so a
      // direct API caller could submit with visibleToClient: true and put
      // raw sub pricing in front of the client. Strip it here; only the
      // award flow may set it (SKY-006b).
      delete bidPayload.visibleToClient;
      delete bidPayload.orgId; // tenancy: body orgId never trusted
      const bidOrgId = await resolveOrgIdForWrite(db as any, { projectId: requestProjectId });
      if (bidOrgId) bidPayload.orgId = bidOrgId;

      // Sanitize sub-attached takeoff measurements: cap count, enum type,
      // finite value, bounded strings. Anything else is dropped, never stored raw.
      if (Array.isArray(bidPayload.attachedMeasurements)) {
        bidPayload.attachedMeasurements = bidPayload.attachedMeasurements
          .slice(0, 200)
          .filter((m: any) => m && ['linear', 'area', 'count'].includes(m.type)
            && typeof m.value === 'number' && Number.isFinite(m.value)
            && m.value >= 0 && m.value <= 1e9)
          .map((m: any) => ({
            id: String(m.id || '').slice(0, 64) || `m-${Math.random().toString(36).slice(2, 10)}`,
            type: m.type,
            label: String(m.label || `${m.type} measurement`).slice(0, 200),
            value: Number(m.value),
            unit: String(m.unit || '').slice(0, 16),
            ...(m.takeoffId ? { takeoffId: String(m.takeoffId).slice(0, 64) } : {}),
            ...(m.planName ? { planName: String(m.planName).slice(0, 200) } : {}),
            ...(Number.isInteger(m.pageNumber) && m.pageNumber > 0 ? { pageNumber: m.pageNumber } : {}),
            ...(typeof m.scaleVerified === 'boolean' ? { scaleVerified: m.scaleVerified } : {}),
          }));
      } else {
        delete bidPayload.attachedMeasurements;
      }

      // SKY-003 round 4 (P0-2/P0-3): canonicalize ownership from the
      // RESOLVED vendor row — never trust the payload's ownership
      // identifiers. The row is the invitation the caller was
      // authorized against; the payload's subContactId/subUserId/subId
      // are resolution hints only. Without this, a sub could submit
      // against their own row while stamping another sub's contact id
      // on the stored bid, and that sub could then read/modify it
      // (ChatGPT third review, Finding 2). For a non-staff caller the
      // vendor IS the submitter; for a staff paper bid the vendor is
      // the row (the GC submitter is never the vendor). When no row
      // resolved (staff paper-trail only) the payload values stand —
      // staff are trusted and there is no row to canonicalize from.
      if (idx >= 0) {
        const row = vendors[idx];
        const rowContactId = typeof row.contactId === 'string' ? row.contactId : '';
        const rowLinkedUid = typeof row.linkedUserId === 'string' ? row.linkedUserId : '';
        if (!staffCaller) {
          bidPayload.subUserId = submitterUid;
          bidPayload.subId = submitterUid;
          bidPayload.subContactId = rowContactId !== '' ? rowContactId : submitterUid;
        } else {
          bidPayload.subUserId = rowLinkedUid;
          bidPayload.subId = rowLinkedUid;
          bidPayload.subContactId = rowContactId;
        }
      }

      // SKY-003 round 10 (ChatGPT ninth review, C1): server-controlled
      // ownership canonicalization. A staff paper bid whose vendor
      // could NOT be resolved to a trusted row (idx < 0) keeps the
      // supplied identifiers only as labels and is stamped
      // ownerDisputed: true — the sub read rule denies disputed bids,
      // so it can never be exposed to an arbitrary sub until staff
      // reconciles it and a later migration run clears the marker. A
      // resolved row stamps ownerDisputed: false explicitly (the
      // round-10 explicit-false model, Blocker 4). The stamp is
      // computed here, after the spread, so a client-supplied
      // ownerDisputed can never survive.
      // SKY-003 round 11 (Fix 1, ChatGPT tenth review): for a STAFF
      // submission a resolved row is NOT enough — the row's
      // linkedUserId may be an unproven legacy stamp (a contact of
      // sub A incorrectly linked to sub B with linkedVia missing or
      // untrusted). Stamping that bid undisputed would expose A's
      // pricing to B through the sub read rule. The backing contact
      // doc must prove the pair (linkedUserId == the row uid AND
      // linkedVia trusted) before the stamp is false; an unproven
      // owner stays disputed (staff-only until reconciled). A row
      // naming no owner (linkedUserId empty) has nobody to expose,
      // so it stamps false as before. Non-staff callers keep the
      // round-10 rule: a resolved row implies trusted provenance
      // (the uid arm requires a trusted contact; the email arm
      // requires a verified email), so idx >= 0 stamps false.
      // SKY-003 round 12 (Fix 5): for a STAFF submission the stamp
      // is NOT computed here from the pre-transaction contact read
      // — it is recomputed INSIDE the transaction from the FRESH
      // contact doc (see the tx body below). A link revoked between
      // this read and the commit must not leave an unproven owner
      // stamped undisputed. The value set here is provisional; the
      // transaction overwrites it for staff submissions with a
      // resolved row before writing the bid.
      let ownerDisputed = idx < 0;
      bidPayload.ownerDisputed = ownerDisputed;

      // Authoritative pricing recompute. For line-item bids we NEVER trust the
      // client's totalAmount — we recompute it from the persisted line items
      // and the sub's declared build-up (overhead/profit/tax), then store an
      // immutable snapshot. A tampered POST that inflates or deflates the total
      // is silently corrected here. pdfQuote bids have no line items, so their
      // flat totalAmount is left as submitted.
      if (bidPayload.bidMode === 'lineItems') {
        const lines = Array.isArray(bidPayload.lineItems) ? bidPayload.lineItems : [];
        const snapshot = computeBidPricing(lines, bidPayload.pricing || undefined);
        bidPayload.pricing = {
          markupPct: snapshot.markupPct,
          overheadPct: snapshot.overheadPct,
          taxPct: snapshot.taxPct,
        };
        bidPayload.pricingSnapshot = snapshot;
        bidPayload.subtotal = snapshot.baseSubtotal;
        bidPayload.taxAmount = snapshot.taxAmt;
        bidPayload.totalAmount = snapshot.total;
      }

      // SKY-003 round-7 follow-up (F2, Claude verification): a flat
      // (pdfQuote) bid's totalAmount was "left as submitted" with no
      // validation — a sub could submit totalAmount: -500 (or omit it)
      // via the API, and the Admin SDK write bypasses the rules. The
      // award gate blocks awarding it, so this is a data-integrity gap,
      // not a money-flow hole — but a negative bid would sit in the
      // leveling view. Reject a non-finite/non-positive flat total here,
      // before anything is written. (NaN arrives as null through JSON
      // and fails the typeof check; a direct caller passing NaN fails
      // isFinite. A missing total fails the same way.)
      if (bidPayload.bidMode !== 'lineItems') {
        const flatTotal = bidPayload.totalAmount;
        if (typeof flatTotal !== 'number' || !Number.isFinite(flatTotal) || flatTotal <= 0) {
          return res.status(400).json({ error: 'Bid totalAmount must be a positive number' });
        }
      }

      // SKY-003 round 11 (Fix 4 — submission serialization, ChatGPT
      // tenth review P2): the handler read the vendors array, flipped
      // vendors[idx], and wrote the WHOLE array back in a batch. Two
      // legitimate concurrent submissions read the same array and the
      // last writer overwrote the first's flip — a lost update (the
      // first sub's row stayed 'pending' even though their bid was
      // stored). The final read-modify-write now runs inside
      // db.runTransaction: the request is re-read, the vendor row is
      // re-resolved from the FRESH array with the same identity
      // inputs, and the flip lands on the row that identifies the
      // caller NOW. The re-picked row must still carry the same
      // identity fields as the row the submission was authorized
      // against — if the invitation changed mid-flight, the
      // transaction aborts with 409 and nothing is written (the
      // caller resubmits). Staff paper-trail submissions with no
      // resolved row keep the no-flip path. The bid doc and the
      // request update commit atomically, so the bid and its vendor
      // flip can never diverge. (Authorization itself stays outside
      // the transaction: it needs contact reads that a transaction
      // must not do. The transaction re-proves the row identity, so
      // a row that stopped identifying the caller cannot be flipped.)
      // SKY-003 round 12 (Fix 5): the re-resolution is the shared
      // vendorTx helper (same rule in the manual route), and the
      // transaction ALSO re-checks the contact proof the
      // authorization depended on — see the tx body.
      let txResult: { vendorIndex: number; allResponsesIn: boolean };
      try {
        txResult = await db.runTransaction(async (tx) => {
          const { request: txBr, vendors: freshVendors, idx: txIdx } = await reResolveVendorRow(
            tx,
            bidRequestRef,
            idx >= 0 ? vendors[idx] : null,
            (vs) => pickVendorIndex(vs, {
              vendorIndex: body.vendorIndex,
              uid: submitterUid,
              email: submitterVerifiedEmail,
              contactIds: callerContactIdList,
            }),
          );
          assertBidRequestOpen(txBr);
          const supersedePrior = txIdx >= 0
            ? await planSupersedePriorBid(tx, db, freshVendors[txIdx]?.bidResponseId, bidRef.id)
            : null;
          if (txIdx >= 0) {
            const freshRow = freshVendors[txIdx] || {};
            const rowLinkedUid = typeof freshRow.linkedUserId === 'string' ? freshRow.linkedUserId : '';
            const rowContactId = typeof freshRow.contactId === 'string' ? freshRow.contactId : '';
            if (!staffCaller) {
              // SKY-003 round 12 (Fix 5): recheck the CONTACT PROOF
              // inside the transaction, not merely the unchanged row
              // identifiers. The authorization depended on the
              // contact proof only when the row's contact was one of
              // the caller's trusted associations (the uid arm or the
              // contact arm); when it was, that contact must STILL
              // prove the submitter — a trusted link revoked
              // mid-flight (unlinked, re-linked to someone else, or
              // its email changed) aborts with 409 and the caller
              // resubmits. When the row was authorized by email alone
              // (its contact was never a trusted association), the
              // row-identity check above is the whole proof and there
              // is nothing to recheck.
              if (rowContactId !== '' && callerContactIdList.includes(rowContactId)) {
                let stillProven = false;
                try {
                  const cSnap = await tx.get(db.collection('contacts').doc(rowContactId));
                  if (cSnap.exists) {
                    const c = cSnap.data() as any;
                    const linkedOk = c?.linkedUserId === submitterUid;
                    const trustedVia = TRUSTED_LINKED_VIA.has(typeof c?.linkedVia === 'string' ? c.linkedVia : '');
                    const emailOk =
                      submitterVerifiedEmail !== '' &&
                      typeof c?.email === 'string' &&
                      c.email.toLowerCase().trim() === submitterVerifiedEmail;
                    stillProven = linkedOk && (trustedVia || emailOk);
                  }
                } catch { stillProven = false; }
                if (!stillProven) {
                  throw Object.assign(new Error('Your vendor invitation changed during submission — please resubmit.'), { status: 409 });
                }
              }
            } else {
              // SKY-003 round 12 (Fix 5): recompute the ownership
              // stamp from the FRESH contact doc — a link revoked
              // mid-flight must not leave an unproven owner stamped
              // undisputed. A contact that cannot be read is treated
              // as unproven (disputed, staff-only until reconciled),
              // never as proof.
              if (rowLinkedUid !== '') {
                let proven = false;
                if (rowContactId !== '') {
                  try {
                    const contactSnap = await tx.get(db.collection('contacts').doc(rowContactId));
                    const contactData = contactSnap.exists ? (contactSnap.data() as any) : null;
                    proven = !!contactData
                      && contactData.linkedUserId === rowLinkedUid
                      && TRUSTED_LINKED_VIA.has(typeof contactData.linkedVia === 'string' ? contactData.linkedVia : '');
                  } catch { proven = false; }
                }
                bidPayload.ownerDisputed = !proven;
              } else {
                bidPayload.ownerDisputed = false;
              }
            }
          }
          tx.set(bidRef, bidPayload);
          if (supersedePrior) supersedePrior();
          const brUpdate: Record<string, any> = {
            updatedAt: FieldValue.serverTimestamp(),
          };
          let allResponsesIn = false;
          if (txIdx >= 0) {
            freshVendors[txIdx] = {
              ...freshVendors[txIdx],
              bidStatus: 'submitted',
              bidResponseId: bidRef.id,
              respondedAt: Timestamp.now(),
            };
            // Check if every vendor has now responded (submitted or declined).
            // We treat 'expired' as still open (Tyler can re-invite) and
            // 'pending'/'viewed' as still open.
            allResponsesIn = freshVendors.length > 0 && freshVendors.every(v =>
              v && (v.bidStatus === 'submitted' || v.bidStatus === 'declined'),
            );
            brUpdate.vendors = freshVendors;
            if (allResponsesIn) brUpdate.allResponsesIn = true;
          }
          tx.update(bidRequestRef, brUpdate);
          return { vendorIndex: txIdx, allResponsesIn };
        });
      } catch (txErr: any) {
        // A re-validation abort carries its own status; a real
        // Firestore transaction failure (contention after retries)
        // surfaces as 409 so the caller can resubmit.
        const status = typeof txErr?.status === 'number' ? txErr.status : 409;
        return res.status(status).json({ error: txErr?.message || 'Submission could not be completed — please try again.' });
      }
      const allResponsesIn = txResult.allResponsesIn;
      const finalVendorIndex = txResult.vendorIndex;

      // Notify the GC who requested the bid (best-effort).
      try {
        const total = typeof bidPayload.totalAmount === 'number'
          ? bidPayload.totalAmount
          : 0;
        await fireTrigger({
          db,
          triggerKey: 'bid_received',
          recipientUserId: br.invitedByUserId,
          projectId: body.projectId,
          variables: {
            subName: bidPayload.subName || 'A subcontractor',
            trade: br.trade || bidPayload.trade || 'trade',
            total: total ? total.toLocaleString() : 'see bid',
            projectName: br.projectName || bidPayload.projectName || '',
            link: `/projects/${body.projectId}/bids`,
            bidRequestId: body.bidRequestId,
            allResponsesIn: allResponsesIn ? 'yes' : 'no',
          },
        });
      } catch (e) {
        console.warn('[submitBidRoute] fireTrigger failed (non-blocking):', e);
      }

      return res.json({
        ok: true,
        bidId: bidRef.id,
        vendorIndex: finalVendorIndex,
        allResponsesIn,
      });
    } catch (e: any) {
      console.error('[submitBidRoute] error:', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });
}
