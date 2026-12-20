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
import { effectiveRole } from '../middleware/authMiddleware';
import * as admin from 'firebase-admin';
import { Resend } from 'resend';
import { isSessionAfterCutoff } from '../middleware/authMiddleware';
import { fireTrigger } from '../notifications/fireTrigger';
import { generatePo } from './generatePoRoute';
import { isPmAssignedToProject } from './pmAssignment';
import { vendorRowIdentifiesSub } from './vendorIdentity';
import type { VendorIdentity } from './vendorIdentity';
import { isBidsWriteSuspended, BIDS_SUSPENDED_MESSAGE } from '../lib/maintenance';
import { resolveOrgIdForWrite } from '../lib/tenantAuth';

interface AwardPayload {
  bidId: string;
  projectId: string;
  // Optional — the caller's CLAIM about which bid request this bid
  // belongs to. It is checked against the bid's OWN bidRequestId and
  // never used directly (SKY-003 round 7, P1 D1): a mismatch fails,
  // and a bid with no bidRequestId of its own fails closed even when
  // the caller supplies one.
  bidRequestId?: string;
}

interface ComplianceCheckResult {
  ok: boolean;
  missingItems: string[];      // user-facing labels
  resolvedUid?: string;        // the sub's Firebase Auth UID if found
  // SKY-003 round 12 (Fix 3): the resolved sub's verified Auth email,
  // fetched once by checkSubCompliance. executeAward passes it back
  // into the in-transaction re-validation so the transaction never
  // calls Auth itself (see the cross-service note on
  // checkSubCompliance).
  verifiedAuthEmail?: string;
}

const STAFF_ROLES = new Set(['gc', 'admin', 'projectManager']);
// Who can finalize an award directly, and who can approve a PM's request.
// PMs deliberately excluded — their awards go through the approval queue.
const APPROVER_ROLES = new Set(['gc', 'admin']);

// SKY-003 round 8 (ChatGPT seventh review, Issue 2: award project
// scoping): a PM may request an award ONLY on a project they are
// assigned to — see isPmAssignedToProject in ./pmAssignment (shared
// with the bid-submission flow since round 9, Issue 1).
// SKY-003 round 6 (P3): the trusted contact-provenance values — the
// same set the Firestore rules (P2b), submitBidRoute (round 5), and the
// link routes stamp. A contact association counts as a claim about who
// owns the contact ONLY when linkedVia is one of these.
const TRUSTED_LINKED_VIA = new Set(['verified_email', 'invite', 'staff', 'staff_approved']);

interface AwardResult {
  ok: boolean;
  awardedSubUid?: string | null;
  status?: number;        // HTTP status to return on failure
  error?: string;
  missingItems?: string[];
  // Selected — pending paperwork (Tyler rule Dec 16, 2026): paperwork
  // is asked ONLY from the selected winner. When the only blockers are
  // the four D-016 documents, the bid moves to
  // 'selected_pending_paperwork' instead of failing, the winner (only)
  // is emailed the exact missing list, and a later award call
  // finalizes once compliance verifies. No PO/estimate/budget sync
  // happens until finalize, so no start/payment before paperwork.
  pendingPaperwork?: boolean;
  paperworkEmailSent?: boolean;
  // PO outcome on a finalized award. The award transaction commits
  // before PO generation, so a PO failure cannot roll the award back —
  // it is reported (poError) and stamped on the bid instead of being
  // silently swallowed, so staff can see "awarded, PO missing".
  poId?: string | null;
  poNumber?: string | null;
  poExisting?: boolean;
  poBudgetStatus?: string | null;
  poBudgetSlotId?: string | null;
  poError?: string | null;
}

export const SELECTED_PENDING_PAPERWORK = 'selected_pending_paperwork';

const PAPERWORK_PREFIXES = [
  'W-9 tax form',
  'Certificate of Insurance',
  'Signed Subcontractor Agreement',
  'Contractor license',
];

/** True when every blocker is one of the four D-016 documents (not
 *  ownership/invitation/account problems, which stay hard failures). */
export function isPaperworkOnlyMissing(missingItems: string[]): boolean {
  return missingItems.length > 0 && missingItems.every(
    (m) => PAPERWORK_PREFIXES.some((p) => m.startsWith(p)),
  );
}

