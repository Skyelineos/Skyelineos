// POST /api/sub/post-signup-link
//
// Called from the client immediately after a new sub/designer registration
// completes (and from AuthContext's verified-later recovery on sign-in).
// Tries to link the new user to an existing `contacts/{id}` record:
//   1. Email exact match → link directly, BUT ONLY when the caller's
//      auth email is VERIFIED (decoded.email_verified). Anyone can
//      register a Firebase account with someone else's unregistered
//      email, so an unverified match proves nothing (SKY-003 round 5,
//      Finding 2). The contact must also not already be linked to a
//      DIFFERENT uid — no stealing a link. On a verified match the
//      contact is stamped linkedVia: 'verified_email' and a user whose
//      role is still 'client' is upgraded to the contact's role
//      (sub/designer) — SignIn registers subs/designers as 'client'
//      first because the rules deny an unverified sub/designer
//      self-create.
//   1b. Portal-invite token → the server-issued invitation path. A
//      `portalInvites/{id}` doc whose token matches, is still pending,
//      is unexpired, and names the caller's email is a GC-issued
//      attestation: link the invite's contact, stamp linkedVia:
//      'invite', upgrade the role from the invite/contact, and consume
//      the invite (status 'used'). This is how an invited sub lands in
//      their portal immediately, before they have verified their email.
//   2. No email match and no usable invite → run fuzzy match against
//      name + phone. If candidates score above the threshold, create a
//      `linkReviewQueue/{id}` entry for staff to resolve.
//   3. No candidates at all → no-op. The user can still use the portal; a
//      fresh contact will get created later if needed.
//
// Per docs/decisions.md D-012-h.
// Authorized: caller's Firebase ID token (sub claims their own linkage).
//
// TRUST MODEL (SKY-003 round 6, P2c — stated explicitly, per ChatGPT
// fifth review). Two exceptions to "verified email only" are RETAINED,
// deliberately, with the trust basis for each:
//   (A) Server-issued invitation linking WITHOUT email_verified.
//       Trust basis: the portalInvites doc is a GC-issued capability
//       (token + email + contact + role) created when the GC invited
//       this person; the token is a secret delivered out-of-band to the
//       invitee, and the server validates it is still pending,
//       unexpired, AND names the caller's email. Requiring a verified
//       email first would deadlock onboarding: email verification
//       happens AFTER account creation, and an invited sub must land in
//       their portal (as their role) before verifying. The email match
//       is fail-closed (missing invite email or caller email = NO
//       match) and the expiry is evaluated in every stored form — and
//       a MISSING or unparseable expiry FAILS CLOSED (treated as
//       expired). SKY-003 round 10 (F1) reverses the round-8
//       grandfathering of no-expiry invites: a non-expiring
//       invitation capability is itself the vulnerability. Staff
//       reissue legitimate old invitations with a fresh 30-day expiry.
//   (B) Staff-created associations without verified email (linkedVia
//       'staff' / 'staff_approved', via ensureContactAuth /
//       linkQueueResolveRoute). Trust basis: a staff member (GC/PM —
//       a trusted actor, gated by isGC()/isProjectManager()) attested
//       the association from their own records or in person. It is
//       human attestation, not a self-asserted claim, and it is
//       recorded as 'staff'/'staff_approved' so it is auditable and
//       distinguishable from self-claims. Staff approval also upgrades
//       the user's role (linkQueueResolveRoute, round 6 P2d).
// Everything else self-asserted (unverified email, manual claim with
// no linkedVia) is untrusted and authorizes nothing.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { isSessionAfterCutoff, isDeactivatedProfile } from '../middleware/authMiddleware';
import { isUsableContact } from '../contacts/archivedContact';
import { isInviteExpired } from '../lib/expiry';

interface PostSignupPayload {
  vendorName?: string;
  phone?: string;
  company?: string;
  /** The ?invite=<token> value from the signup URL, if any. */
  inviteToken?: string;
}

/** Map a contact/invite role onto the portal role the user may be upgraded to. Exported for linkQueueResolveRoute (staff approval upgrades the role the same way). */
export function roleFromContactRole(contactRole: string | undefined): 'sub' | 'designer' | 'client' | null {
  switch ((contactRole || '').toLowerCase()) {
    case 'subcontractor':
    case 'sub':
    case 'vendor':
    case 'supplier':
      return 'sub';
    case 'designer':
      return 'designer';
    case 'client':
    case 'homeowner':
      return 'client';
    // team / employee / anything else: NEVER upgrade from here — team
    // roles need admin approval through the pending_team flow.
    default:
      return null;
  }
}

