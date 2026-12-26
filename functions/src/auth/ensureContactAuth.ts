// Firestore trigger that mirrors every contact (with an email) into a
// Firebase Auth account. When a contact is created or updated:
//   - If the contact already has a `linkedUserId`, do nothing.
//   - Otherwise look up the email in Firebase Auth.
//     - Match found → just link the existing UID onto the contact.
//     - No match:
//         • On a brand-new contact (a deliberate add) → create an Auth
//           account, email the person a portal invite (a password-set link),
//           and link it. This is the "invite to create a portal" flow.
//         • On an update/backfill of an existing contact → bail (we don't
//           bulk-invite the historical rolodex; they self-sign-up or get
//           linked when an account already exists).
//   - Write `linkedUserId` back onto the contact so this is idempotent.
//
// This runs as a Firestore trigger (not a callable) so the org IAM
// allUsers-invoker restriction that blocked our earlier delete-user
// function doesn't apply.

import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { defineSecret } from 'firebase-functions/params';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { Resend } from 'resend';
import { isUsableContact } from '../contacts/archivedContact';

if (!admin.apps.length) admin.initializeApp();
const db = admin.firestore();

const RESEND_API_KEY = defineSecret('RESEND_API_KEY');
const APP_BASE_URL = defineSecret('APP_BASE_URL'); // e.g. https://skyelineos.web.app

function deriveUserRole(contactRole: string | undefined): string {
  switch ((contactRole || '').toLowerCase()) {
    case 'client':
    case 'homeowner':
      return 'client';
    case 'designer':
      return 'designer';
    case 'team':
    case 'employee':
      // Per docs/decisions.md §D-001 + ROLE_AUDIT.md: `pending_team` was a dead-letter
      // state — no UI ever recognized it, so anyone tagged `team` or `employee` got
      // stuck with no portal. Routing to `pending_gc` puts them on the existing
      // pending-approval screen, where the admin can promote them to `gc` or
      // `projectManager`.
      return 'pending_gc';
    case 'subcontractor':
    case 'sub':
    case 'vendor':
    case 'supplier':
    default:
      return 'sub';
  }
}

// Only these contact roles get a proactive portal invite when newly added (or
// when invited for bids — bid invitees are added as `subcontractor` contacts).
//
// Clients/homeowners are deliberately NOT auto-invited: many are early-stage
// leads who aren't ready for a portal yet. They're invited EXPLICITLY from the
// UI instead — the "Send portal invite" opt-in on contact creation and the
// "Invite to portal" button both send a templated SendGrid email via the
// /api/send-portal-invite route. Vendors, suppliers, and internal team are not
// auto-invited either.
const INVITE_ROLES = new Set(['subcontractor', 'sub', 'designer']);
function shouldInvite(contactRole: string | undefined): boolean {
  return INVITE_ROLES.has((contactRole || '').toLowerCase());
}

function inviteEmailHtml(name: string, link: string, base: string): string {
  return `
  <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #222;">
    <h2 style="color:#141414; margin:0 0 8px;">Welcome to the Skyeline Homes portal</h2>
    <p style="font-size:15px; line-height:1.5;">Hi ${name || 'there'}, you've been added to the Skyeline Homes portal. Set your password to activate your account and get access to your project.</p>
    <div style="margin: 24px 0;">
      <a href="${link}" style="background:#C9A96E;color:#141414;text-decoration:none;padding:14px 28px;border-radius:6px;font-weight:600;display:inline-block;font-size:15px;">Set your password</a>
    </div>
    <p style="font-size:13px; color:#666; line-height:1.5;">After setting your password, sign in any time at <a href="${base}/sign-in" style="color:#8a6a3a;">${base}/sign-in</a> — you'll land in your portal automatically.</p>
    <p style="font-size:12px; color:#999; margin-top:24px;">— Skyeline Homes</p>
  </div>`;
}