export function paperworkRequestEmail(args: {
  firstName: string; trade: string; projectName: string; amount: number; missingItems: string[];
}): { subject: string; html: string } {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const items = args.missingItems.map((m) => `<li>${esc(m)}</li>`).join('');
  return {
    subject: `${args.projectName} — ${args.trade} award, paperwork needed`,
    html: `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
      <p>${esc(args.firstName)}, we're awarding you the ${esc(args.trade)} on ${esc(args.projectName)} at your bid of $${args.amount.toLocaleString('en-US', { minimumFractionDigits: 2 })}.</p>
      <p>Before we finalize, send me:</p><ul>${items}</ul>
      <p>Send them to this email and we'll get you set up. When do you think you can have them over?</p>
      <p>Thanks, Tyler</p></div>`,
  };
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
 * SKY-003 round 5 (Finding 8): the resolution is FAIL-CLOSED on
 * disagreement. subUserId is the ONE authoritative owner (P0-3): when
 * it is populated it must resolve to a real user doc AND agree with
 * every other populated identifier (subId, contact link, submitter).
 * A bid whose subUserId names a missing user doc does NOT silently
 * fall back to subId/contact (the old code awarded on whichever profile
 * happened to resolve — so a bid naming compliant A in subUserId and
 * non-compliant B in subId/contact could be awarded on A's paperwork
 * while the money went to B). When subUserId is EMPTY (a legacy bid),
 * the fallback resolves each populated identifier and requires all
 * that resolve to agree; a disagreement there fails closed too.
 *
 *  1. subUserId — the one authoritative owner (P0-3).
 *  2. subId — the legacy owner field the portal form writes.
 *  3. subContactId → contacts/{id}.linkedUserId — paper bids whose
 *     vendor has a linked portal account but no subUserId on the bid.
 *     SKY-003 round 6 (P3a): the link counts ONLY when its linkedVia
 *     is trusted (verified_email / invite / staff / staff_approved).
 *     A linkedUserId stamp with no linkedVia (a manual claim) proves
 *     nothing and makes no claim. A contact doc that does not exist is
 *     NOT the end of the story: the portal fallback stamps
 *     subContactId with the caller's UID, so subContactId naming a
 *     user uid directly resolves as a uid claim. A subContactId naming
 *     NEITHER a contact NOR a user is a dangling identifier and fails
 *     closed (P3b), as does a contact read that THROWS (P3a) — an
 *     unreadable link is never treated as absent.
 *  4. submittedByUid — LAST, and only when the submitter is themselves
 *     a sub. A portal bid's submittedByUid IS the sub, so this still
 *     resolves those; a paper bid's submittedByUid is the GC and must
 *     never be used as the vendor.
 *
 * SKY-003 round 6 (P3b): in the legacy branch a populated subId that
 * names NO user doc is a stale/missing identifier and FAILS CLOSED —
 * the old code silently dropped it and awarded on whichever other
 * identifier resolved. (P3e) A legacy bid no identifier resolves to is
 * unreconcilable here: it fails with a staff-reconciliation message,
 * not a bare false the GC cannot act on.
 */
interface AwardVendorResolution {
  ok: boolean;
  userSnap?: admin.firestore.DocumentSnapshot;
  error?: string;
  missingItems?: string[];
  // SKY-003 round 6 (P3c): what the bid's subContactId proved about
  // the resolved sub. 'trusted' — contacts/{subContactId} links to the
  // resolved uid with a trusted linkedVia, or subContactId names the
  // resolved uid directly (the portal-fallback uid quirk). 'untrusted'
  // — the contact exists and names a linkedUserId but with no (or an
  // untrusted) linkedVia: the link proves nothing. 'none' — no contact
  // identifier, or the contact is unlinked. The invitation check
  // accepts a contactId row match ONLY when this is 'trusted'.
  contactClaim?: 'trusted' | 'untrusted' | 'none';
}

/**
 * SKY-003 round 12 (Fix 3): transaction-aware Firestore reads.
 *
 * resolveAwardVendor() and checkSubCompliance() used to read only
 * through `db` — direct, non-transactional reads. The award
 * transaction must re-validate the SAME conditions against the
 * documents as they are at commit time, so both functions now read
 * through a DocReader: the direct reader for pre-validation, the
 * transaction reader inside executeAward()'s runTransaction. The
 * reader covers Firestore document reads only. DocumentReferences
 * are still built from `db` (tx.get accepts a ref from the same
 * Firestore instance); only the GET goes through the reader.
 */
type DocReader = {
  get: (ref: admin.firestore.DocumentReference) => Promise<admin.firestore.DocumentSnapshot>;
};
const directReader = (db: admin.firestore.Firestore): DocReader => ({
  get: (ref) => ref.get(),
});
const txReader = (tx: admin.firestore.Transaction): DocReader => ({
  get: (ref) => tx.get(ref),
});

async function resolveAwardVendor(
  db: admin.firestore.Firestore,
  bid: any,
  reader: DocReader = directReader(db),
): Promise<AwardVendorResolution> {
  const str = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
  const authoritativeUid = str(bid.subUserId);
  const subIdUid = str(bid.subId);
  const reconcile = (detail: string): AwardVendorResolution => ({
    ok: false,
    error: `Bid ownership is inconsistent — ${detail}. Ask staff to reconcile the bid before awarding.`,
    missingItems: [`Bid ownership conflict (${detail} — reconcile before awarding)`],
  });

  // Contact link: subContactId → contacts/{id}.linkedUserId, trusted
  // provenance only (see the doc block above).
  let contactUid: string | null = null;
  let contactClaim: 'trusted' | 'untrusted' | 'none' = 'none';
  let contactDangling = false;
  let contactReadFailed = false;
  const contactId = str(bid.subContactId);
  if (contactId) {
    try {
      const c = await reader.get(db.collection('contacts').doc(contactId));
      if (c.exists) {
        const linked = str((c.data() as any)?.linkedUserId);
        const via = str((c.data() as any)?.linkedVia);
        if (linked && via && TRUSTED_LINKED_VIA.has(via)) {
          contactUid = linked;
          contactClaim = 'trusted';
        } else if (linked) {
          // Linked but unproven — a manual claim stamp. No claim.
          contactClaim = 'untrusted';
        }
        // Unlinked contact (no linkedUserId): no claim.
      } else {
        // Not a contact doc — the portal-fallback uid quirk?
        try {
          const u = await reader.get(db.collection('users').doc(contactId));
          if (u.exists) {
            contactUid = contactId;
            contactClaim = 'trusted';
          } else {
            contactDangling = true;
          }
        } catch {
          contactReadFailed = true;
        }
      }
    } catch {
      contactReadFailed = true;
    }
  }
  // SKY-003 round 6 (P3a): a failed contact read FAILS CLOSED — it is
  // never treated as absent.
  if (contactReadFailed) {
    return {
      ok: false,
      error: 'The subcontractor contact record for this bid could not be read — ask staff to reconcile the bid before awarding.',
      missingItems: ['Bid ownership conflict (the subcontractor contact record could not be read — reconcile before awarding)'],
    };
  }

  // Submitter: only when the submitter is themselves a sub. Never the GC
  // who recorded a paper bid.
  // SKY-003 round 7 (P1, D2 — ChatGPT sixth review): a populated
  // submittedByUid whose profile cannot be read FAILS CLOSED. The old
  // code swallowed the error and treated the submitter as absent — so if
  // that field named another sub and the read threw, the resolver
  // ignored it and could award on the wrong vendor. (Claude's round-6
  // verification recorded the same swallowed read as a non-blocking
  // robustness note; the sixth review made it a merge blocker.)
  let submitterUid: string | null = null;
  let submitterReadFailed = false;
  const submittedBy = str(bid.submittedByUid);
  if (submittedBy) {
    try {
      const s = await reader.get(db.collection('users').doc(submittedBy));
      if (s.exists) {
        const role = effectiveRole(s.data());
        if (role === 'sub' || role === 'subcontractor') submitterUid = submittedBy;
      }
    } catch {
      submitterReadFailed = true;
    }
  }
  if (submitterReadFailed) {
    return {
      ok: false,
      error: 'The submitter record for this bid could not be read — ask staff to reconcile the bid before awarding.',
      missingItems: ['Bid ownership conflict (the submitter record for this bid could not be read — reconcile before awarding)'],
    };
  }

  // Authoritative owner present: it must resolve, and every other
  // populated identifier must agree with it.
  if (authoritativeUid) {
    const s = await reader.get(db.collection('users').doc(authoritativeUid));
    if (!s.exists) {
      return {
        ok: false,
        error: 'Bid owner record not found — the subcontractor portal account for this bid cannot be verified. Ask staff to reconcile the bid before awarding.',
        missingItems: ['Sub portal account (bid owner record not found — reconcile the bid before awarding)'],
      };
    }
    const conflicts: string[] = [];
    if (subIdUid && subIdUid !== authoritativeUid) conflicts.push('subId');
    if (contactUid && contactUid !== authoritativeUid) conflicts.push('contact link');
    if (submitterUid && submitterUid !== authoritativeUid) conflicts.push('submittedByUid');
    if (conflicts.length > 0) {
      return {
        ok: false,
        error: `Bid ownership is inconsistent — subUserId and ${conflicts.join(', ')} name different subcontractors. Ask staff to reconcile the bid before awarding.`,
        missingItems: ['Bid ownership conflict (the bid names different subcontractors — reconcile before awarding)'],
      };
    }
    // SKY-003 round 6 (P3b): a populated-but-unresolved ownership
    // identifier fails closed even when the authoritative owner
    // resolves — a dangling subContactId (naming neither a contact
    // nor a user) is stale data, not an absent claim.
    if (contactDangling) {
      return reconcile('the bid names a subcontractor contact that no longer exists');
    }
    return { ok: true, userSnap: s, contactClaim };
  }

  // No authoritative owner (legacy bid): resolve each populated
  // identifier and require all that resolve to agree.
  // SKY-003 round 6 (P3b): a populated subId that names NO user doc is
  // a stale/missing identifier and FAILS CLOSED — the old code silently
  // dropped it and awarded on whichever other identifier resolved
  // (e.g. a stale subId + a compliant contact link awarded on the
  // contact's sub). Same for a dangling subContactId.
  let subIdSnap: admin.firestore.DocumentSnapshot | null = null;
  if (subIdUid) {
    subIdSnap = await reader.get(db.collection('users').doc(subIdUid));
    if (!subIdSnap.exists) {
      return reconcile('the bid names a subcontractor (subId) whose portal account no longer exists');
    }
  }
  if (contactDangling) {
    return reconcile('the bid names a subcontractor contact that no longer exists');
  }
  const resolved = new Map<string, admin.firestore.DocumentSnapshot>();
  if (subIdUid && subIdSnap && subIdSnap.exists) resolved.set(subIdUid, subIdSnap);
  for (const uid of [contactUid, submitterUid]) {
    if (!uid || resolved.has(uid)) continue;
    const s = await reader.get(db.collection('users').doc(uid));
    if (s.exists) resolved.set(uid, s);
  }
  // SKY-003 round 6 (P3e): a legacy bid no identifier resolves to is
  // unreconcilable by this endpoint — send it to staff reconciliation
  // instead of awarding it (or failing with a bare false the GC cannot
  // act on).
  if (resolved.size === 0) {
    return {
      ok: false,
      error: 'No subcontractor account could be resolved for this bid — ask staff to reconcile the bid before awarding.',
      missingItems: ['Bid ownership conflict (no subcontractor account could be resolved for this bid — reconcile before awarding)'],
    };
  }
  if (resolved.size > 1) {
    return {
      ok: false,
      error: 'Bid ownership is inconsistent — the bid names different subcontractors. Ask staff to reconcile the bid before awarding.',
      missingItems: ['Bid ownership conflict (the bid names different subcontractors — reconcile before awarding)'],
    };
  }
  return { ok: true, userSnap: [...resolved.values()][0], contactClaim };
}

/**
 * SKY-003 round 12 (Fix 3): checkSubCompliance is transaction-aware.
 *
 * It is called twice for every award: once OUTSIDE the transaction
 * (pre-validation, for the user-facing missing-items message) and
 * once INSIDE executeAward()'s runTransaction (the atomic
 * re-validation). The `reader` option selects which: the direct
 * reader by default, the transaction reader inside the award.
 *
 * AUTH / FIRESTORE CROSS-SERVICE LIMITATION: the invitation email
 * arm needs the resolved sub's VERIFIED Auth email, and a Firestore
 * transaction cannot call Auth — Auth reads are not part of the
 * transaction and cannot be rolled back with it. So the verified
 * email is fetched ONCE outside the transaction (pre-validation)
 * and passed back in via `opts.verifiedAuthEmail`; the in-transaction
 * call reuses that value and performs NO Auth call. This means the
 * award is atomic over Firestore documents, NOT jointly atomic
 * with Auth: if the sub's Auth email or verification state changed
 * between the pre-validation fetch and the commit, the transaction
 * would not see it. That window is one Auth lookup wide (the
 * pre-validation call and the transaction run back-to-back), and
 * every Firestore-backed condition — ownership, invitation vendor
 * association, W-9, insurance, license, agreement, sub role — IS
 * re-validated inside the transaction. Do not claim joint Auth +
 * Firestore atomicity for this award.
 */
async function checkSubCompliance(
  db: admin.firestore.Firestore,
  bid: any,
  projectId: string,
  bidRequestId?: string | null,
  opts?: { reader?: DocReader; verifiedAuthEmail?: string },
): Promise<ComplianceCheckResult> {
  const reader: DocReader = opts?.reader ?? directReader(db);
  // Resolve the vendor. (SKY-003 round 5, Finding 8: the resolver is
  // fail-closed — a missing authoritative owner or disagreeing ownership
  // fields block the award with a reconcile message, never a silent
  // fallback to whichever profile happens to be compliant.)
  const resolution = await resolveAwardVendor(db, bid, reader);
  if (!resolution.ok || !resolution.userSnap) {
    return {
      ok: false,
      missingItems: resolution.missingItems ?? [
        'Sub portal account (no subcontractor account could be resolved for this bid)',
      ],
    };
  }
  const userSnap = resolution.userSnap;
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

  // Invitation check (SKY-003 round 5, Finding 8; hardened round 6,
  // P3c + P3d): verify the vendor against the trusted invitation/vendor
  // record — the bid must belong to a vendor actually invited on this
  // bid request. The check is REQUIRED, not best-effort: a missing
  // bidRequestId, a missing request doc, a request with no vendors
  // array, or a failed read all FAIL CLOSED with a reconcile message
  // (P3d) — the old code skipped the check in all those cases and
  // awarded anyway.
  //
  // Each vendor-row match must PROVE the resolved sub owns the contact
  // (P3c): a row's linkedUserId naming the resolved uid proves it; a
  // row's contactId matching bid.subContactId proves it ONLY when the
  // contact is linked to the resolved sub with trusted provenance
  // (resolution.contactClaim === 'trusted' — an untrusted/manual link
  // does not count); a row's email proves it ONLY when it equals the
  // resolved sub's VERIFIED Auth email (admin.auth().getUser — an
  // unverified email proves nothing, since anyone can register with
  // someone else's unregistered address).
  if (!bidRequestId) {
    return {
      ok: false,
      missingItems: [
        'Bid request (this bid has no bid request — reconcile the bid before awarding)',
      ],
    };
  }
  let reqSnap: admin.firestore.DocumentSnapshot;
  try {
    reqSnap = await reader.get(
      db.collection('projects').doc(projectId).collection('bidRequests').doc(bidRequestId),
    );
  } catch {
    return {
      ok: false,
      missingItems: [
        'Bid request (the bid request could not be read — reconcile the bid before awarding)',
      ],
    };
  }
  if (!reqSnap.exists) {
    return {
      ok: false,
      missingItems: [
        'Bid request (the bid request for this bid was not found — reconcile the bid before awarding)',
      ],
    };
  }
  const vendors = (reqSnap.data() as any)?.vendors;
  if (!Array.isArray(vendors) || vendors.length === 0) {
    return {
      ok: false,
      missingItems: [
        'Bid invitation (this bid request has no invited vendors — reconcile the bid before awarding)',
      ],
    };
  }
  // The resolved sub's verified Auth email, fetched once: the email arm
  // of the invitation check admits only this value. A failed lookup
  // (no Auth record / no verified email) leaves it empty, so the email
  // arm cannot match — the other arms can still prove the invitation.
  // SKY-003 round 12 (Fix 3): when the caller supplies
  // opts.verifiedAuthEmail (the in-transaction re-validation), use
  // that value and make NO Auth call — Auth cannot be read inside a
  // Firestore transaction. See the cross-service note above.
  let verifiedAuthEmail = opts?.verifiedAuthEmail ?? '';
  if (opts?.verifiedAuthEmail === undefined) {
    try {
      const authUser = await admin.auth().getUser(userSnap.id);
      // UserRecord uses camelCase emailVerified (unlike the decoded ID
      // token's snake_case email_verified).
      if (authUser.emailVerified === true && typeof authUser.email === 'string') {
        verifiedAuthEmail = authUser.email.toLowerCase().trim();
      }
    } catch { /* no Auth record / no verified email — email arm cannot match */ }
  }
  // SKY-003 round 10 (D1): the invitation check uses the ONE shared
  // vendor identity resolver (vendorIdentity.ts) — the same precedence
  // the submit route enforces. A populated linkedUserId is
  // AUTHORITATIVE: a row whose uid names a different sub is not an
  // invitation for the resolved vendor, even when the row's email
  // matches their verified Auth email (the old loop fell through to
  // the email arm and admitted it). No weaker claim rescues a
  // conflicting populated identifier.
  let invited = false;
  const identity: VendorIdentity = {
    uid: userSnap.id,
    verifiedEmail: verifiedAuthEmail,
    bidContactId: typeof bid.subContactId === 'string' ? bid.subContactId : '',
    bidContactTrusted: resolution.contactClaim === 'trusted',
  };
  for (const v of vendors) {
    if (!v || typeof v !== 'object') continue;
    // The row's contact, when the row names the resolved vendor's uid,
    // must prove it (SKY-003 round 8, ChatGPT seventh review, test 3):
    // the uid arm used to trust a vendor row's linkedUserId outright.
    // A row whose uid came from an unproven legacy contact link (no
    // trusted linkedVia, no verified-email match) could therefore
    // authorize an award the sub was never properly invited to. When
    // the row ALSO names a contact, that contact must prove the uid
    // with trusted provenance — a trusted linkedVia, or the resolved
    // sub's verified Auth email matching the contact email (the same
    // two bases contactLinkTrusted() uses). A failed or missing contact
    // read does NOT authorize this row (fail closed for the row; the
    // other rows and arms are still tried). A row with NO contactId
    // keeps the plain uid match: there is no link to distrust, and
    // the migration audit is the control for contact-less rows. Rows
    // with no linked UID carry no contact veto — the email and
    // bid-contact arms decide, as before.
    const rowLinkedUid = typeof v.linkedUserId === 'string' ? v.linkedUserId : '';
    const rowContactId = typeof v.contactId === 'string' ? v.contactId : '';
    let contactProvesUid: boolean | undefined;
    if (rowLinkedUid !== '' && rowLinkedUid === userSnap.id) {
      contactProvesUid = true;
      if (rowContactId !== '') {
        contactProvesUid = false;
        try {
          const cSnap = await reader.get(db.collection('contacts').doc(rowContactId));
          if (cSnap.exists) {
            const c = cSnap.data() as any;
            const trustedVia = TRUSTED_LINKED_VIA.has(String(c?.linkedVia || ''));
            const emailProves =
              verifiedAuthEmail !== '' &&
              typeof c?.email === 'string' &&
              c.email.toLowerCase().trim() === verifiedAuthEmail;
            contactProvesUid = c?.linkedUserId === userSnap.id && (trustedVia || emailProves);
          }
        } catch { contactProvesUid = false; }
      }
    }
    if (vendorRowIdentifiesSub(v, identity, { contactProvesUid })) { invited = true; break; }
  }
  if (!invited) {
    return {
      ok: false,
      missingItems: [
        'Bid invitation (the awarded vendor is not on this bid invitation — check the invitation before awarding)',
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
    verifiedAuthEmail,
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
  // SKY-003 round 13 (Fix 4): production write suspension. This
  // check sits inside executeAward (not only in the /api/bids/award
  // handler) because the approve handler calls executeAward directly
  // — a queued approval must not execute an award while writes are
  // suspended. The direct-award handler also checks before queuing,
  // so a PM gets a clean 503 instead of a dead queued request.
  if (await isBidsWriteSuspended(db)) {
    return { ok: false, status: 503, error: BIDS_SUSPENDED_MESSAGE };
  }

  const bidRef = db.collection('bids').doc(data.bidId);
  const bidSnap = await bidRef.get();
  if (!bidSnap.exists) return { ok: false, status: 404, error: 'Bid not found' };
  const bid = bidSnap.data() as any;
  if (bid.status === 'awarded') return { ok: false, status: 409, error: 'Bid is already awarded' };

  // SKY-003 round 10 (ChatGPT ninth review, D2): a bid whose owner is
  // disputed (the migration stamps ownerDisputed: true when a populated
  // subUserId fails verification) can NEVER be awarded — not directly
  // and not through a queued approval. The approve path runs through
  // executeAward, so this one check covers both: a bid that becomes
  // disputed after a PM queued it is rejected at approval time, and
  // the request stays pending. Staff must reconcile the owner first;
  // a later migration run clears the marker once the owner verifies.
  // SKY-003 round 11 (Fix 3 — award-eligibility decision): the gate
  // is ownerDisputed === false, not merely !== true. An UNSTAMPED
  // bid (marker missing/null/malformed) is also ineligible: the award
  // path verifies ownership independently, but the marker is the
  // record that the stored owner was verified — and the D1 award
  // check permits contact-less UID rows under the migration-audit
  // policy, so awarding an unstamped bid would rely on an audit that
  // never ran on it. The migration stamps false explicitly on every
  // verified bid; an unstamped bid is staff-only until it runs.
  if (bid.ownerDisputed !== false) {
    return {
      ok: false,
      status: 400,
      error: 'Bid ownership is disputed — the subcontractor owner could not be verified. Ask staff to reconcile the bid before awarding.',
      missingItems: ['Bid ownership (disputed — reconcile before awarding)'],
    };
  }

  // SKY-003 round 7 (P2 — ChatGPT sixth review): the award endpoint
  // independently validates the amount before awarding. The direct-write
  // rules now lock a sub out of changing status/visibility/amount, but
  // an already-corrupt amount (negative, zero, non-finite, wrong type
  // — writable before the rules hardened, or via any other path) must
  // never be awarded: the estimate reconciliation, budget sync, and PO
  // would all inherit the bad number. totalAmount is authoritative;
  // `amount` is the legacy fallback the award already used.
  const awardAmount = bid.totalAmount ?? bid.amount;
  if (typeof awardAmount !== 'number' || !Number.isFinite(awardAmount) || awardAmount <= 0) {
    return {
      ok: false,
      status: 400,
      error: 'Bid amount is invalid — the bid total must be a positive number. Ask staff to reconcile the bid before awarding.',
    };
  }

  // SKY-003 round 7 (P1, D1 — ChatGPT sixth review): the bid's OWN
  // project/request association is MANDATORY. A staff caller could
  // previously supply an unrelated valid invitation request for a
  // legacy bid lacking bidRequestId (the `bidBidRequestId ??
  // callerBidRequestId` fallback), so the award checked — and marked
  // awarded — a request the bid never belonged to. Caller-supplied IDs
  // are now claims to CHECK against the bid, never values to USE: a
  // mismatch fails, and a bid with no association of its own fails
  // closed to staff reconciliation. (This also closes the round-5
  // ad627d7 SHIP WITH FIX item: a caller-supplied bidRequestId when
  // the bid has none.)
  const callerBidRequestId =
    typeof data.bidRequestId === 'string' && data.bidRequestId ? data.bidRequestId : null;
  const bidBidRequestId =
    typeof bid.bidRequestId === 'string' && bid.bidRequestId ? bid.bidRequestId : null;
  const bidProjectId =
    typeof bid.projectId === 'string' && bid.projectId ? bid.projectId : null;
  if (!bidBidRequestId) {
    return {
      ok: false,
      status: 400,
      error: 'This bid has no bid request — ask staff to reconcile the bid before awarding.',
      missingItems: ['Bid request (this bid has no bid request — reconcile the bid before awarding)'],
    };
  }
  if (!bidProjectId) {
    return {
      ok: false,
      status: 400,
      error: 'This bid has no project — ask staff to reconcile the bid before awarding.',
      missingItems: ['Bid project (this bid has no project — reconcile the bid before awarding)'],
    };
  }
  if (callerBidRequestId && callerBidRequestId !== bidBidRequestId) {
    return {
      ok: false,
      status: 400,
      error: 'Bid request mismatch — this bid belongs to a different bid request than the one passed. Reconcile before awarding.',
    };
  }
  if (data.projectId && data.projectId !== bidProjectId) {
    return {
      ok: false,
      status: 400,
      error: 'Project mismatch — this bid belongs to a different project than the one passed. Reconcile before awarding.',
    };
  }
  // From here on, ONLY the bid's own IDs are used — never the caller's.
  const effectiveBidRequestId = bidBidRequestId;
  const effectiveProjectId = bidProjectId;

  const check = await checkSubCompliance(db, bid, effectiveProjectId, effectiveBidRequestId);
  if (!check.ok) {
    const subName = bid.subName || bid.subCompany || 'this subcontractor';
    // Selected — pending paperwork: paperwork-only blockers select the
    // winner and ask ONLY them; anything else stays a hard failure.
    if (isPaperworkOnlyMissing(check.missingItems) && check.resolvedUid) {
      const selReqRef = db.collection('projects').doc(effectiveProjectId)
        .collection('bidRequests').doc(effectiveBidRequestId);
      let trade = typeof bid.trade === 'string' ? bid.trade : 'your trade';
      let projectName = bid.projectName || 'this project';
      try {
        await db.runTransaction(async (tx) => {
          const txBidSnap = await tx.get(bidRef);
          if (!txBidSnap.exists) throw Object.assign(new Error('Bid not found'), { status: 404 });
          const txBid = txBidSnap.data() as any;
          if (txBid.status === 'awarded') throw Object.assign(new Error('Bid is already awarded'), { status: 409 });
          if ((txBid.totalAmount ?? txBid.amount) !== awardAmount) {
            throw Object.assign(new Error('Bid amount changed — re-check and select again.'), { status: 409 });
          }
          if (txBid.ownerDisputed !== false) throw Object.assign(new Error('Bid ownership is disputed — reconcile before selecting.'), { status: 400 });
          const txCheck = await checkSubCompliance(db, txBid, effectiveProjectId, effectiveBidRequestId, {
            reader: txReader(tx), verifiedAuthEmail: check.verifiedAuthEmail ?? '',
          });
          if (txCheck.ok) throw Object.assign(new Error('Paperwork is now complete — award again to finalize.'), { status: 409 });
          if (!isPaperworkOnlyMissing(txCheck.missingItems) || txCheck.resolvedUid !== check.resolvedUid) {
            throw Object.assign(new Error(`Selection blocked — ${(txCheck.missingItems || []).join(', ')}`), { status: 400, missingItems: txCheck.missingItems });
          }
          const txReqSnap = await tx.get(selReqRef);
          if (!txReqSnap.exists) throw Object.assign(new Error('Bid request not found'), { status: 404 });
          const txReq = txReqSnap.data() as any;
          if (txReq.status === 'awarded') throw Object.assign(new Error('Bid request already awarded — another award won this request.'), { status: 409 });
          if (txReq.status === SELECTED_PENDING_PAPERWORK && txReq.selectedBidId && txReq.selectedBidId !== data.bidId) {
            throw Object.assign(new Error('Another bid is already selected pending paperwork on this request.'), { status: 409 });
          }
          if (typeof txReq.trade === 'string' && txReq.trade.trim()) trade = txReq.trade.trim();
          tx.update(bidRef, {
            status: SELECTED_PENDING_PAPERWORK,
            // Pre-selection status, so /api/bids/deselect can revert
            // to exactly where the bid was (received vs pending_review).
            // Only stamp from a revertable status: re-selecting an
            // already-selected bid must not overwrite the original.
            ...(txBid.status === 'received' || txBid.status === 'pending_review'
              ? { previousStatus: txBid.status } : {}),
            selectedAt: admin.firestore.FieldValue.serverTimestamp(),
            selectedByUserId: reviewerUid,
            paperworkMissingItems: check.missingItems,
            paperworkRequestedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          tx.update(selReqRef, {
            status: SELECTED_PENDING_PAPERWORK,
            selectedBidId: data.bidId,
            paperworkMissingItems: check.missingItems,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
        });
      } catch (selErr: any) {
        return { ok: false, status: typeof selErr?.status === 'number' ? selErr.status : 409, error: selErr?.message || 'Selection could not be completed — please try again.' };
      }
      // Winner-only paperwork request email (Resend pattern). Best
      // effort: selection stands even if email cannot send; staff can
      // re-send. Recipient: verified auth email, else user/contact/bid.
      let emailSent = false;
      try {
        let to = check.verifiedAuthEmail || '';
        if (!to && check.resolvedUid) {
          const uSnap = await db.collection('users').doc(check.resolvedUid).get();
          to = String((uSnap.data() as any)?.email || '');
        }
        if (!to && typeof bid.subContactId === 'string' && bid.subContactId) {
          const cSnap = await db.collection('contacts').doc(bid.subContactId).get();
          to = String((cSnap.data() as any)?.email || '');
          if (!projectName || projectName === 'this project') { /* keep bid projectName */ }
        }
        const projSnap = await db.collection('projects').doc(effectiveProjectId).get();
        const pName = (projSnap.data() as any)?.name || (projSnap.data() as any)?.projectName;
        if (pName) projectName = String(pName);
        const apiKey = process.env.RESEND_API_KEY;
        const alreadyEmailed = !!bid.paperworkEmailSentAt && JSON.stringify(bid.paperworkMissingItems || []) === JSON.stringify(check.missingItems);
        if (alreadyEmailed) emailSent = true;
        if (to && apiKey && !alreadyEmailed) {
          const firstName = String(bid.subName || 'there').trim().split(/\s+/)[0] || 'there';
          const { subject, html } = paperworkRequestEmail({
            firstName, trade, projectName, amount: awardAmount, missingItems: check.missingItems,
          });
          const { error } = await new Resend(apiKey).emails.send({
            from: 'Skyeline Homes <tyler@skyelinehomes.com>', to, subject, html,
          });
          if (error) throw new Error(error.message);
          emailSent = true;
          await bidRef.update({ paperworkEmailSentAt: admin.firestore.FieldValue.serverTimestamp(), paperworkEmailTo: to });
        }
      } catch (mailErr) {
        console.warn('[awardBid] paperwork request email failed (non-blocking):', mailErr);
      }
      return {
        ok: true,
        pendingPaperwork: true,
        paperworkEmailSent: emailSent,
        awardedSubUid: check.resolvedUid || null,
        missingItems: check.missingItems,
      };
    }
    return {
      ok: false,
      status: 400,
      error: `Can't award — ${subName} is missing: ${check.missingItems.join(', ')}.`,
      missingItems: check.missingItems,
    };
  }

  // SKY-003 round 11 (Fix 4 — atomic award authorization, ChatGPT
  // tenth review D2): the validation above and the award commit were
  // two separate steps with no transaction or document-version
  // precondition — a sub could revise a $10,000 bid to $20,000 (or
  // flip the dispute marker) after validation but before the batch
  // committed, and the downstream estimate/budget/PO sync would use
  // the validated $10,000. The core transition (bid + bid-request
  // updates) now runs inside db.runTransaction, which re-reads both
  // docs and re-validates owner, dispute state, price, status, and
  // request association before committing. A change to any of them
  // aborts the award. The request's own status is also checked
  // inside the transaction, so two competing award attempts against
  // the same request cannot both win — the second sees the request
  // already awarded.
  // SKY-003 round 12 (Fix 3 — complete atomic award authorization,
  // ChatGPT eleventh review): the transaction ALSO re-validates
  // everything checkSubCompliance checks — vendor eligibility
  // (invitation association against the FRESH vendors[] array) and
  // Firestore-backed compliance (W-9, insurance, license,
  // agreement, sub role) — by calling checkSubCompliance with the
  // transaction reader, so a revocation between validation and
  // commit aborts the award. It establishes the CANONICAL TRADE
  // from the authorized bid request and returns it for the
  // downstream sync — the old code took the trade from the bid
  // while the sub-update rule does not lock the trade field, so
  // an electrical bid's award could update the plumbing budget.
  // SKY-003 round 13 (Fix 3, ChatGPT twelfth review — MERGE
  // BLOCKER): the request MUST name a trade. The round-12 fallback
  // (reqTrade || bidTrade) let a subcontractor-controlled bid trade
  // steer the downstream financial sync whenever the request named
  // none. A request with no verified trade is not awardable — it
  // must be reconciled first. checkSubCompliance's Auth call stays
  // OUTSIDE the transaction: the verified email is passed in from
  // the pre-validation result (see the cross-service note on
  // checkSubCompliance). The in-transaction bid snapshot is the
  // authoritative source for everything downstream — the
  // pre-validation snapshot is never used for sync again.
  const bidRequestRef = db
    .collection('projects')
    .doc(effectiveProjectId)
    .collection('bidRequests')
    .doc(effectiveBidRequestId);
  let committedBid: any;
  let canonicalTrade = '';
  try {
    const committed = await db.runTransaction(async (tx) => {
      const txBidSnap = await tx.get(bidRef);
      if (!txBidSnap.exists) throw Object.assign(new Error('Bid not found'), { status: 404 });
      const txBid = txBidSnap.data() as any;
      if (txBid.status === 'awarded') throw Object.assign(new Error('Bid is already awarded'), { status: 409 });
      if (txBid.ownerDisputed !== false) throw Object.assign(new Error('Bid ownership is disputed — the subcontractor owner could not be verified. Ask staff to reconcile the bid before awarding.'), { status: 400 });
      const txAmount = txBid.totalAmount ?? txBid.amount;
      if (txAmount !== awardAmount) throw Object.assign(new Error('Bid amount changed during award — the bid was revised after validation. Re-check the amount and award again.'), { status: 409 });
      if (txBid.subUserId !== check.resolvedUid) throw Object.assign(new Error('Bid owner changed during award — reconcile before awarding.'), { status: 409 });
      if (txBid.bidRequestId !== effectiveBidRequestId || txBid.projectId !== effectiveProjectId) throw Object.assign(new Error('Bid request association changed during award — reconcile before awarding.'), { status: 409 });
      const txReqSnap = await tx.get(bidRequestRef);
      if (!txReqSnap.exists) throw Object.assign(new Error('Bid request not found'), { status: 404 });
      if ((txReqSnap.data() as any).status === 'awarded') throw Object.assign(new Error('Bid request already awarded — another award won this request.'), { status: 409 });
      if ((txReqSnap.data() as any).status === SELECTED_PENDING_PAPERWORK
        && (txReqSnap.data() as any).selectedBidId
        && (txReqSnap.data() as any).selectedBidId !== data.bidId) {
        throw Object.assign(new Error('Another bid is selected pending paperwork on this request.'), { status: 409 });
      }
      // Canonical trade (round 12, Fix 3; tightened round 13,
      // Fix 3 — MERGE BLOCKER): the bid request's trade is the
      // authority, and the request MUST name one. A request with no
      // verified trade cannot be awarded — the old fallback
      // (reqTrade || bidTrade) let the subcontractor-controlled bid
      // trade steer the downstream financial sync. Legacy requests
      // without a trade may remain readable, but they must be
      // reconciled before award. When the bid names a trade it must
      // agree with the request's (case-insensitive); a bid whose
      // trade was changed to another trade mid-award aborts here,
      // and downstream sync uses the request's trade, never the
      // bid's.
      const txReq = txReqSnap.data() as any;
      const reqTrade = typeof txReq.trade === 'string' ? txReq.trade.trim() : '';
      const bidTrade = typeof txBid.trade === 'string' ? txBid.trade.trim() : '';
      if (!reqTrade) {
        throw Object.assign(new Error('Bid request has no verified trade. Reconcile the request before awarding.'), { status: 409 });
      }
      if (bidTrade && reqTrade.toLowerCase() !== bidTrade.toLowerCase()) {
        throw Object.assign(new Error('Bid trade changed during award — the bid trade no longer matches the bid request trade. Reconcile before awarding.'), { status: 409 });
      }
      const txCanonicalTrade = reqTrade;
      // Atomic re-validation (round 12, Fix 3): the vendor's
      // eligibility and compliance are re-checked against the
      // FRESH documents inside this transaction — a W-9, insurance,
      // agreement, or license revoked, a role revoked, a vendor
      // removed from the invitation, or a contact linkage changed
      // between validation and commit aborts the award. The
      // resolved uid must still be the validated one.
      const txCheck = await checkSubCompliance(db, txBid, effectiveProjectId, effectiveBidRequestId, {
        reader: txReader(tx),
        verifiedAuthEmail: check.verifiedAuthEmail ?? '',
      });
      if (!txCheck.ok) {
        throw Object.assign(
          new Error(`Award blocked at commit — the subcontractor is no longer eligible: ${(txCheck.missingItems || []).join(', ') || 'eligibility changed'}.`),
          { status: 400, missingItems: txCheck.missingItems },
        );
      }
      if (txCheck.resolvedUid !== check.resolvedUid) {
        throw Object.assign(new Error('Bid owner changed during award — reconcile before awarding.'), { status: 409 });
      }
      tx.update(bidRef, {
        status: 'awarded',
        // Pre-award status for /api/bids/deselect (see selection path).
        // Finalizing from selected_pending_paperwork keeps the original
        // previousStatus stamped at selection time.
        ...(txBid.status === 'received' || txBid.status === 'pending_review'
          ? { previousStatus: txBid.status } : {}),
        awardedAt: admin.firestore.FieldValue.serverTimestamp(),
        awardedByUserId: reviewerUid,
        complianceVerifiedAt: admin.firestore.FieldValue.serverTimestamp(),
        paperworkMissingItems: [],
      });
      tx.update(bidRequestRef, {
        status: 'awarded',
        awardedBidId: data.bidId,
        paperworkMissingItems: [],
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      return { bid: txBid, trade: txCanonicalTrade };
    });
    committedBid = committed.bid;
    canonicalTrade = committed.trade;
  } catch (txErr: any) {
    // A re-validation abort carries its own status; a real Firestore
    // transaction failure (contention after retries) surfaces as 409
    // so the caller can retry.
    const status = typeof txErr?.status === 'number' ? txErr.status : 409;
    return {
      ok: false,
      status,
      error: txErr?.message || 'Award could not be completed — please try again.',
      ...(Array.isArray(txErr?.missingItems) ? { missingItems: txErr.missingItems } : {}),
    };
  }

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
        projectId: effectiveProjectId,
        variables: {
          projectName: committedBid.projectName || 'this project',
          trade: canonicalTrade || 'your trade',
          link: '/subcontractor-portal/bids',
          bidId: data.bidId,
        },
      });
    } catch (notifyErr) {
      console.warn('[awardBid] notification write failed (non-blocking):', notifyErr);
    }
  }

  // --- FIX 1: Reconcile estimate line item costs after award ---
  // The amount comes from the COMMITTED bid snapshot (round 11, Fix
  // 4), never the pre-validation snapshot — a mid-award revision
  // cannot make the sync use a stale price. The trade is the
  // CANONICAL trade from the bid request (round 12, Fix 3), never
  // the bid's own trade field — the sub-update rule does not lock
  // the trade field, so the bid's trade cannot be trusted for
  // financial sync.
  const awardedAmount = committedBid.totalAmount ?? committedBid.amount ?? 0;
  const trade: string = canonicalTrade;
  try {
    const estSnap = await db.collection('estimates')
      .where('projectId', '==', effectiveProjectId)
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
    const projectRef = db.collection('projects').doc(effectiveProjectId);
    await projectRef.set(
      { budget: { [trade]: awardedAmount }, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
      { merge: true },
    );
    const budgetItemOrgId = await resolveOrgIdForWrite(db as any, { projectId: effectiveProjectId });
    await db.collection('projects').doc(effectiveProjectId)
      .collection('budgetItems').doc(trade || data.bidId).set({
        ...(budgetItemOrgId ? { orgId: budgetItemOrgId } : {}),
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
  // SKY-003 round 12 (Fix 3): the PO carries the CANONICAL trade
  // from the bid request, not the bid's own trade field. generatePo is
  // idempotent per bid and ties the PO to its budget-baseline slot when
  // one exists (budgetCheck/budgetSlotId; unknown stays unknown).
  let po: Awaited<ReturnType<typeof generatePo>> | null = null;
  let poError: string | null = null;
  try {
    po = await generatePo(db, {
      projectId: effectiveProjectId,
      bidId: data.bidId,
      bid: { ...committedBid, trade: canonicalTrade },
      awardedSubUid: check.resolvedUid || null,
      awardedByUid: reviewerUid,
    });
  } catch (poErr: any) {
    poError = poErr?.message || 'PO generation failed';
    console.warn('[awardBid] PO generation failed (award stands, reported):', poErr);
  }
  // Audit stamp on the bid: which PO this award produced (or that PO
  // generation failed and needs staff follow-up). Best-effort — the
  // award result already carries the same facts to the caller.
  try {
    await bidRef.update(po ? {
      purchaseOrderId: po.poId,
      purchaseOrderNumber: po.poNumber,
      poBudgetStatus: po.budgetStatus,
      poBudgetSlotId: po.budgetSlotId,
      poGenerationError: null,
      poStampedAt: admin.firestore.FieldValue.serverTimestamp(),
    } : {
      poGenerationError: poError,
      poStampedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (stampErr) {
    console.warn('[awardBid] PO audit stamp failed (non-blocking):', stampErr);
  }

  return {
    ok: true,
    awardedSubUid: check.resolvedUid || null,
    poId: po?.poId ?? null,
    poNumber: po?.poNumber ?? null,
    poExisting: po?.existing ?? false,
    poBudgetStatus: po?.budgetStatus ?? null,
    poBudgetSlotId: po?.budgetSlotId ?? null,
    poError,
  };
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
      // SKY-003 round 9 (Issue 2): enforce the emergency session cutoff
      // inside this handler too — it verifies its own token, so it must
      // not depend on the global /api middleware having run first. A
      // pre-cutoff session is rejected with 401 before any role check
      // or write.
      if (!isSessionAfterCutoff(decoded)) {
        return res.status(401).json({ error: 'Session expired — please sign in again' });
      }
      const reviewerUid = decoded.uid;

      const reviewerSnap = await db.collection('users').doc(reviewerUid).get();
      const reviewerData = reviewerSnap.exists ? (reviewerSnap.data() as any) : null;
      const reviewerRole = reviewerData ? effectiveRole(reviewerData) : null;
      if (!reviewerRole || !STAFF_ROLES.has(String(reviewerRole))) {
        return res.status(403).json({ error: 'Only Skyeline staff can award bids' });
      }

      // SKY-003 round 13 (Fix 4): production write suspension — see
      // submitBidRoute.ts. 503 before the direct award AND before a
      // PM queues an approval request (a queued request could not be
      // approved while suspended, so queuing it only creates a dead
      // request). The approve path is covered separately inside
      // executeAward(), which the approve handler calls directly.
      if (await isBidsWriteSuspended(db)) {
        return res.status(503).json({ error: BIDS_SUSPENDED_MESSAGE });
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

        // SKY-003 round 10 (D2): a disputed bid cannot even be QUEUED
        // for approval — executeAward would reject it at approval time,
        // so queuing it only creates a dead request. Fail here, before
        // any pendingSubAssignments doc is created.
        // SKY-003 round 11 (Fix 3): same explicit-false gate as
        // executeAward — an unstamped bid cannot be queued either.
        if (bid.ownerDisputed !== false) {
          return res.status(400).json({ error: 'Bid ownership is disputed — the subcontractor owner could not be verified. Ask staff to reconcile the bid before awarding.' });
        }

        // SKY-003 round 8 (ChatGPT seventh review, Issue 2): a PM may
        // request an award ONLY on a project they are assigned to.
        // The check uses the BID's own projectId, never the caller's
        // claim (data.projectId is still validated against the bid
        // inside executeAward at approval time). A missing project
        // doc fails closed — no queue row is created.
        const assigned = await isPmAssignedToProject(db, String(bid.projectId ?? ''), reviewerUid);
        if (!assigned) {
          return res.status(403).json({ error: 'You are not assigned to this project' });
        }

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
      return res.json({ ok: true, bidId: data.bidId, awardedSubUid: result.awardedSubUid, pendingPaperwork: !!result.pendingPaperwork, paperworkEmailSent: !!result.paperworkEmailSent, missingItems: result.missingItems, poId: result.poId ?? null, poNumber: result.poNumber ?? null, poExisting: !!result.poExisting, poBudgetStatus: result.poBudgetStatus ?? null, poError: result.poError ?? null });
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
      // SKY-003 round 9 (Issue 2): enforce the emergency session cutoff
      // inside this handler too — it verifies its own token, so it must
      // not depend on the global /api middleware having run first. A
      // pre-cutoff session is rejected with 401 before any role check
      // or write.
      if (!isSessionAfterCutoff(decoded)) {
        return res.status(401).json({ error: 'Session expired — please sign in again' });
      }
      const approverUid = decoded.uid;
      const approverSnap = await db.collection('users').doc(approverUid).get();
      const approverRole = approverSnap.exists ? effectiveRole(approverSnap.data()) : null;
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

      if (result.pendingPaperwork) {
        return res.json({ ok: true, pendingPaperwork: true, paperworkEmailSent: !!result.paperworkEmailSent, missingItems: result.missingItems, awardedSubUid: result.awardedSubUid });
      }
      await reqRef.update({
        status: 'approved',
        resolvedByUid: approverUid,
        resolvedAt: admin.firestore.FieldValue.serverTimestamp(),
        awardedSubUid: result.awardedSubUid,
        pendingPaperwork: !!result.pendingPaperwork,
      });
      return res.json({ ok: true, awardedSubUid: result.awardedSubUid, pendingPaperwork: !!result.pendingPaperwork, paperworkEmailSent: !!result.paperworkEmailSent, missingItems: result.missingItems, poId: result.poId ?? null, poNumber: result.poNumber ?? null, poExisting: !!result.poExisting, poBudgetStatus: result.poBudgetStatus ?? null, poError: result.poError ?? null });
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
      // SKY-003 round 9 (Issue 2): enforce the emergency session cutoff
      // inside this handler too — it verifies its own token, so it must
      // not depend on the global /api middleware having run first. A
      // pre-cutoff session is rejected with 401 before any role check
      // or write.
      if (!isSessionAfterCutoff(decoded)) {
        return res.status(401).json({ error: 'Session expired — please sign in again' });
      }
      const approverUid = decoded.uid;
      const approverSnap = await db.collection('users').doc(approverUid).get();
      const approverRole = approverSnap.exists ? effectiveRole(approverSnap.data()) : null;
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
