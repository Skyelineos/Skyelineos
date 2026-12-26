#!/usr/bin/env node
/**
 * P0 round 4 (Blocker A) — revoke every outstanding portal invite.
 *
 * WHY: until this round `portalInvites` had `allow read: if true`, so anyone
 * (anonymous included) could LIST the collection and read every token +
 * invitee email. A token is the invitation capability (it lets the holder
 * register and auto-link to the invitee's contact before verifying email),
 * so EVERY invite that was still `pending` while that rule was live must be
 * treated as COMPROMISED — even after the rule is fixed, a token harvested
 * earlier still redeems via POST /api/sub/post-signup-link.
 *
 * WHAT IT DOES (per pending invite):
 *   status        → 'revoked'
 *   token         → deleted  (so the old value can never match a lookup)
 *   revokedAt     → serverTimestamp
 *   revokedReason → 'p0-round4-public-read-exposure'
 * and prints a reissue list (invite id, contactId, role, channel) — NEVER the
 * token, and emails are masked. Staff then reissue fresh invites from the
 * app ("Invite to portal" on each contact), which mints a new token with a
 * fresh 30-day expiry.
 *
 * Non-pending invites (used / revoked / expired-by-status) are left alone.
 * Idempotent: a second run finds nothing pending (or only invites created
 * after the first run — see the runbook about deploy ordering).
 *
 * ── Setup ────────────────────────────────────────────────────────────────────
 *   Auth: Application Default Credentials
 *     gcloud auth application-default login
 *   or GOOGLE_APPLICATION_CREDENTIALS=<service-account.json>
 *   Env: FIREBASE_PROJECT_ID (defaults to 'skyelineos' = PROD)
 *
 * ── Flags ────────────────────────────────────────────────────────────────────
 *   (default)        DRY RUN — list what would be revoked; write nothing.
 *   --apply          actually write the revocations.
 *   --confirm-prod   required with --apply against the prod project id.
 *
 * ── Usage ────────────────────────────────────────────────────────────────────
 *   FIREBASE_PROJECT_ID=skyelineos-staging node scripts/revoke-pending-portal-invites.mjs
 *   FIREBASE_PROJECT_ID=skyelineos-staging node scripts/revoke-pending-portal-invites.mjs --apply
 *   FIREBASE_PROJECT_ID=skyelineos node scripts/revoke-pending-portal-invites.mjs              # prod dry run
 *   FIREBASE_PROJECT_ID=skyelineos node scripts/revoke-pending-portal-invites.mjs --apply --confirm-prod
 *
 * DO NOT run --apply against prod from an agent session. Operator only, at
 * deploy time (see docs/isolation-summary.md "P0 round 4" → token plan).
 */

import admin from 'firebase-admin';

const APPLY = process.argv.includes('--apply');
const CONFIRM_PROD = process.argv.includes('--confirm-prod');
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'skyelineos';
const REASON = 'p0-round4-public-read-exposure';

if (APPLY && PROJECT_ID === 'skyelineos' && !CONFIRM_PROD) {
  console.error('Refusing to --apply against FIREBASE_PROJECT_ID=skyelineos (prod) without --confirm-prod.');
  process.exit(1);
}

/** a***@example.com — enough to recognise, not enough to harvest. */
function maskEmail(email) {
  const e = String(email || '').trim();
  const at = e.indexOf('@');
  if (at <= 0) return e ? '***' : '';
  return `${e[0]}***${e.slice(at)}`;
}

console.log('── Revoke pending portal invites (P0 round 4) ──');
console.log(`Project: ${PROJECT_ID}`);
console.log(`Mode:    ${APPLY ? 'APPLY (writes enabled)' : 'DRY RUN (no writes)'}`);
if (PROJECT_ID === 'skyelineos') console.log('WARNING: PRODUCTION project');
console.log('');

admin.initializeApp({ projectId: PROJECT_ID, credential: admin.credential.applicationDefault() });
const db = admin.firestore();

async function run() {
  const snap = await db.collection('portalInvites').where('status', '==', 'pending').get();
  console.log(`Pending invites found: ${snap.size}`);
  const reissue = [];
  let batch = db.batch();
  let inBatch = 0;
  let written = 0;
  for (const doc of snap.docs) {
    const d = doc.data() || {};
    reissue.push({
      inviteId: doc.id,
      contactId: d.contactId || '',
      role: d.role || '',
      channel: d.email ? 'email' : (d.phone ? 'sms' : 'unknown'),
      email: maskEmail(d.email),
    });
    if (APPLY) {
      batch.update(doc.ref, {
        status: 'revoked',
        token: admin.firestore.FieldValue.delete(),
        revokedAt: admin.firestore.FieldValue.serverTimestamp(),
        revokedReason: REASON,
      });
      inBatch++;
      if (inBatch === 400) {
        await batch.commit();
        written += inBatch;
        batch = db.batch();
        inBatch = 0;
      }
    }
  }
  if (APPLY && inBatch > 0) {
    await batch.commit();
    written += inBatch;
  }

  console.log('');
  console.log('Reissue list (send a fresh invite to each contact from the app):');
  console.log('inviteId,contactId,role,channel,email');
  for (const r of reissue) console.log([r.inviteId, r.contactId, r.role, r.channel, r.email].join(','));
  console.log('');
  console.log(APPLY ? `Revoked: ${written}` : `Would revoke: ${reissue.length} (dry run — re-run with --apply)`);
}

run().catch((e) => {
  console.error('Failed:', e?.message || e);
  process.exit(1);
});
