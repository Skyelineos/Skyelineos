/**
 * Shared vendor identity resolver (SKY-003 round 10, D1 — ChatGPT
 * ninth review).
 *
 * ONE resolver used by both submit (/api/bids/submit) and award
 * (/api/bids/award), with consistent precedence. Before round 10 the
 * two routes had their own inline arms: submit required a populated
 * linkedUserId to win (round 3), but award's invitation loop could
 * accept an email match even when a populated linked UID identified
 * a DIFFERENT subcontractor — so a bid could be awarded to a vendor
 * the invitation never named. Conflicting populated identifiers must
 * not be rescued by weaker claims (email).
 *
 * Precedence:
 *  1. A populated linkedUserId is AUTHORITATIVE. If it names a
 *     different uid than the candidate, the row does NOT identify the
 *     candidate — no email or contact claim rescues it. If it names
 *     the candidate, the row's contact must not contradict it (see
 *     contactProvesUid).
 *  2. With no linked UID, a VERIFIED email match proves the row, or
 *     a trusted contact association proves it (the caller's trusted
 *     contact list on the submit side; the bid's own contact claim on
 *     the award side).
 *
 * The contact proof differs by site BY DESIGN, and only in what counts
 * as proof — not in precedence:
 *  - Submit side: the caller proves the link by OWNING the row's
 *    contact in their trusted contact-id set (linkedUserId == caller
 *    uid AND linkedVia verified_email/invite/staff — round-6 P2a). A
 *    row with a linked UID but no contactId fails closed (there is no
 *    contact to prove the link). The submit site passes
 *    contactProvesUid = false for a contact-less uid row, and leaves
 *    it undefined for rows with no linked UID (no veto there).
 *  - Award side: staff call the route, and the candidate is the bid's
 *    already-resolved owner — the route reads the row's contact doc
 *    and passes the result in. A contact that exists and does not
 *    prove the uid VETOES the row (even the email arm — round-6 P3);
 *    a row with no contactId passes true (nothing to contradict the
 *    uid — the migration audit is the control for contact-less rows,
 *    per the round-8 comment in awardBidRoute).
 */

export interface VendorIdentity {
  /** The candidate subcontractor's Firebase uid. */
  uid: string;
  /** The candidate's VERIFIED Auth email, lowercased; '' when unverified/absent. */
  verifiedEmail: string;
  /** Contact ids the caller owns with trusted provenance (submit side). */
  trustedContactIds?: string[];
  /** The bid's own subContactId (award side contact arm). */
  bidContactId?: string;
  /**
   * Award side: the bid's own contact claim is trusted for the
   * candidate (resolveAwardVendor's contactClaim === 'trusted').
   * The resolver already guarantees the claim agrees with the
   * resolved owner, so a boolean is enough.
   */
  bidContactTrusted?: boolean;
}

export interface VendorRowMatchOptions {
  /**
   * Per-row contact proof for the UID arm, as computed by the caller:
   *  true  — the row's contact proves its linkedUserId names the candidate;
   *  false — a contact exists and does NOT prove it (vetoes the row);
   *  undefined — the row carries no contact evidence to check (the
   *  submit side then requires the row's contactId in
   *  trustedContactIds; the award side passes true explicitly for a
   *  contact-less row).
   */
  contactProvesUid?: boolean;
}

/**
 * Does this vendor row identify the candidate subcontractor?
 * Pure function — no I/O. The caller supplies the per-row contact
 * proof (see VendorRowMatchOptions); everything else is derived
 * from the row and the identity.
 */
export function vendorRowIdentifiesSub(
  row: any,
  identity: VendorIdentity,
  opts: VendorRowMatchOptions = {},
): boolean {
  const linkedUid = typeof row?.linkedUserId === 'string' ? row.linkedUserId : '';
  const rowEmail = typeof row?.email === 'string' ? row.email.toLowerCase().trim() : '';
  const rowContactId = typeof row?.contactId === 'string' ? row.contactId : '';

  // A populated linked UID is authoritative: a different uid is a
  // different vendor, and no weaker claim (email, contact) rescues it.
  if (linkedUid !== '') {
    if (linkedUid !== identity.uid) return false;
    // UID matches: the row's contact must not contradict it.
    if (opts.contactProvesUid === false) return false;
    if (opts.contactProvesUid === true) return true;
    // No contact evidence either way: the submit side requires the
    // row's contactId to be one of the caller's trusted contacts
    // (round-6 P2a — a row with no contactId fails closed here).
    if (rowContactId === '') return false;
    return (identity.trustedContactIds ?? []).includes(rowContactId);
  }

  // No linked UID: a contact that exists and does not prove the
  // candidate vetoes the row (award-side contact check, round-6 P3).
  if (opts.contactProvesUid === false) return false;
  // Verified-email arm.
  if (rowEmail !== '' && identity.verifiedEmail !== '' && rowEmail === identity.verifiedEmail) return true;
  // Trusted-contact arm (submit side).
  if (rowContactId !== '' && (identity.trustedContactIds ?? []).includes(rowContactId)) return true;
  // Bid-contact arm (award side): the row names the bid's own contact
  // and that contact's claim is trusted for the candidate.
  if (
    rowContactId !== ''
    && identity.bidContactId
    && rowContactId === identity.bidContactId
    && identity.bidContactTrusted === true
  ) return true;
  return false;
}