interface FuzzyCandidate {
  contactId: string;
  vendorName: string;
  email?: string;
  phone?: string;
  company?: string;
  matchScore: number;
  matchReasons: string[];
}

// ── Fuzzy match helpers ─────────────────────────────────────────────────

function normalize(s: string | undefined | null): string {
  return (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function normalizePhone(s: string | undefined | null): string {
  return (s || '').replace(/\D/g, '').slice(-10); // last 10 digits
}

/**
 * Jaccard similarity of word sets — coarse but effective for company names.
 * Returns 0..1.
 */
function nameSimilarity(a: string, b: string): number {
  const norm = (s: string) => s.toLowerCase().split(/\s+/).filter(w => w.length > 1);
  const setA = new Set(norm(a));
  const setB = new Set(norm(b));
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  setA.forEach(w => { if (setB.has(w)) inter++; });
  const union = setA.size + setB.size - inter;
  return union ? inter / union : 0;
}

const FUZZY_THRESHOLD = 0.4;

export function registerPostSignupLinkRoute(
  app: Express,
  db: admin.firestore.Firestore,
) {
  app.post('/api/sub/post-signup-link', async (req: any, res: any) => {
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
      const email = decoded.email?.toLowerCase();
      const rawEmail = typeof decoded.email === 'string' ? decoded.email.trim() : '';
      const emailVerified = decoded.email_verified === true;

      const payload = (req.body || {}) as PostSignupPayload;
      const vendorName = (payload.vendorName || decoded.name || '').trim();
      const phoneNorm = normalizePhone(payload.phone);
      const company = (payload.company || '').trim();
      const inviteToken = typeof payload.inviteToken === 'string' ? payload.inviteToken.trim() : '';

      // P0 round 4 (Blocker A): the client can no longer flip its own
      // invite to 'used' (that rule branch was removed with the public
      // read), so the server consumes it. The invite branch (1b) below
      // consumes inside its transaction; the EARLY-RETURN paths
      // (already linked / verified-email match) call this so a presented
      // token never lingers as pending. Only an invite that is pending AND
      // names the caller's email is consumed; best-effort, never fails
      // the request.
      const consumePresentedInvite = async (expectedContactId?: string | null): Promise<void> => {
        if (!inviteToken || !email) return;
        try {
          const snap = await db.collection('portalInvites')
            .where('token', '==', inviteToken)
            .limit(1)
            .get();
          if (snap.empty) return;
          const ref = snap.docs[0].ref;
          await db.runTransaction(async (tx: any) => {
            const cur = await tx.get(ref);
            const inv = cur.exists ? (cur.data() as any) : null;
            if (!inv || inv.status !== 'pending' || inv.token !== inviteToken) return;
            // Wave17: never burn an expired invite or one naming a
            // different contact than the link that just landed.
            if (isInviteExpired(inv.expiresAt)) return;
            if (expectedContactId && typeof inv.contactId === 'string' && inv.contactId
              && inv.contactId !== expectedContactId) return;
            if (String(inv.email || '').toLowerCase().trim() !== email) return;
            tx.update(ref, {
              status: 'used',
              claimedAt: admin.firestore.FieldValue.serverTimestamp(),
              claimedByUid: uid,
            });
          });
        } catch (e: any) {
          console.warn('[post-signup-link] invite consume failed (non-fatal):', e?.message || e);
        }
      };

      // ── 0. Idempotency: skip if the client-side flow already linked.
      // SignIn.tsx runs a client-side email+phone+name matcher; this
      // endpoint runs after that completes and only fills in cases the
      // client matcher missed.
      const userSnap = await db.collection('users').doc(uid).get();
      const existingUser = userSnap.exists ? (userSnap.data() as any) : null;
      // Wave17: deactivated/archived user gets no (re)linking or role upgrade.
      if (existingUser && isDeactivatedProfile(existingUser)) {
        return res.status(403).json({ ok: false, outcome: 'deactivated', error: 'Account is deactivated' });
      }
      if (existingUser?.linkedContactId) {
        await consumePresentedInvite(existingUser.linkedContactId);
        return res.json({
          ok: true,
          outcome: 'already_linked',
          contactId: existingUser.linkedContactId,
          role: existingUser.role || null,
        });
      }

      // Link `uid` to `contactDoc` (verified or invite-proven) and, when
      // the user's role is still 'client', upgrade it to the contact's
      // portal role. The contact must not be linked to a different uid —
      // callers check that before invoking this.
      const linkContact = async (
        contactDoc: admin.firestore.DocumentSnapshot,
        linkedVia: 'verified_email' | 'invite',
      ): Promise<{ contactId: string; role: string | null } | null> => {
        // Wave17: transactional — re-read contact + user inside the tx so
        // a concurrent archive/blacklist/link cannot be raced, and the
        // two writes land together or not at all. Null = abort.
        const ABORT = 'link-tx-abort';
        try {
          return await db.runTransaction(async (tx: any) => {
            const contactSnap = await tx.get(contactDoc.ref);
            if (!contactSnap.exists) throw new Error(ABORT);
            const c = contactSnap.data() as any;
            if (!isUsableContact(c)) throw new Error(ABORT);
            if (c.linkedUserId && c.linkedUserId !== uid) throw new Error(ABORT);
            const userRef = db.collection('users').doc(uid);
            const userSnapNow = await tx.get(userRef);
            const currentUser = userSnapNow.exists ? (userSnapNow.data() as any) : null;
            if (currentUser && isDeactivatedProfile(currentUser)) throw new Error(ABORT);
            if (currentUser?.linkedContactId && currentUser.linkedContactId !== contactDoc.id) {
              throw new Error(ABORT);
            }
            const newRole = roleFromContactRole(c.role);
            tx.update(contactDoc.ref, {
              linkedUserId: uid,
              linkedVia,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
            const userUpdate: Record<string, any> = {
              linkedContactId: contactDoc.id,
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            };
            let role: string | null = currentUser?.role || null;
            if (newRole && newRole !== 'client' && currentUser?.role === 'client') {
              userUpdate.role = newRole;
              role = newRole;
            }
            tx.set(userRef, userUpdate, { merge: true });
            return { contactId: contactDoc.id, role };
          });
        } catch (e: any) {
          if (e?.message === ABORT) return null;
          throw e;
        }
      };

      // Wave17 deterministic review queue: one pending entry per uid,
      // re-calls refresh candidates instead of piling up duplicates.
      const queueForReview = async (candidates: FuzzyCandidate[], source: string): Promise<string> => {
        const ref = db.collection('linkReviewQueue').doc(`signup_${uid}`);
        const data = {
          userId: uid,
          userEmail: email || null,
          userVendorName: vendorName || null,
          userPhone: payload.phone || null,
          userCompany: company || null,
          candidates,
          status: 'pending',
          source,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        };
        await db.runTransaction(async (tx: any) => {
          const cur = await tx.get(ref);
          if (!cur.exists) {
            tx.set(ref, { ...data, createdAt: admin.firestore.FieldValue.serverTimestamp() });
          } else if ((cur.data() as any)?.status === 'pending') {
            tx.update(ref, data);
          } else {
            // Resolved history is audit trail: archive it to a history
            // doc in the same tx, reuse the live slot (dedupe holds).
            const hist = db.collection('linkReviewQueue')
              .doc(`signup_${uid}_h${Date.now()}`);
            tx.set(hist, {
              ...(cur.data() as any),
              archivedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
            tx.set(ref, { ...data, createdAt: admin.firestore.FieldValue.serverTimestamp() });
          }
        });
        return ref.id;
      };

      // ── 1. Email exact match (VERIFIED only) ───────────────────────
      // SKY-003 round 5 (Finding 2): an unverified email match is not a
      // link. Before this, any account registered with someone else's
      // unregistered email was linked straight onto their contact — and
      // the link was then trusted as vendor identity by /api/bids/submit.
      if (email && emailVerified) {
        // Wave17: stored email may be mixed-case (query raw + lower,
        // dedupe) and duplicates must not first-doc-win: >1 usable
        // match = ambiguous, no auto-link (invite path may still
        // resolve by contactId; otherwise queue + 409).
        const variants = [...new Set([rawEmail, email].filter(Boolean))];
        const byId = new Map<string, admin.firestore.DocumentSnapshot>();
        let saturated = false;
        for (const v of variants) {
          const snap = await db.collection('contacts')
            .where('email', '==', v)
            .limit(10)
            .get();
          if (snap.docs.length >= 10) saturated = true;
          snap.docs.forEach((d: any) => byId.set(d.id, d));
        }
        const usable = [...byId.values()].filter((d) => isUsableContact(d.data()));
        if ((usable.length > 1 || (saturated && usable.length >= 1)) && !inviteToken) {
          const queueId = await queueForReview(usable.slice(0, 5).map((d) => {
            const c = d.data() as any;
            return {
              contactId: d.id, vendorName: c.name || '(no name)',
              email: c.email, phone: c.phone, company: c.company,
              matchScore: 1, matchReasons: ['duplicate verified-email contacts — ambiguous'],
            };
          }), 'ambiguous_email');
          return res.status(409).json({
            ok: false, outcome: 'ambiguous_email_match', linkReviewQueueId: queueId,
            error: 'Multiple contacts share this email; staff review required',
          });
        }
        if (usable.length === 1) {
          const contactDoc = usable[0];
          const linkedTo = (contactDoc.data() as any)?.linkedUserId;
          if (linkedTo && linkedTo !== uid) {
            console.warn('[post-signup-link] email match contact already linked to another uid:', contactDoc.id);
          } else {
            const linked = await linkContact(contactDoc, 'verified_email');
            if (linked) {
              await consumePresentedInvite(linked.contactId);
              return res.json({
                ok: true,
                outcome: 'email_match',
                contactId: linked.contactId,
                contactName: (contactDoc.data() as any).name,
                role: linked.role,
              });
            }
          }
        }
      }

      // ── 1b. Portal-invite token (server-issued invitation) ─────────
      // The invite doc is a GC-issued capability: token + email + contact
      // + role, created when the GC invited this person. Validating it
      // server-side (pending, unexpired, email matches the caller) is
      // the attestation that lets an invited sub/designer register as
      // their role BEFORE they have verified their email. An invite
      // whose email does not match the caller, or that is already used
      // or expired, is ignored (falls through to fuzzy) — never an error
      // the user must act on.
      if (inviteToken) {
        const invites = await db.collection('portalInvites')
          .where('token', '==', inviteToken)
          .limit(1)
          .get();
        if (!invites.empty) {
          const inviteDoc = invites.docs[0];
          const inv = inviteDoc.data() as any;
          const inviteEmail = String(inv.email || '').toLowerCase().trim();
          // SKY-003 round 6 (P2c): the expiry is evaluated in EVERY
          // stored form (string / Timestamp / number / Date) — the old
          // check only looked at strings, so a Timestamp expiry never
          // expired. SKY-003 round 10 (F1): a MISSING or unparseable
          // expiry FAILS CLOSED (isInviteExpired returns true) — the
          // round-8 grandfathering of no-expiry invites is reversed.
          // And the email match FAILS CLOSED on any missing value: the
          // old expression (!inviteEmail || !email || ...) accepted a
          // missing invitation email OR a missing caller email as a
          // MATCH — an invite with no recorded email would link any
          // caller.
          const expired = isInviteExpired(inv.expiresAt);
          const emailMatches = inviteEmail !== '' && email !== '' && inviteEmail === email;
          if (inv.status === 'pending' && !expired && emailMatches) {
            // Resolve the contact OUTSIDE the transaction (by the
            // invite's contactId, else by the caller's email). The
            // transaction below re-reads the resolved contact by ref,
            // so a link that lands between the lookup and the
            // transaction is still caught.
            let contactId: string | null = null;
            if (typeof inv.contactId === 'string' && inv.contactId) {
              const c = await db.collection('contacts').doc(inv.contactId).get();
              if (c.exists) contactId = c.id;
            }
            if (!contactId && email) {
              const variants = [...new Set([rawEmail, email].filter(Boolean))];
              const byId = new Map<string, any>();
              let saturated = false;
              for (const v of variants) {
                const byEmail = await db.collection('contacts')
                  .where('email', '==', v)
                  .limit(10)
                  .get();
                if (byEmail.docs.length >= 10) saturated = true;
                byEmail.docs.forEach((d: any) => byId.set(d.id, d));
              }
              const usable = [...byId.values()].filter((d) => isUsableContact(d.data()));
              if (usable.length === 1 && !saturated) contactId = usable[0].id;
            }
            if (contactId) {
              // SKY-003 round 10 (F1): ATOMIC redemption. The old
              // code linked the contact, upgraded the user, and
              // consumed the invite as three separate writes — two
              // callers redeeming the same one-time token at once
              // could BOTH link (each read the invite while it was
              // still pending). Everything now runs inside one
              // transaction: the invite is re-read (still pending,
              // unexpired, email still matches), the contact is
              // re-read (still not linked to another uid), the user
              // is re-read (role decision from current state), and
              // the three writes land together or not at all. A
              // validation abort falls through to the fuzzy path,
              // exactly as a failed invite check did before; only a
              // genuine Firestore error becomes a 500.
              const INVITE_TX_ABORT = 'invite-tx-abort';
              try {
                const linked = await db.runTransaction(async (tx: any) => {
                  const invSnap = await tx.get(inviteDoc.ref);
                  const invNow = invSnap.exists ? (invSnap.data() as any) : null;
                  if (!invNow) throw new Error(INVITE_TX_ABORT);
                  const emailNow = String(invNow.email || '').toLowerCase().trim();
                  // SKY-003 round 12 (Fix 4): the token itself is
                  // re-validated too — invNow.token must equal the
                  // token the caller presented. The lookup searched
                  // FOR the presented token, so a token rotated
                  // between lookup and transaction (staff reissued
                  // the invite, or the old token was revoked) would
                  // otherwise still redeem: the transaction re-read
                  // the document but never compared its token.
                  if (
                    invNow.status !== 'pending'
                    || invNow.token !== inviteToken
                    || isInviteExpired(invNow.expiresAt)
                    || emailNow === '' || emailNow !== email
                  ) throw new Error(INVITE_TX_ABORT);
                  // SKY-003 round 11 (Fix 5 — complete invitation
                  // transaction validation, ChatGPT tenth review): the
                  // contact ID was selected OUTSIDE the transaction. If
                  // the invitation was reassigned (contactId changed)
                  // between the lookup and this transaction, the old
                  // contact must NOT be linked: when the invitation
                  // still names a contactId, it must still name the
                  // selected one.
                  const invContactIdNow = typeof invNow.contactId === 'string' ? invNow.contactId : '';
                  if (invContactIdNow !== '' && invContactIdNow !== contactId) throw new Error(INVITE_TX_ABORT);
                  const contactRef = db.collection('contacts').doc(contactId as string);
                  const contactSnap = await tx.get(contactRef);
                  if (!contactSnap.exists) throw new Error(INVITE_TX_ABORT);
                  const contactData = contactSnap.data() as any;
                  // SKY-003 round 11 (Fix 5): when the contact came
                  // from the email fallback (the invitation names no
                  // contactId), the contact's email must still match
                  // the caller's email inside the transaction — a
                  // contact whose email changed mid-flight is not the
                  // contact the invitation proved.
                  if (invContactIdNow === '') {
                    const contactEmailNow = String(contactData?.email || '').toLowerCase().trim();
                    if (contactEmailNow === '' || contactEmailNow !== email) throw new Error(INVITE_TX_ABORT);
                  }
                  if (!isUsableContact(contactData)) throw new Error(INVITE_TX_ABORT);
                  const linkedTo = contactData?.linkedUserId;
                  if (linkedTo && linkedTo !== uid) throw new Error(INVITE_TX_ABORT);
                  const userRef = db.collection('users').doc(uid);
                  const userSnap = await tx.get(userRef);
                  const currentUser = userSnap.exists ? (userSnap.data() as any) : null;
                  // SKY-003 round 11 (Fix 5): the user is re-read, but
                  // an existing conflicting linkedContactId was never
                  // checked again before the user update. Two different
                  // invitations targeting conflicting associations for
                  // the same UID could both pass the top idempotency
                  // check before either linked, and the second would
                  // silently overwrite the first. Abort if the user is
                  // already linked to a DIFFERENT contact; allow if it
                  // already names this contact (idempotent re-run).
                  if (currentUser && isDeactivatedProfile(currentUser)) throw new Error(INVITE_TX_ABORT);
                  const currentLinked = currentUser?.linkedContactId;
                  if (currentLinked && currentLinked !== contactId) throw new Error(INVITE_TX_ABORT);
                  // Prefer the CONTACT's role for the upgrade; fall
                  // back to the invite's recorded role when the
                  // contact has none.
                  const newRole = roleFromContactRole(contactData.role || invNow.role);
                  const contactUpdate: Record<string, any> = {
                    linkedUserId: uid,
                    linkedVia: 'invite',
                    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                  };
                  // Wave17: invite role stamp allowlist — never raw
                  // (an invite with role 'admin' must not stamp admin).
                  const stampRole = roleFromContactRole(invNow.role);
                  if (!contactData.role && stampRole) contactUpdate.role = stampRole;
                  tx.update(contactRef, contactUpdate);
                  const userUpdate: Record<string, any> = {
                    linkedContactId: contactId,
                    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
                  };
                  let role: string | null = currentUser?.role || null;
                  if (newRole && newRole !== 'client' && currentUser?.role === 'client') {
                    userUpdate.role = newRole;
                    role = newRole;
                  }
                  tx.set(userRef, userUpdate, { merge: true });
                  // Consume the invite so the one-time token cannot be reused.
                  tx.update(inviteDoc.ref, {
                    status: 'used',
                    claimedAt: admin.firestore.FieldValue.serverTimestamp(),
                    claimedByUid: uid,
                  });
                  return { contactId: contactId as string, contactName: contactData.name, role };
                });
                return res.json({
                  ok: true,
                  outcome: 'invite_match',
                  contactId: linked.contactId,
                  contactName: linked.contactName,
                  role: linked.role,
                });
              } catch (e: any) {
                if (e?.message === INVITE_TX_ABORT) {
                  // The invite is no longer redeemable (used, expired,
                  // email changed, contact linked elsewhere, or contact
                  // gone) — fall through to the fuzzy path, as before.
                  // A concurrent redeemer already won; staff can
                  // reconcile via the link review queue.
                  console.warn('[post-signup-link] invite no longer redeemable in transaction:', inviteDoc.id);
                } else {
                  throw e;
                }
              }
            }
          }
        }
      }

      // ── 2. Fuzzy match: name similarity + phone match ───────────────
      // Pull all contacts marked as subs (role sub / subcontractor / vendor)
      // and compute similarity. For larger contact lists, replace with a
      // proper search index (Algolia / Typesense) in Phase 2.
      const subContacts = await db.collection('contacts')
        .where('role', 'in', ['sub', 'subcontractor', 'vendor', 'supplier'])
        .get();

      const candidates: FuzzyCandidate[] = [];
      for (const c of subContacts.docs) {
        const d = c.data() as any;
        if (d.linkedUserId || !isUsableContact(d)) continue;
        const cPhoneNorm = normalizePhone(d.phone);
        const reasons: string[] = [];
        let score = 0;

        if (phoneNorm && cPhoneNorm && phoneNorm === cPhoneNorm) {
          score += 0.7;
          reasons.push('phone match');
        }

        const nameScore = vendorName && d.name
          ? nameSimilarity(vendorName, String(d.name))
          : 0;
        if (nameScore > 0.3) {
          score += nameScore * 0.5;
          reasons.push(`name similarity ${nameScore.toFixed(2)}`);
        }

        const companyScore = company && d.company
          ? nameSimilarity(company, String(d.company))
          : 0;
        if (companyScore > 0.3) {
          score += companyScore * 0.3;
          reasons.push(`company similarity ${companyScore.toFixed(2)}`);
        }

        if (score >= FUZZY_THRESHOLD) {
          candidates.push({
            contactId: c.id,
            vendorName: d.name || '(no name)',
            email: d.email,
            phone: d.phone,
            company: d.company,
            matchScore: Math.min(1, score),
            matchReasons: reasons,
          });
        }
      }

      candidates.sort((a, b) => b.matchScore - a.matchScore);
      const top = candidates.slice(0, 5);

      // ── 3. Queue for staff review, or no-op ────────────────────────
      if (top.length === 0) {
        return res.json({ ok: true, outcome: 'no_match' });
      }

      const queueId = await queueForReview(top, 'fuzzy_signup');
      return res.json({
        ok: true,
        outcome: 'queued_for_review',
        linkReviewQueueId: queueId,
        candidateCount: top.length,
      });
    } catch (e: any) {
      console.error('post-signup-link error:', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });
}