/** Create the Auth account for a brand-new contact and email them a portal invite. */
async function createAccountAndInvite(email: string, name: string): Promise<string | null> {
  const created = await admin.auth().createUser({
    email,
    emailVerified: false,
    displayName: name || undefined,
  });
  const uid = created.uid;

  // Send the invite (a working password-set link that lands them in the portal).
  try {
    const apiKey = RESEND_API_KEY.value();
    const base = APP_BASE_URL.value() || 'https://skyelineos.web.app';
    if (!apiKey) {
      console.warn('[ensureContactAuth] RESEND_API_KEY not configured — account created but invite not emailed for', email);
      return uid;
    }
    // Continue URL must be an authorized domain in Firebase Auth settings.
    const link = await admin.auth().generatePasswordResetLink(email, { url: `${base}/sign-in` });
    const resend = new Resend(apiKey);
    const { error: resendError } = await resend.emails.send({
      from: 'Skyeline Homes <tyler@skyelinehomes.com>',
      to: email,
      subject: "You're invited to the Skyeline Homes portal",
      text: `Hi ${name || 'there'},\n\nYou've been added to the Skyeline Homes portal. Set your password to activate your account:\n${link}\n\nAfter that, sign in any time at ${base}/sign-in — you'll land in your portal automatically.\n\n— Skyeline Homes`,
      html: inviteEmailHtml(name, link, base),
    });
    if (resendError) throw new Error(resendError.message);
  } catch (err) {
    console.error('[ensureContactAuth] invite email failed for', email, err);
  }
  return uid;
}

export const ensureContactAuthAccount = onDocumentWritten(
  { document: 'contacts/{contactId}', memory: '512MiB', secrets: [RESEND_API_KEY, APP_BASE_URL] },
  async (event) => {
    const after = event.data?.after?.data() as any;
    if (!after) return; // deleted
    if (after.linkedUserId) return; // already linked
    if (!isUsableContact(after)) return; // wave17 skip archived/blacklisted
    const email = String(after.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) return;

    const isCreate = !event.data?.before?.exists;

    let uid: string | null = null;
    let createdByTrigger = false;
    try {
      const existing = await admin.auth().getUserByEmail(email);
      // SKY-003 round 5 (Finding 2): an existing Auth account whose
      // email is NOT verified must NOT be linked onto this contact.
      // Anyone can register a Firebase account with someone else's
      // unregistered email — linking it here would hand the victim's
      // contact (and, through it, vendor identity in /api/bids/submit)
      // to the attacker. The link happens later, once they verify: the
      // AuthContext recovery / post-signup-link path re-checks the
      // verified flag server-side.
      if (!existing.emailVerified) {
        console.warn('[ensureContactAuth] existing Auth account for', email, 'is unverified — not linking');
        return;
      }
      uid = existing.uid;
    } catch (err: any) {
      if (err?.code !== 'auth/user-not-found') {
        console.error('[ensureContactAuth] getUserByEmail failed:', err);
        return;
      }
    }

    if (!uid) {
      // No Auth account yet. Only proactively create + invite for a brand-new
      // contact (a deliberate add). For updates / backfill of the historical
      // rolodex we don't bulk-invite — let them self-sign-up.
      if (!isCreate) return;
      // Only subs, clients, and designers get auto-invited — not vendors,
      // suppliers, or internal team.
      if (!shouldInvite(after.role)) return;
      try {
        uid = await createAccountAndInvite(email, after.name || '');
        createdByTrigger = true;
      } catch (err) {
        console.error('[ensureContactAuth] createUser failed:', err);
        return;
      }
      if (!uid) return;
    }

    // Ensure /users/{uid} exists. Do not clobber an existing user doc —
    // an admin may have already set a custom role.
    const userRef = db.collection('users').doc(uid);
    const userSnap = await userRef.get();
    if (!userSnap.exists) {
      await userRef.set({
        email,
        name: after.name || '',
        role: deriveUserRole(after.role),
        linkedContactId: event.params.contactId,
        active: true,
        status: 'active',
        createdAt: FieldValue.serverTimestamp(),
        createdBy: 'system:ensureContactAuth',
      });
    } else if (!(userSnap.data() as any).linkedContactId) {
      await userRef.set(
        {
          linkedContactId: event.params.contactId,
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    }

    // Write the uid back onto the contact so this is a no-op next time.
    // linkedVia records HOW the link was proven — /api/bids/submit only
    // trusts a contact link whose provenance is one of the trusted
    // values (SKY-003 round 5, Finding 3). An account this trigger just
    // created for the contact's email is staff-attested (the GC created
    // the contact); a pre-existing account was only linked because its
    // email is verified.
    await event.data!.after!.ref.update({
      linkedUserId: uid,
      linkedVia: createdByTrigger ? 'staff' : 'verified_email',
      hasPortalAccess: true,
      updatedAt: FieldValue.serverTimestamp(),
    });
  },
);
