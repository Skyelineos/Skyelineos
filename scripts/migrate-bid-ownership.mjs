#!/usr/bin/env node
/**
 * SKY-003 quick-wins — P6 legacy migration (round-7 rewrite).
 *
 * Backfills the three classes of production data that the round-6/7
 * fail-closed award/submit paths strand until they are fixed:
 *   1. Contacts with `linkedUserId` but no trusted `linkedVia`
 *      (legacy links — authorize nothing until re-proven).
 *   2. Bids without `subUserId` (invisible in My Bids; award may fail
 *      on stale/conflicting identifiers).
 *   3. Bids without `bidRequestId` / `projectId`, and bid requests
 *      without a `vendors` array (award requires a valid request with
 *      invited vendors — round 6 P3d, round 7 P1 D1).
 *
 * SAFETY — read this before running:
 *   - DRY RUN IS THE DEFAULT. It reads only and writes NOTHING — no run
 *     doc, no queue entries, no stamps. `--apply` is required to write,
 *     and `--apply` additionally requires `--confirm-backup` (take a
 *     Firestore export first) and Tyler's yes on the plan.
 *   - `--project` is REQUIRED. The production project (`skyelineos`)
 *     is refused unless `--allow-production` is also passed.
 *   - Run against STAGING first; production only after staging is clean.
 *   - Idempotent: re-running is a no-op for already-fixed docs.
 *   - Every applied change is written to a `migrationRuns/{runId}` audit
 *     doc (what changed, old value, new value, proof basis, timestamp,
 *     operator) plus one `migrationRuns/{runId}/flagged/{kind}__{id}`
 *     doc per flagged item. Unproven links ALSO get a `linkReviewQueue`
 *     entry (source 'migration') for staff resolution.
 *   - Exit code 0 = clean (no flagged items); 1 = flagged items remain
 *     (staff reconciliation needed); 2 = usage / init error.
 *
 * Usage:
 *   node scripts/migrate-bid-ownership.mjs --project <staging|prod> [--apply --confirm-backup [--allow-production]]
 *   node scripts/migrate-bid-ownership.mjs --help
 *
 * Auth: Application Default Credentials (gcloud auth application-default
 * login) or GOOGLE_APPLICATION_CREDENTIALS pointing at a service account
 * key with Firestore admin access.
 *
 * This file is also importable: the phase functions, arg parser, and
 * ChunkedWriter are exported for the test driver
 * (scripts/migrate-bid-ownership.test.mjs), which proves the logic
 * against an in-memory fake Firestore — including that a committed
 * batch is never reused.
 */
import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { getAuth } from 'firebase-admin/auth';

export const TRUSTED_LINKED_VIA = new Set(['verified_email', 'invite', 'staff', 'staff_approved']);
export const PRODUCTION_PROJECT_ID = 'skyelineos';
export const BATCH_LIMIT = 400;
// SKY-003 round 14 (Fix 4): schema version stamped into
// system/bidMigration on a completed --apply run; the deploy
// workflow requires it before deploying migration-dependent rules.
export const MIGRATION_SCHEMA_VERSION = 1;

// P0 round 2 / P1: the system/bidMigration marker body. `complete` /
// status 'complete' ONLY when no items were flagged; a run with flagged
// items is recorded with status 'flagged' and complete: false so the
// deploy gate (.github/workflows/deploy-on-push.yml) refuses it.
export function buildMigrationMarker({ runId, project, flaggedCount, now = new Date() }) {
  const flagged = Number.isInteger(flaggedCount) && flaggedCount >= 0 ? flaggedCount : NaN;
  if (Number.isNaN(flagged)) throw new Error('buildMigrationMarker: flaggedCount must be a non-negative integer');
  const complete = flagged === 0;
  return {
    schemaVersion: MIGRATION_SCHEMA_VERSION,
    runId,
    project,
    completedAt: now.toISOString(),
    flagged,
    complete,
    status: complete ? 'complete' : 'flagged',
  };
}

const USAGE = `Usage: node scripts/migrate-bid-ownership.mjs --project <id> [--apply --confirm-backup [--allow-production]]
  --project <id>        Firebase project id (REQUIRED; never defaults).
  --apply               Write changes. Without it, this is a DRY RUN: reads
                        only, writes nothing, prints the inventory + plan.
  --confirm-backup      Required with --apply: confirms a Firestore export
                        (backup) was taken before writing.
  --allow-production    Required when --project is the production project
                        (${PRODUCTION_PROJECT_ID}).
  --help                Show this usage.`;

// ── CLI parsing / validation ──────────────────────────────────────────────

export function parseArgs(argv) {
  const args = { project: null, apply: false, allowProduction: false, confirmBackup: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--project') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error('--project requires a project id value');
      args.project = v;
    } else if (a === '--apply') args.apply = true;
    else if (a === '--allow-production') args.allowProduction = true;
    else if (a === '--confirm-backup') args.confirmBackup = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return args;
}

export function validateArgs(args) {
  if (args.help) return;
  if (!args.project) {
    throw new Error('--project is required — refusing to run without an explicit project.\n' + USAGE);
  }
  if (args.project === PRODUCTION_PROJECT_ID && !args.allowProduction) {
    throw new Error(
      `Refusing to run against the production project (${PRODUCTION_PROJECT_ID}) without --allow-production.\n` +
      'Run against staging first, or re-run with --allow-production (and Tyler\'s yes).',
    );
  }
  if (args.apply && !args.confirmBackup) {
    throw new Error(
      '--apply requires --confirm-backup: take a Firestore export (backup) first, then re-run with --confirm-backup.',
    );
  }
}

// ── Chunked writes — a committed batch is NEVER reused ────────────────────
// (Round-6 draft bug: it reused one WriteBatch after committing it at
// the 400-write threshold. A committed batch cannot be reused — the
// Firestore SDK throws. This writer commits, then swaps in a FRESH
// batch before staging another write.)

export class ChunkedWriter {
  constructor(db) {
    this.db = db;
    this.batch = db.batch();
    this.pending = 0;
    this.commits = 0;
    this.writes = 0;
  }

  async update(ref, data) {
    this.batch.update(ref, data);
    this.pending += 1;
    this.writes += 1;
    if (this.pending >= BATCH_LIMIT) await this.flush();
  }

  async flush() {
    if (this.pending === 0) return;
    await this.batch.commit();
    this.commits += 1;
    // Fresh batch — the committed one is never touched again.
    this.batch = this.db.batch();
    this.pending = 0;
  }
}

// ── Shared context ────────────────────────────────────────────────────────

function makeCtx({ db, auth, apply, runId }) {
  return {
    db,
    auth,
    apply,
    runId,
    writer: new ChunkedWriter(db),
    planned: [], // { kind, docPath, change, proof } — what would/will change
    flagged: [], // { kind, id, detail } — staff reconciliation
    changes: [], // applied changes (apply mode only, for the audit doc)
    queueEntries: [], // linkReviewQueue entries created (apply mode only)
  };
}

function logChange(ctx, kind, docPath, change, proof) {
  ctx.planned.push({ kind, docPath, change, proof });
}
function flag(ctx, kind, id, detail) {
  ctx.flagged.push({ kind, id, detail });
}
function recordApplied(ctx, kind, docPath, field, oldValue, newValue, proof) {
  ctx.changes.push({ kind, docPath, field, oldValue: oldValue ?? null, newValue: newValue ?? null, proof, at: new Date().toISOString() });
}

const str = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

// ── Expiry parsing (mirrors functions/src/lib/expiry.ts parseExpiryMs) ──
// SKY-003 round 11 (small item, ChatGPT tenth review): the phase-0
// inventory listed only missing/null/empty expiries, but the shared
// parser rejects EVERY invalid form (unparseable string, NaN/Infinity
// number, invalid Date, throwing/non-numeric toMillis/toDate, wrong
// type) — and both redemption paths fail closed on all of them. The
// inventory must identify ALL of them, or the staff reissue queue
// misses invitations that are already dead. This JS copy must stay in
// sync with expiry.ts; the driver tests pin the same forms both sides
// accept/reject. Returns epoch millis, or null when the value is not a
// valid expiry in any form the parser accepts.
export function parseExpiryMsJs(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value?.toMillis === 'function') {
    try {
      const t = value.toMillis();
      return typeof t === 'number' && Number.isFinite(t) ? t : null;
    } catch {
      return null;
    }
  }
  if (typeof value?.toDate === 'function') {
    try {
      const d = value.toDate();
      return d instanceof Date && Number.isFinite(d.getTime()) ? d.getTime() : null;
    } catch {
      return null;
    }
  }
  return null;
}

// ── Phase 0 — Inventory (read-only, always) ──────────────────────────────

export async function phase0Inventory(db) {
  const inv = {
    bids: 0, noOwner: [], noRequest: [], noProject: [], conflict: [],
    contacts: 0, unprovenLinks: [],
    requests: 0, requestsNoVendors: [],
    // SKY-003 round 8 (invitation TTL), REVERSED round 10 (F1),
    // WIDENED round 11 (small item): portal invites whose expiry is
    // INVALID in ANY form the shared parser rejects — not just
    // missing/null/empty, but unparseable strings, NaN/Infinity
    // numbers, invalid Dates, throwing toMillis/toDate, and wrong
    // types (see parseExpiryMsJs above, mirroring expiry.ts). They NO
    // LONGER redeem: postSignupLinkRoute fails closed on any invalid
    // expiry (treated as expired). This list is the staff reissue
    // queue — reissue each one (which stamps a fresh 30-day expiry)
    // or revoke it. Used/revoked invites are not listed (they can no
    // longer be redeemed). New invites are NOT listed:
    // createPortalInvite always stamps expiresAt = now + 30 days.
    // The field name is kept (established reissue-queue name) even
    // though the list now covers every invalid form, not just missing.
    invitesNoExpiry: [],
    // SKY-003 round 9 (f), redemption CLOSED round 10 (F1), WIDENED
    // round 11 (small item): the magic-link token docs in
    // bidInviteTokens are a SECOND non-expiring invitation surface
    // the portal-invite scan misses. bidTokenEndpoint now returns 410
    // Gone for a token doc with ANY invalid expiry (same parser), so
    // a legacy token doc with a malformed expiry can no longer be
    // redeemed either — but the list is still the staff reissue/revoke
    // queue, since the vendor's link is dead until reissued. Listed
    // ONLY while its vendor still has not responded — the token doc's
    // projectId/bidRequestId/vendorIndex join to the bid request's
    // vendors[] row, and rows with bidStatus 'submitted' or 'declined'
    // are skipped (the link is spent either way). Token docs whose
    // request or vendor row cannot be found are listed too — staff
    // should revoke what they cannot explain, not silently drop it.
    // The token VALUE is never printed here (the doc id IS the bearer
    // token); staff find the token by project + request + vendor
    // index. Nothing is auto-revoked or reissued by this migration.
    // The field name is kept (established reissue-queue name) even
    // though the list now covers every invalid form, not just missing.
    bidTokensNoExpiry: [],
  };
  const bids = await db.collection('bids').get();
  inv.bids = bids.docs.length;
  for (const d of bids.docs) {
    const b = d.data() || {};
    if (!str(b.subUserId)) inv.noOwner.push(d.id);
    if (!str(b.bidRequestId)) inv.noRequest.push(d.id);
    if (!str(b.projectId)) inv.noProject.push(d.id);
    // Cheap conflict signal (no reads): subUserId vs subId disagree.
    if (str(b.subUserId) && str(b.subId) && b.subUserId !== b.subId) inv.conflict.push(d.id);
  }
  const contacts = await db.collection('contacts').get();
  inv.contacts = contacts.docs.length;
  for (const d of contacts.docs) {
    const c = d.data() || {};
    if (str(c.linkedUserId) && !TRUSTED_LINKED_VIA.has(str(c.linkedVia) || '')) inv.unprovenLinks.push(d.id);
  }
  const requests = await db.collectionGroup('bidRequests').get();
  inv.requests = requests.docs.length;
  for (const d of requests.docs) {
    const r = d.data() || {};
    if (!Array.isArray(r.vendors) || r.vendors.length === 0) inv.requestsNoVendors.push(d.ref.path);
  }
  const invites = await db.collection('portalInvites').get();
  for (const d of invites.docs) {
    const v = d.data() || {};
    if ((v.status === 'pending' || !v.status) && parseExpiryMsJs(v.expiresAt) === null) {
      inv.invitesNoExpiry.push(d.ref.path);
    }
  }
  const tokens = await db.collection('bidInviteTokens').get();
  for (const d of tokens.docs) {
    const t = d.data() || {};
    if (parseExpiryMsJs(t.expiresAt) !== null) continue;
    const detail = {
      projectId: str(t.projectId),
      bidRequestId: str(t.bidRequestId),
      vendorIndex: typeof t.vendorIndex === 'number' ? t.vendorIndex : null,
      vendorEmail: null,
      vendorName: null,
    };
    let live = true;
    if (detail.projectId && detail.bidRequestId && detail.vendorIndex !== null) {
      const brSnap = await db.collection('projects').doc(detail.projectId).collection('bidRequests').doc(detail.bidRequestId).get();
      const br = brSnap.exists ? brSnap.data() || {} : null;
      const row = Array.isArray(br?.vendors) ? br.vendors[detail.vendorIndex] : undefined;
      if (row) {
        detail.vendorEmail = str(row.email);
        detail.vendorName = str(row.vendorName);
        if (row.bidStatus === 'submitted' || row.bidStatus === 'declined') live = false;
      }
    }
    if (live) inv.bidTokensNoExpiry.push(detail);
  }
  return inv;
}

// ── Phase 1 — Legacy-link audit ───────────────────────────────────────────
// Stamp linkedVia ONLY on proof (verified email / used invite), in that
// order. Anything unproven is flagged for staff — never auto-blessed.
// Staff attestation (proof kind 'staff') is a MANUAL step: the audit
// flags the link and a linkReviewQueue entry is created (apply mode);
// a staff member stamps linkedVia: 'staff' from their own records.

export async function phase1LinkAudit(db, auth, ctx) {
  const contacts = await db.collection('contacts').get();
  for (const d of contacts.docs) {
    const c = d.data() || {};
    const linkedUserId = str(c.linkedUserId);
    if (!linkedUserId || TRUSTED_LINKED_VIA.has(str(c.linkedVia) || '')) continue;
    let via = null;
    let proof = null;
    // Proof 1 — verified email: the linked user's Auth record has
    // emailVerified === true AND its email equals the contact's email.
    try {
      const authUser = await auth.getUser(linkedUserId);
      if (
        authUser?.emailVerified === true &&
        typeof authUser.email === 'string' &&
        typeof c.email === 'string' &&
        authUser.email.toLowerCase().trim() === c.email.toLowerCase().trim()
      ) {
        via = 'verified_email';
        proof = 'verified-email match (Auth emailVerified + email equals contact email)';
      }
    } catch {
      // No Auth record — not verified-email proof; try the invite.
    }
    // Proof 2 — used invite: a portalInvites doc names this contact,
    // was claimed by this uid, and is used.
    if (!via) {
      const inv = await db
        .collection('portalInvites')
        .where('contactId', '==', d.id)
        .where('claimedByUid', '==', linkedUserId)
        .where('status', '==', 'used')
        .limit(1)
        .get();
      if (!inv.empty) {
        via = 'invite';
        proof = 'used portal invite (contactId + claimedByUid + status used)';
      }
    }
    if (via) {
      // SKY-003 round 8 (F5): record the proof in-memory. Phase 1's
      // stamp is staged in the writer and not flushed until after
      // phase 4, so phase 4 cannot see it in the store — without this
      // set, phase 4 would treat an invite-proven link as unproven
      // and flag/reject it. The proof is what matters, not the write.
      // (Dry run behaves the same: the proof is determined whether or
      // not the stamp is written.)
      if (!ctx.provenLinkContactIds) ctx.provenLinkContactIds = new Set();
      ctx.provenLinkContactIds.add(d.id);
      logChange(ctx, 'link', d.ref.path, `linkedVia -> ${via}`, proof);
      if (ctx.apply) {
        await ctx.writer.update(d.ref, { linkedVia: via, migrationRunId: ctx.runId });
        recordApplied(ctx, 'link', d.ref.path, 'linkedVia', c.linkedVia ?? null, via, proof);
      }
    } else {
      flag(ctx, 'link', d.id, `linkedUserId ${linkedUserId} has no proof — staff attestation required (verify the association from the job file or in person, then stamp linkedVia: 'staff')`);
      if (ctx.apply) {
        // Dedupe: if a pending migration queue entry already exists for
        // this contact, do not queue it again (keeps repeat runs clean).
        // Single-field query only (auto-indexed); source/status are
        // filtered in code so no composite index is needed.
        const existing = await db.collection('linkReviewQueue').where('contactId', '==', d.id).get();
        const alreadyQueued = existing.docs.some(
          (q) => q.data().source === 'migration' && q.data().status === 'pending',
        );
        if (alreadyQueued) {
          ctx.queueEntries.push({
            contactId: d.id,
            note: 'Already queued by an earlier migration run — not re-queued.',
          });
        } else {
          const qref = await db.collection('linkReviewQueue').add({
            source: 'migration',
            migrationRunId: ctx.runId,
            contactId: d.id,
            userId: linkedUserId,
            userEmail: typeof c.email === 'string' ? c.email : null,
            status: 'pending',
            reason: 'Legacy contact link has no proof (no verified email, no used invite) — staff attestation required.',
            createdAt: FieldValue.serverTimestamp(),
          });
          ctx.queueEntries.push({ queueId: qref.id, contactId: d.id });
        }
      }
    }
  }
}

// ── Phase 2 — Bid ownership backfill ──────────────────────────────────────
// For each bid without subUserId, resolve with the round-6/7 resolver
// logic: subId → user doc; trusted contact link; submittedByUid if a
// sub. Exactly ONE agreeing uid wins; anything else is flagged, never
// guessed. A populated-but-unresolvable identifier (stale subId, a read
// that throws — round 7 P1 D2) fails closed: the bid is flagged, not
// awarded or backfilled on a partial read.
// SKY-003 round 8 (F5): a bid WITH a populated subUserId is no longer
// skipped — it is VERIFIED against the same sources. Verified paths go
// in ctx.verifiedSubUserIds for phases 3 and 4; anything unverified is
// flagged and never trusted downstream. A populated subUserId is never
// overwritten by this script.
// SKY-003 round 12 (Fix 1): the sources are tiered — PROVEN vs
// CORROBORATING (see phase2BidOwnership). A disputed marker is never
// cleared, and an owner is never backfilled, on the agreement of two
// copied UID fields alone: both server-side recording paths derive
// subId and subUserId from the same vendor-row UID, so their agreement
// is not independent evidence. Only a proven claim (a trusted contact
// association, or a trustworthy original subcontractor submission)
// verifies an owner.
// SKY-003 round 13 (Fix 1): submittedByUid joined the corroborating
// tier — a historical value naming a current sub-role user proves
// current role only, not original submission (the old rules never
// bound it to the authenticated writer). The reason below names the
// actual defect for the staff reconciliation queue.
function corroborationReason(sources) {
  const reasons = [];
  if (sources.includes('submittedByUid')) {
    reasons.push('a historical submittedByUid was never bound to the authenticated writer by the old rules');
  }
  if (sources.includes('subId') || sources.includes('subContactId-as-uid')) {
    reasons.push('copied UID fields come from the same vendor-row UID');
  }
  return reasons.length ? ` — ${reasons.join('; ')}` : '';
}

export async function phase2BidOwnership(db, ctx) {
  // SKY-003 round 8 (F5): the old code SKIPPED every bid with a
  // populated subUserId, so a stale populated value was never checked
  // and phase 4 copied it into vendors[] as if proven. Populated
  // values are now VERIFIED against the same independent sources;
  // verified bid paths are recorded here so phases 3 and 4 may rely
  // on them (the set is in-memory — phase 2's writes are not flushed
  // until after phase 4, so downstream phases must NOT re-read the
  // bid doc for this).
  if (!ctx.verifiedSubUserIds) ctx.verifiedSubUserIds = new Set();
  const bids = await db.collection('bids').get();
  for (const d of bids.docs) {
    const b = d.data() || {};
    const populatedSubUserId = str(b.subUserId);
    const candidates = new Map(); // uid -> source
    // SKY-003 round 12 (Fix 1): evidence tiers. A claim is PROVEN
    // only when it rests on evidence independent of the bid's own
    // copied UID fields — a trusted contact association (the contact
    // doc + Auth prove the link, including a link phase 1 proved in
    // this run), or a trustworthy original subcontractor submission
    // (the authenticated submitter is themselves a sub). subId and
    // the portal-fallback subContactId-as-uid are CORROBORATING
    // only: both server-side recording paths copy subId and
    // subUserId from the same vendor-row UID, so their agreement
    // proves nothing on its own. SKY-003 round 13 (Fix 1, ChatGPT
    // twelfth review): submittedByUid is CORROBORATING only too — a
    // historical value naming a current sub-role user proves the
    // named user holds a sub role today, not that they originally
    // submitted this bid: the old Firestore rule did not bind
    // submittedByUid to the authenticated writer, this branch has
    // never been deployed, and the bid carries no marker
    // distinguishing a genuine server-stamped submittedByUid (the
    // branch's submit route stamps it from the verified ID token)
    // from a forged direct write. A disputed marker is never cleared
    // on UID agreement alone; a bid with no proven claim stays
    // disputed until staff reconciles it. Staff reconciliation
    // expresses itself as a trusted contact link (phase 1 stamps
    // linkedVia 'staff'/'staff_approved' from the job file) or a
    // sub's own submission — there is no separate reconciliation
    // record the migration can accept.
    const provenUids = new Set();
    const claim = (uid, src, proven = false) => {
      if (!uid) return;
      candidates.set(uid, (candidates.get(uid) || []).concat(src));
      if (proven) provenUids.add(uid);
    };
    let stale = null;
    // subId → user doc. A populated subId naming NO user doc is stale
    // and fails the whole bid closed (it may name a different sub than
    // the contact link does — awarding on the contact would pay the
    // wrong vendor). A subId naming a user doc is CORROBORATING only
    // (round 12, Fix 1): the recording paths copy subId from the
    // same vendor-row UID as subUserId, so it cannot verify the owner
    // on its own.
    if (str(b.subId)) {
      try {
        const s = await db.collection('users').doc(b.subId).get();
        if (s.exists) claim(b.subId, 'subId');
        else stale = `subId ${b.subId} names no portal account`;
      } catch {
        stale = `subId ${b.subId} could not be read`;
      }
    }
    // Contact link — trusted provenance only; the portal-fallback uid
    // quirk (subContactId naming a user uid directly) still resolves.
    // A PROVEN contact link is independent evidence: the contact doc
    // lives outside the bid, and its link is proven by the stored
    // linkedVia, by phase 1 in this run (its stamp is staged, not
    // flushed yet), or by a verified Auth email matching the
    // contact's email. A bare linkedUserId stamp with no proof is NOT
    // evidence — it is the claim this migration is auditing.
    if (!stale && str(b.subContactId)) {
      try {
        const c = await db.collection('contacts').doc(b.subContactId).get();
        if (c.exists) {
          const linked = str(c.data()?.linkedUserId);
          const basis = linked ? await contactProofLabel(ctx.auth, c.data(), b.subContactId, ctx) : null;
          if (linked && basis) claim(linked, basis, true);
        } else {
          const u = await db.collection('users').doc(b.subContactId).get();
          if (u.exists) claim(b.subContactId, 'subContactId-as-uid');
        }
      } catch {
        stale = `subContactId ${b.subContactId} could not be read`;
      }
    }
    // Submitter — only when the submitter is themselves a sub. A read
    // failure fails closed (round 7 P1 D2), it is never treated as
    // absent. SKY-003 round 13 (Fix 1, ChatGPT twelfth review): a
    // historical submittedByUid naming a current sub-role user is
    // CORROBORATING only — it proves the named user holds a sub role
    // today, not that they originally submitted this bid. The old
    // Firestore rule did not bind submittedByUid to the
    // authenticated writer, so a direct write could stamp any uid;
    // the branch has never been deployed, so no historical bid
    // carries a server-authenticated provenance marker. A bid whose
    // only claim is submittedByUid stays disputed until staff
    // reconciles it with independent evidence (a trusted contact
    // link). This is a code-derived counterexample, not evidence
    // such a forged record exists in production.
    if (!stale && str(b.submittedByUid)) {
      try {
        const s = await db.collection('users').doc(b.submittedByUid).get();
        if (s.exists && (s.data()?.role === 'sub' || s.data()?.role === 'subcontractor')) {
          claim(b.submittedByUid, 'submittedByUid');
        }
      } catch {
        stale = `submittedByUid ${b.submittedByUid} could not be read`;
      }
    }
    // ── Populated subUserId: verify, never trust, never overwrite. ──
    // SKY-003 round-8 follow-up (Fix 1, Claude verification): a stale
    // subUserId must not AUTHORIZE read/update at the rules layer
    // while staff reconciles it — detection is not prevention. Apply
    // mode stamps ownerDisputed: true on the bid (the rules deny
    // disputed bids to subs; GC/admin can still read and fix them),
    // and a later run that verifies the (reconciled) subUserId clears
    // it. Dry run plans the stamp/clear but writes nothing. The stamp
    // is idempotent: an already-disputed bid is not re-stamped.
    // SKY-003 round 10 (C2): the explicit-false model — a verified bid
    // WITHOUT the marker gets ownerDisputed: false stamped explicitly
    // (the My Bids query filters ownerDisputed == false, so a bid
    // with no marker at all would be excluded from its owner's list).
    // Every bid the run reviews and finds undisputed gets the marker
    // written, not just bids that had a true marker to clear.
    if (populatedSubUserId) {
      let verified = false;
      if (stale) {
        flag(ctx, 'bid-owner', d.id, `populated subUserId ${populatedSubUserId} cannot be verified: ${stale} — staff reconciliation required`);
      } else if (candidates.size === 1) {
        const [uid] = [...candidates.keys()];
        const sources = [...candidates.values()][0].join('+');
        if (!provenUids.has(uid)) {
          // SKY-003 round 12 (Fix 1): the only agreeing identifier
          // is a copied UID field (subId / subContactId-as-uid).
          // Both server-side recording paths derive subId and
          // subUserId from the same vendor-row UID, so their
          // agreement proves nothing — never clear a disputed
          // marker on it. The bid stays disputed until staff
          // reconciles it with independent evidence.
          // SKY-003 round 13 (Fix 1): the same holds for a
          // submittedByUid-only claim — a historical value proves
          // current role, not original submission.
          flag(ctx, 'bid-owner', d.id, `populated subUserId ${populatedSubUserId} has no independent proof (only ${sources} agrees with it${corroborationReason(sources)}) — staff reconciliation required`);
        } else if (uid === populatedSubUserId) {
          // Verified: the populated value agrees with the one proven
          // owner. Record it so phases 3 and 4 may rely on it. No
          // write — the value is already correct.
          ctx.verifiedSubUserIds.add(d.ref.path);
          verified = true;
        } else {
          flag(ctx, 'bid-owner', d.id, `populated subUserId ${populatedSubUserId} disagrees with proven owner ${uid} (via ${sources}) — staff reconciliation required; the script never overwrites a populated subUserId`);
        }
      } else if (candidates.size > 1) {
        flag(ctx, 'bid-owner', d.id, `populated subUserId ${populatedSubUserId} cannot be verified: conflicting owners: ${[...candidates.entries()].map(([u, s]) => `${u}(${s.join('+')})`).join(', ')} — staff reconciliation required`);
      } else {
        flag(ctx, 'bid-owner', d.id, `populated subUserId ${populatedSubUserId} has no independent proof (no subId, trusted contact link, or sub submitter agrees with it) — staff reconciliation required`);
      }
      if (verified) {
        // The (reconciled) owner checks out — stamp ownerDisputed:
        // false EXPLICITLY (SKY-003 round 10, C2: the explicit-false
        // model). The My Bids query filters ownerDisputed == false,
        // so a bid with no marker at all would be excluded from its
        // owner's list — every bid this run reviews and finds
        // undisputed gets the marker written, not just bids that had
        // a true marker to clear.
        if (b.ownerDisputed !== false) {
          logChange(ctx, 'bid-owner', d.ref.path, 'ownerDisputed -> false (populated subUserId verified)', 'owner-verified-after-dispute');
          if (ctx.apply) {
            await ctx.writer.update(d.ref, { ownerDisputed: false, migrationRunId: ctx.runId });
            recordApplied(ctx, 'bid-owner', d.ref.path, 'ownerDisputed', b.ownerDisputed ?? null, false, 'populated subUserId verified after reconciliation');
          }
        }
      } else if (b.ownerDisputed !== true) {
        logChange(ctx, 'bid-owner', d.ref.path, 'ownerDisputed -> true (populated subUserId failed verification)', 'stale-owner-dispute');
        if (ctx.apply) {
          await ctx.writer.update(d.ref, { ownerDisputed: true, migrationRunId: ctx.runId });
          recordApplied(ctx, 'bid-owner', d.ref.path, 'ownerDisputed', b.ownerDisputed ?? null, true, 'populated subUserId failed verification — disputed until staff reconciles');
        }
      }
      continue;
    }
    if (stale) {
      flag(ctx, 'bid-owner', d.id, `${stale} — staff reconciliation required`);
    } else if (candidates.size === 1) {
      const [uid] = [...candidates.keys()];
      const sources = [...candidates.values()][0].join('+');
      if (!provenUids.has(uid)) {
        // SKY-003 round 12 (Fix 1): no independent proof — only a
        // copied UID field names this owner. Do not backfill: a
        // backfill on subId alone would launder the recording
        // path's own UID into a "verified" owner, and phase 4 would
        // then copy it into vendors[] as if proven.
        // SKY-003 round 13 (Fix 1): the same holds for a
        // submittedByUid-only claim — a historical value proves
        // current role, not original submission.
        flag(ctx, 'bid-owner', d.id, `owner ${uid} has no independent proof (only ${sources} names it${corroborationReason(sources)}) — staff reconciliation required`);
      } else {
        // Proven by exactly-one agreement: the backfilled uid may be
        // relied on downstream in this run, so record it as verified.
        ctx.verifiedSubUserIds.add(d.ref.path);
        logChange(ctx, 'bid-owner', d.ref.path, `subUserId -> ${uid} (via ${sources})`, sources);
        // SKY-003 round 10 (C2): the backfilled owner is proven, so the
        // bid is undisputed by construction — stamp ownerDisputed: false
        // explicitly (the explicit-false model), not just when a true
        // marker needs clearing.
        if (b.ownerDisputed !== false) {
          logChange(ctx, 'bid-owner', d.ref.path, 'ownerDisputed -> false (owner proven by backfill)', 'owner-proven-by-backfill');
        }
        if (ctx.apply) {
          const update = { subUserId: uid, subId: uid, ownerDisputed: false, migrationRunId: ctx.runId };
          await ctx.writer.update(d.ref, update);
          recordApplied(ctx, 'bid-owner', d.ref.path, 'subUserId', null, uid, sources);
          if (b.ownerDisputed !== false) {
            recordApplied(ctx, 'bid-owner', d.ref.path, 'ownerDisputed', b.ownerDisputed ?? null, false, 'owner proven by backfill');
          }
        }
      }
    } else if (candidates.size > 1) {
      flag(ctx, 'bid-owner', d.id, `conflicting owners: ${[...candidates.entries()].map(([u, s]) => `${u}(${s.join('+')})`).join(', ')}`);
    } else {
      flag(ctx, 'bid-owner', d.id, 'no ownership identifier resolves — staff reconciliation required');
    }
  }
}

// ── Phase 3 — bidRequestId backfill ───────────────────────────────────────
// For each bid without bidRequestId, match to a bid request by projectId
// + trade + vendor. Exactly one match wins; zero or multiple are
// flagged (multiple includes each candidate's createdAt so staff can
// judge by date proximity — the script never guesses on proximity
// alone). A bid with no projectId cannot be matched at all — flagged.

export async function phase3BidRequestBackfill(db, ctx) {
  const requests = await db.collectionGroup('bidRequests').get();
  // Index requests by project (project id comes from the doc path:
  // projects/{projectId}/bidRequests/{requestId}).
  const byProject = new Map();
  for (const r of requests.docs) {
    const parts = r.ref.path.split('/');
    const projectId = parts.length >= 4 ? parts[1] : null;
    if (!projectId) continue;
    const entry = { id: r.id, path: r.ref.path, projectId, data: r.data() || {} };
    if (!byProject.has(projectId)) byProject.set(projectId, []);
    byProject.get(projectId).push(entry);
  }
  const bids = await db.collection('bids').get();
  for (const d of bids.docs) {
    const b = d.data() || {};
    if (str(b.bidRequestId)) continue;
    const projectId = str(b.projectId);
    if (!projectId) {
      flag(ctx, 'bid-request', d.id, 'no projectId — cannot match a bid request without a project');
      continue;
    }
    const inProject = byProject.get(projectId) || [];
    const bidTrade = typeof b.trade === 'string' ? b.trade.toLowerCase().trim() : '';
    // SKY-003 round 8 (F5): the bid's subUserId joins the match set
    // ONLY when phase 2 verified it (populated and agreeing with
    // exactly one independent source, or backfilled by phase 2 in
    // this run). An unverified stale subUserId must never infer a bid
    // request — it could match a request the true owner was never
    // invited to, and the backfill would then stamp the wrong
    // request id onto the bid. subContactId / submittedByUid stay in
    // the set: they are the bid's own identifiers, checked against
    // the request's invitation list the same way.
    const bidIds = [str(b.subContactId), str(b.submittedByUid)].filter(Boolean);
    if (str(b.subUserId) && ctx.verifiedSubUserIds?.has(d.ref.path)) bidIds.push(b.subUserId);
    const bidEmail = typeof b.subEmail === 'string' ? b.subEmail.toLowerCase().trim() : '';
    const matches = inProject.filter((req) => {
      const r = req.data;
      // Trade: must agree when both sides name one.
      const reqTrade = typeof r.trade === 'string' ? r.trade.toLowerCase().trim() : '';
      if (bidTrade && reqTrade && bidTrade !== reqTrade) return false;
      // Vendor: the bid's identifiers must appear on the request —
      // invitedSubIds (the flat list sendBidRequestRoute writes) or a
      // vendors[] row (linkedUserId / contactId / email).
      const invited = Array.isArray(r.invitedSubIds) ? r.invitedSubIds : [];
      const vendorRows = Array.isArray(r.vendors) ? r.vendors : [];
      const onInvited = bidIds.some((id) => invited.includes(id));
      const onVendorRow = vendorRows.some((v) => {
        if (!v || typeof v !== 'object') return false;
        return (
          (str(v.linkedUserId) && bidIds.includes(v.linkedUserId)) ||
          (str(v.contactId) && bidIds.includes(v.contactId)) ||
          (bidEmail && typeof v.email === 'string' && v.email.toLowerCase().trim() === bidEmail)
        );
      });
      return onInvited || onVendorRow;
    });
    if (matches.length === 1) {
      const [m] = matches;
      logChange(ctx, 'bid-request', d.ref.path, `bidRequestId -> ${m.id} (project ${projectId}, trade ${m.data.trade || 'any'})`, 'exact-one match on project + trade + vendor');
      if (ctx.apply) {
        await ctx.writer.update(d.ref, { bidRequestId: m.id, migrationRunId: ctx.runId });
        recordApplied(ctx, 'bid-request', d.ref.path, 'bidRequestId', null, m.id, 'exact-one match on project + trade + vendor');
      }
    } else if (matches.length === 0) {
      flag(ctx, 'bid-request', d.id, `no bid request in project ${projectId} matches this bid (trade ${b.trade || 'unknown'}) — staff reconciliation required`);
    } else {
      const detail = matches
        .map((m) => `${m.id} (createdAt ${createdAtString(m.data.createdAt)})`)
        .join(', ');
      flag(ctx, 'bid-request', d.id, `multiple bid requests match (${detail}) — staff must pick by date proximity; the script never guesses`);
    }
  }
}

function createdAtString(v) {
  if (!v) return 'unknown';
  try {
    if (typeof v === 'string') return v.slice(0, 10);
    if (typeof v === 'number') return new Date(v).toISOString().slice(0, 10);
    if (typeof v.toDate === 'function') return v.toDate().toISOString().slice(0, 10);
    if (typeof v.toMillis === 'function') return new Date(v.toMillis()).toISOString().slice(0, 10);
    if (v.seconds) return new Date(v.seconds * 1000).toISOString().slice(0, 10);
  } catch { /* fall through */ }
  return 'unknown';
}

// ── Phase 4 — vendors[] backfill ──────────────────────────────────────────
// For each bid request without a vendors array, rebuild it from the
// request's invitedSubIds ONLY — the same flat list sendBidRequestRoute
// writes (contact ids + linked uids + lowercased emails) when the
// invitation is actually sent. SKY-003 round 14 (Fix 1, ChatGPT
// thirteenth review P1): historical bids NEVER create an operational
// vendors[] row. Verified bid ownership is not proof of invitation to
// that particular request, and a bid-derived row authorized Firestore
// reads (phase 4b), API submissions (vendorRowIdentifiesSub's
// contact/email arms), and outbound dispatch invitations. Bids are
// matched against the invitation evidence; a bid with no matching
// evidence is unresolved — kept out of vendors[], recorded in
// `unresolvedBidAssociations` on the request, and flagged for staff
// reconciliation. Entries carry linkedUserId / contactId / email as
// resolvable, plus bidStatus 'pending'. Invite tokens are NOT minted
// here (they are minted when the request is (re)sent). A request with
// no resolvable invitees and no bids cannot be rebuilt — flagged.
// SKY-003 round 8 (F5): requests that ALREADY have a nonempty
// vendors[] are AUDITED, not skipped — every row carrying a
// linkedUserId must prove it, and unproven rows are flagged (the
// array is left untouched). Raw uid entries in invitedSubIds are
// gated the same way: no uid enters vendors[] without a proven
// invitation or trusted link.

// SKY-003 round-7 follow-up (F5, Claude verification): a contact's
// linkedUserId stamp is proof of vendor identity ONLY when its
// provenance is trusted — the same two bases phase 1 uses to stamp
// linkedVia: a trusted linkedVia value, or the linked user's Auth
// record having a VERIFIED email that equals the contact's email. An
// unproven legacy link (sub A stamped on sub B's contact, no linkedVia)
// must never be baked into a rebuilt vendors[] row: the award's
// invitation check trusts a row's linkedUserId outright, so an unproven
// stamp would authorize that vendor on the request — the same
// legacy-link inheritance bdc11b2 fixed on the submit path,
// re-entering through migration. An unproven link contributes
// contactId/email only; the vendor is keyed by those and can be
// re-proven later (phase 1 stamps linkedVia; a second run rebuilds
// with the uid).
async function contactLinkTrusted(auth, contact) {
  const linkedUserId = str(contact.linkedUserId);
  if (!linkedUserId) return false;
  if (TRUSTED_LINKED_VIA.has(str(contact.linkedVia) || '')) return true;
  try {
    const authUser = await auth.getUser(linkedUserId);
    return (
      authUser?.emailVerified === true &&
      typeof authUser.email === 'string' &&
      typeof contact.email === 'string' &&
      authUser.email.toLowerCase().trim() === contact.email.toLowerCase().trim()
    );
  } catch {
    return false;
  }
}

// SKY-003 round 8 (F5): a contact link is trusted when phase 1 proved
// it in THIS run (its linkedVia stamp is staged in the writer, not yet
// flushed — so the store still shows it untrusted), or when
// contactLinkTrusted() proves it from the stored data + Auth. Every
// phase-4 provenance check goes through this helper, never
// contactLinkTrusted() directly — otherwise an invite-proven link
// would be treated as unproven in phase 4 and flagged/rejected.
async function isContactTrusted(auth, contact, contactId, ctx) {
  if (contactId && ctx?.provenLinkContactIds?.has(contactId)) return true;
  return contactLinkTrusted(auth, contact);
}

// SKY-003 round 12 (Fix 1): the provenance label for a contact link
// that PROVES its uid, or null when the link is unproven. Same three
// bases as isContactTrusted, but named so phase 2 can say exactly
// what proved the owner: a trusted stored linkedVia, a link phase 1
// proved in THIS run (its stamp is staged, not yet flushed), or a
// verified Auth email matching the contact's email. A bare
// linkedUserId stamp with no proof returns null — it is the claim
// being audited, not evidence.
async function contactProofLabel(auth, contact, contactId, ctx) {
  const via = str(contact?.linkedVia);
  if (via && TRUSTED_LINKED_VIA.has(via)) return `contact:${via}`;
  if (contactId && ctx?.provenLinkContactIds?.has(contactId)) return 'contact:phase1-proven';
  if (await contactLinkTrusted(auth, contact)) return 'contact:verified-email';
  return null;
}
// standing alone (a raw invitedSubIds entry, or a subContactId that
// names a user doc directly) proves nothing by itself — it may have
// been inherited from a legacy contact's unproven linkedUserId stamp.
// Two proofs count, the same two bases phase 1 uses — but BOTH are
// REQUEST-SPECIFIC (SKY-003 round 12, Fix 2): they must prove the
// uid was invited to THIS particular bid request, not merely that
// the uid is a known sub somewhere.
//  1. a trusted contact link names this uid AND the contact is tied
//     to this invitation: its id is one of the invitation's own
//     entries (tiedContactIds — a contact id in this request's
//     invitedSubIds), or its email equals emailHint (an email this
//     invitation was sent to: an email entry in the same request's
//     invitedSubIds, the row's email, or the bid's own subEmail).
//     The old version accepted ANY trusted contact — a contact
//     from a different project could rehabilitate an untrusted
//     invitation UID (the br-stale condition: the stale uid's own
//     unrelated trusted contact admitted it into
//     trustedInvitedSubIds while branch (a) quarantined it).
//  2. the uid's Auth email is verified AND equals emailHint — an
//     email the invitation was actually sent to.
// Without a hint, proof 2 cannot run: a verified email alone proves
// the account owns an email, not that the email was the invitee.
// With no tie and no hint, proof 1 cannot run either: a bare uid
// with no invitation-specific evidence is unproven, fail closed.
// Returns false on any read failure (fail closed).
async function uidProven(auth, contactsByUid, uid, emailHint, ctx, tiedContactIds) {
  if (!uid) return false;
  const hint = emailHint ? String(emailHint).toLowerCase().trim() : '';
  const linked = contactsByUid.get(uid) || [];
  for (const { id, data } of linked) {
    if (!(await isContactTrusted(auth, data, id, ctx))) continue;
    // Request-specific tie only: the contact is itself an invited
    // entry on this request, or its email is the email this
    // invitation was sent to. An unrelated trusted contact — one
    // that belongs to a different invitation — does not count.
    if (tiedContactIds && tiedContactIds.has(id)) return true;
    if (hint && typeof data.email === 'string' && data.email.toLowerCase().trim() === hint) return true;
  }
  if (hint) {
    try {
      const authUser = await auth.getUser(uid);
      if (
        authUser?.emailVerified === true &&
        typeof authUser.email === 'string' &&
        authUser.email.toLowerCase().trim() === hint
      ) return true;
    } catch {
      // No Auth record — unproven.
    }
  }
  return false;
}

export async function phase4VendorsBackfill(db, ctx) {
  const requests = await db.collectionGroup('bidRequests').get();
  const bids = await db.collection('bids').get();
  // SKY-003 round 8 (F5): contacts are loaded once for the whole
  // phase — the audit below and uidProven() both need to find trusted
  // links by uid without re-reading contacts per row.
  const allContacts = await db.collection('contacts').get();
  const contactsById = new Map();
  const contactsByUid = new Map();
  for (const d of allContacts.docs) {
    const c = d.data() || {};
    contactsById.set(d.id, c);
    const linked = str(c.linkedUserId);
    if (linked) {
      if (!contactsByUid.has(linked)) contactsByUid.set(linked, []);
      // Keep the contact id alongside the data: isContactTrusted()
      // needs it to check this run's phase-1 proven set.
      contactsByUid.get(linked).push({ id: d.id, data: c });
    }
  }
  // SKY-003 round 13 (Fix 2, ChatGPT twelfth review): bids are grouped
  // by the COMPOSITE (projectId, bidRequestId) — never by
  // bidRequestId alone. A request document id is unique only within
  // its project: grouping by request id alone let a bid from project
  // A rebuild the vendors[] of a same-id request in project B, and
  // phase 4b then trusted the laundered row as invitation evidence
  // for B's request. A bid with no projectId cannot be attributed to
  // a project and is skipped here — phase 3 already flags it (its
  // noProject inventory + flag), so this phase does not double-flag.
  const bidsByRequest = new Map();
  for (const d of bids.docs) {
    const b = d.data() || {};
    const reqId = str(b.bidRequestId);
    const projId = str(b.projectId);
    if (!reqId || !projId) continue;
    const key = `${projId}/${reqId}`;
    if (!bidsByRequest.has(key)) bidsByRequest.set(key, []);
    bidsByRequest.get(key).push({ id: d.id, data: b });
  }
  for (const r of requests.docs) {
    const data = r.data() || {};
    // SKY-003 round 8 (F5): a request that ALREADY has a nonempty
    // vendors[] is no longer skipped silently — it is AUDITED. Every
    // row carrying a linkedUserId must prove it (the row's contact,
    // when named, must link to that uid with trusted provenance; a
    // row with no contact must prove the uid another way — a trusted
    // contact link or a verified Auth email matching the row's email).
    // An unproven row is FLAGGED for staff reconciliation; the array
    // is never auto-repaired and never rebuilt here — staff decides
    // the true vendor from the job file. Rows without linkedUserId
    // carry no ownership claim and need no audit.
    if (Array.isArray(data.vendors) && data.vendors.length > 0) {
      for (const row of data.vendors) {
        if (!row || typeof row !== 'object') continue;
        const uid = str(row.linkedUserId);
        if (!uid) continue;
        const contactId = str(row.contactId);
        let problem = null;
        if (contactId) {
          const contact = contactsById.get(contactId);
          if (!contact) {
            problem = `row linkedUserId ${uid} names contact ${contactId} which does not exist`;
          } else if (str(contact.linkedUserId) !== uid) {
            problem = `row linkedUserId ${uid} disagrees with contact ${contactId} (links ${str(contact.linkedUserId) || 'nobody'})`;
          } else if (!(await isContactTrusted(ctx.auth, contact, contactId, ctx))) {
            problem = `row linkedUserId ${uid} via contact ${contactId} is unproven (no trusted linkedVia, no verified-email match)`;
          }
        } else if (!(await uidProven(ctx.auth, contactsByUid, uid, str(row.email), ctx))) {
          problem = `row linkedUserId ${uid} has no proven invitation or trusted link`;
        }
        if (problem) {
          flag(ctx, 'vendors', r.ref.path, `existing vendors[] row is untrusted: ${problem} — staff reconciliation required; the array was left untouched`);
        }
      }
      // SKY-003 round 13 (Fix 6): strip legacy bearer tokens from
      // existing rows. Rows written before the fix carry inviteToken
      // on the sub-readable document — any invited sub could read
      // another vendor's token. The token lookup docs
      // (bidInviteTokens) are the source of truth for redemption, so
      // removing the token from the readable array breaks no link
      // already sent. This is NOT an ownership repair (the audit
      // above still flags unproven rows and never changes
      // linkedUserId/contactId/email) — it only removes the
      // credential from a sub-readable document.
      const stripped = data.vendors.map((row) => {
        if (!row || typeof row !== 'object') return row;
        if (!('inviteToken' in row) && !('inviteTokenExpiresAt' in row)) return row;
        const { inviteToken: _t, inviteTokenExpiresAt: _e, ...rest } = row;
        return rest;
      });
      const strippedCount = stripped.filter((row, i) => row !== data.vendors[i]).length;
      if (strippedCount > 0) {
        logChange(ctx, 'vendors', r.ref.path, `vendors[] stripped of legacy inviteToken fields (${strippedCount} row${strippedCount === 1 ? '' : 's'})`, 'strip legacy invite tokens');
        if (ctx.apply) {
          await ctx.writer.update(r.ref, { vendors: stripped, migrationRunId: ctx.runId });
          recordApplied(ctx, 'vendors', r.ref.path, 'vendors', null, `${strippedCount} rows stripped of inviteToken`, 'strip legacy invite tokens');
        }
      }
      continue;
    }
    const vendors = new Map(); // key -> vendor row
    // Dedupe by person, not by identifier string: two invitedSubIds
    // entries for the same vendor (a contact row and an email row)
    // must merge into ONE vendor entry. Merge fills in fields the
    // existing row lacks; it never overwrites a field already present.
    // The merge matches on ANY shared identifier (uid, contact id, or
    // email), not just the single map key. (Email is already an
    // identity in this domain — the submit route matches vendor rows
    // by email — so sharing an email means the same vendor for dedupe
    // purposes.)
    const addVendor = (row) => {
      const idsOf = (r) => new Set([
        str(r.linkedUserId),
        str(r.contactId),
        typeof r.email === 'string' ? r.email.toLowerCase().trim() : '',
      ].filter(Boolean));
      const ids = idsOf(row);
      if (ids.size === 0) return;
      for (const existing of vendors.values()) {
        const existingIds = idsOf(existing);
        if ([...ids].some((id) => existingIds.has(id))) {
          // SKY-003 round 8 (F5): the merge must never let an
          // UNPROVEN row's linkedUserId fill a proven row's gap (or
          // create one): a uid-derived row sharing an email with a
          // contact-derived row would otherwise bake the unproven uid
          // into the contact's row. linkedUserId is copied ONLY from
          // a row marked _linkProven; every other field still merges
          // on the fill-the-gap rule. _linkProven itself propagates
          // (OR) and is stripped before the array is written.
          for (const [k, v] of Object.entries(row)) {
            if (k === 'linkedUserId' && row._linkProven !== true) continue;
            if (existing[k] === undefined || existing[k] === null || existing[k] === '') existing[k] = v;
          }
          if (row._linkProven === true) existing._linkProven = true;
          return;
        }
      }
      const key =
        str(row.linkedUserId) ||
        str(row.contactId) ||
        (typeof row.email === 'string' ? row.email.toLowerCase().trim() : '');
      vendors.set(key, { ...row, bidStatus: 'pending' });
    };
    // SKY-003 round 14 (Fix 1, ChatGPT thirteenth review P1):
    // invitation evidence is established FIRST, from the request's
    // own invitedSubIds ONLY — the flat invite list the send route
    // wrote when the invitation was actually sent (contact ids +
    // linked uids + lowercased emails). Historical bids are matched
    // against that evidence afterwards (step (b) below) and NEVER
    // create an operational vendors[] row by themselves. The old
    // order rebuilt rows from bids first: even a phase-2-VERIFIED
    // bid proved only who owns the bid, not that the vendor was
    // invited to THIS request — yet the bid-derived row then
    // authorized Firestore reads (via phase 4b's trusted set),
    // API submissions (vendorRowIdentifiesSub's contact/email arms),
    // and outbound dispatch invitations (dispatch iterates
    // vendors[]). A disputed/forged historical bid association must
    // produce none of those. A bid with no matching invitation
    // evidence is UNRESOLVED: it stays out of vendors[] and is
    // recorded in `unresolvedBidAssociations` on the request (the
    // staff reconciliation record) plus a flag. Staff resolve it by
    // documenting the invitation (a fresh send, or a trusted contact
    // link + re-invitation) — never by the migration guessing.
    //
    // (a) The request's invitedSubIds — the invitation evidence.
    const invited = Array.isArray(data.invitedSubIds) ? data.invitedSubIds : [];
    // Email entries in this same list are the hints uidProven() uses:
    // a raw uid whose verified Auth email equals one of them was
    // invited at that email — a proven invitation.
    const invitedEmails = invited
      .filter((x) => typeof x === 'string' && x.includes('@'))
      .map((x) => x.toLowerCase().trim());
    // SKY-003 round 12 (Fix 2): the contact ids in this same list
    // are the request-specific tie for uidProven()'s proof 1 — a
    // trusted contact linked to the uid counts only when the contact
    // itself was invited on THIS request (or its email is an invited
    // email). An unrelated trusted contact on another request does
    // not prove this invitation.
    const invitedContactIds = new Set(
      invited.filter((x) => typeof x === 'string' && contactsById.has(x.trim())).map((x) => x.trim()),
    );
    for (const entry of invited) {
      if (typeof entry !== 'string' || entry.trim() === '') continue;
      const e = entry.trim();
      if (e.includes('@')) {
        addVendor({ email: e.toLowerCase() });
        continue;
      }
      try {
        const c = await db.collection('contacts').doc(e).get();
        if (c.exists) {
          const row = { contactId: e };
          // F5: an unproven legacy link contributes contactId/email
          // only, never linkedUserId.
          if (await isContactTrusted(ctx.auth, c.data(), e, ctx)) {
            row.linkedUserId = c.data().linkedUserId;
            row._linkProven = true;
          }
          if (typeof c.data()?.email === 'string') row.email = c.data().email;
          addVendor(row);
          continue;
        }
      } catch { /* fall through to the user-doc check */ }
      try {
        const u = await db.collection('users').doc(e).get();
        if (u.exists) {
          // SKY-003 round 8 (F5): a raw UID invitation entry is NOT
          // trusted vendor ownership by itself — it may have been
          // inherited from a legacy contact's unproven stamp. Copy it
          // ONLY when uidProven (a trusted contact link names it AND
          // the contact is tied to this request, or its verified Auth
          // email equals an email this request was sent to).
          // Otherwise the entry contributes nothing and is
          // flagged — staff re-proves the invitation from the job file.
          // (The no-hint call runs proof 1 — the trusted contact
          // link, tied to this request's invited contact ids — on
          // its own; the hint loop then tries proof 2 against each
          // invited email.)
          let proven = await uidProven(ctx.auth, contactsByUid, e, null, ctx, invitedContactIds);
          if (!proven) {
            for (const hint of invitedEmails) {
              if (await uidProven(ctx.auth, contactsByUid, e, hint, ctx, invitedContactIds)) { proven = true; break; }
            }
          }
          if (proven) {
            const row = { linkedUserId: e, _linkProven: true };
            if (typeof u.data()?.email === 'string') row.email = u.data().email;
            addVendor(row);
          } else {
            flag(ctx, 'vendors', r.ref.path, `invitedSubIds entry ${e} is a bare uid with no proven invitation or trusted link — not copied into vendors[]; staff reconciliation required`);
          }
        }
      } catch { /* unresolvable invitee — skipped, noted in the flag below if nothing rebuilds */ }
    }
    // (b) Historical bids submitted against this request — matched
    // against the invitation evidence above, never a source of it.
    // The request's project comes from its path — the composite key
    // (round 13, Fix 2).
    const reqProjectId = (r.ref.path.split('/')[1] || '');
    const unresolved = [];
    for (const { id: bidId, data: b } of bidsByRequest.get(`${reqProjectId}/${r.id}`) || []) {
      // The bid's claimed association identifiers. None of these is
      // invitation evidence: contactId/email are copied fields a
      // historical direct write could stamp freely, and even a
      // phase-2-verified owner proves bid ownership, not invitation
      // to this request.
      const claimContactId = str(b.subContactId);
      const claimEmails = new Set();
      if (typeof b.subEmail === 'string' && b.subEmail.trim() !== '') {
        claimEmails.add(b.subEmail.toLowerCase().trim());
      }
      if (claimContactId && contactsById.has(claimContactId)) {
        const contactEmail = contactsById.get(claimContactId)?.email;
        if (typeof contactEmail === 'string' && contactEmail.trim() !== '') {
          claimEmails.add(contactEmail.toLowerCase().trim());
        }
      }
      const bidVerified = ctx.verifiedSubUserIds?.has(`bids/${bidId}`) === true;
      const claimUid = bidVerified ? str(b.subUserId) : null;
      // Resolved only when an invitation-evidence row names the same
      // contact, the same email, or (for a verified bid) the same
      // proven uid. Matching merges NOTHING from the bid into the
      // evidence row: a forged bid naming a victim's invited email
      // plus an attacker-controlled contact must not attach that
      // contact (or any uid) to the victim's row, or the contact arm
      // of vendorRowIdentifiesSub would authorize the attacker.
      const resolved = [...vendors.values()].some((row) =>
        (claimContactId && str(row.contactId) === claimContactId)
        || (typeof row.email === 'string' && claimEmails.has(row.email.toLowerCase().trim()))
        || (claimUid && row._linkProven === true && str(row.linkedUserId) === claimUid));
      if (!resolved) {
        unresolved.push({
          bidId,
          subContactId: claimContactId,
          subUserId: str(b.subUserId),
          subEmail: typeof b.subEmail === 'string' ? b.subEmail : null,
          ownerVerified: bidVerified,
          reason: 'no request-specific invitation evidence independent of the historical bid',
        });
        flag(ctx, 'vendors', r.ref.path, `bid ${bidId} has no request-specific invitation evidence independent of the historical bid${bidVerified ? ' (bid ownership is verified, but ownership is not invitation proof)' : ' (bid ownership is also unverified)'} — kept out of vendors[] and recorded in unresolvedBidAssociations; staff reconciliation required before this vendor can read, submit, or be dispatched an invitation for this request`);
      }
    }
    // Strip the internal _linkProven marker before writing — it is
    // migration bookkeeping, not vendor data.
    const rebuilt = [...vendors.values()].map(({ _linkProven, ...rest }) => rest);
    if (rebuilt.length === 0 && unresolved.length === 0) {
      flag(ctx, 'vendors', r.ref.path, 'no resolvable invitees — vendors array cannot be rebuilt from nothing; staff reconciliation required');
    } else {
      // Idempotent: compare with what is already stored so a second
      // run over converged data plans/writes nothing.
      const storedVendors = Array.isArray(data.vendors) ? data.vendors : null;
      const storedUnresolved = Array.isArray(data.unresolvedBidAssociations) ? data.unresolvedBidAssociations : null;
      const unchanged = storedVendors !== null
        && JSON.stringify(storedVendors) === JSON.stringify(rebuilt)
        && JSON.stringify(storedUnresolved ?? []) === JSON.stringify(unresolved);
      if (!unchanged) {
        logChange(ctx, 'vendors', r.ref.path, `vendors[] rebuilt with ${rebuilt.length} entr${rebuilt.length === 1 ? 'y' : 'ies'} from invitedSubIds invitation evidence${unresolved.length ? `; ${unresolved.length} unresolved bid association${unresolved.length === 1 ? '' : 's'} quarantined` : ''}`, 'rebuilt from invitedSubIds only; historical bids matched, never a source of invitation evidence');
        if (ctx.apply) {
          await ctx.writer.update(r.ref, { vendors: rebuilt, unresolvedBidAssociations: unresolved, migrationRunId: ctx.runId });
          recordApplied(ctx, 'vendors', r.ref.path, 'vendors', null, `${rebuilt.length} entries, ${unresolved.length} unresolved`, 'rebuilt from invitedSubIds only');
        }
      }
    }
  }
}

// ── Phase 4b — Trusted invitation set (SKY-003 round 11, Fix 2) ──────────
// Computes the server-maintained `trustedInvitedSubIds` array on every
// bid request: the ONLY uid list the bid-request read rule trusts (the
// flat `invitedSubIds` list can carry a uid inherited from a historical
// untrusted contact link — the br-stale condition — and must never
// authorize a read by itself again). Runs AFTER phase 4, with a writer
// flush in between (main + the test driver flush after phase 4), so it
// reads the post-phase-4 vendors[] — a rebuilt array can carry uids
// the stale invitedSubIds alone would not prove.
// Proof is the same as phase 4's audit, through the same helpers:
// a vendors[] row's uid counts when its contact proves it
// (isContactTrusted) or, for a contact-less row, when uidProven
// (a trusted contact link tied to this request — its email matches
// the row's email — or a verified Auth email matching the row's
// email); a raw uid entry in invitedSubIds counts only when
// uidProven (a trusted contact link tied to this request — the
// contact is itself an invited entry, or its email is an invited
// email — or a verified Auth email matching an email this request
// was sent to). Unproven uids are QUARANTINED
// into `quarantinedInvitedUids` on the request (the staff record of
// what was removed from authorization) — `invitedSubIds` itself is
// left intact: it is now a display/invite record, not an
// authorization list. Idempotent: the computed sets are compared
// (sorted) with the stored ones before writing, so a second run is a
// no-op. No new flags are raised here: every unproven uid was already
// flagged by phase 4's audit/rebuild (same proof, same run) — the
// quarantine field + the planned/applied change record is the action.
// SKY-003 round 12 (Fix 2): the two sets are disjoint by
// construction. A uid proven by EITHER branch was invited to this
// request — its proof is request-specific (a row's contact, or an
// invited email) — so it is trusted and never quarantined.
// Quarantine records only uids NO branch proved. (The eleventh
// review was right that dual-listing is a contradictory
// authorization decision; the fix is not to let quarantine
// override a genuine proof — that would deny a sub genuinely
// invited by email whose row contact is unproven — but to make
// admission itself request-specific, so a uid is quarantined only
// when NOTHING proved it was invited here.)
export async function phase4bTrustedInvites(db, ctx) {
  const requests = await db.collectionGroup('bidRequests').get();
  const allContacts = await db.collection('contacts').get();
  const contactsById = new Map();
  const contactsByUid = new Map();
  for (const d of allContacts.docs) {
    const c = d.data() || {};
    contactsById.set(d.id, c);
    const linked = str(c.linkedUserId);
    if (linked) {
      if (!contactsByUid.has(linked)) contactsByUid.set(linked, []);
      contactsByUid.get(linked).push({ id: d.id, data: c });
    }
  }
  for (const r of requests.docs) {
    const data = r.data() || {};
    const trusted = new Set();
    const quarantined = new Set();
    // (a) vendors[] rows.
    const vendors = Array.isArray(data.vendors) ? data.vendors : [];
    for (const row of vendors) {
      if (!row || typeof row !== 'object') continue;
      const uid = str(row.linkedUserId);
      if (!uid) continue;
      const contactId = str(row.contactId);
      let proven = false;
      if (contactId) {
        const contact = contactsById.get(contactId);
        proven = !!contact
          && str(contact.linkedUserId) === uid
          && (await isContactTrusted(ctx.auth, contact, contactId, ctx));
      } else {
        proven = await uidProven(ctx.auth, contactsByUid, uid, str(row.email), ctx);
      }
      if (proven) trusted.add(uid);
      else quarantined.add(uid);
    }
    // (b) raw uid entries in invitedSubIds.
    const invited = Array.isArray(data.invitedSubIds) ? data.invitedSubIds : [];
    const invitedEmails = invited
      .filter((x) => typeof x === 'string' && x.includes('@'))
      .map((x) => x.toLowerCase().trim());
    // SKY-003 round 12 (Fix 2): the contact ids in this same list
    // are the request-specific tie for uidProven()'s proof 1.
    const invitedContactIds = new Set(
      invited.filter((x) => typeof x === 'string' && contactsById.has(x.trim())).map((x) => x.trim()),
    );
    for (const entry of invited) {
      if (typeof entry !== 'string' || entry.trim() === '') continue;
      const e = entry.trim();
      if (e.includes('@')) continue;
      if (contactsById.has(e)) continue; // a contact id, not a uid
      try {
        const u = await db.collection('users').doc(e).get();
        if (!u.exists) continue;
        let proven = await uidProven(ctx.auth, contactsByUid, e, null, ctx, invitedContactIds);
        if (!proven) {
          for (const hint of invitedEmails) {
            if (await uidProven(ctx.auth, contactsByUid, e, hint, ctx, invitedContactIds)) { proven = true; break; }
          }
        }
        if (proven) trusted.add(e);
        else quarantined.add(e);
      } catch { /* unresolvable invitee — contributes nothing */ }
    }
    // SKY-003 round 12 (Fix 2): disjoint by construction — a uid
    // proven by either branch is trusted and never quarantined.
    for (const uid of trusted) quarantined.delete(uid);
    const computed = [...trusted].sort();
    const computedQuarantined = [...quarantined].sort();
    const stored = Array.isArray(data.trustedInvitedSubIds) ? [...data.trustedInvitedSubIds].sort() : [];
    const storedQuarantined = Array.isArray(data.quarantinedInvitedUids) ? [...data.quarantinedInvitedUids].sort() : [];
    if (JSON.stringify(stored) !== JSON.stringify(computed) || JSON.stringify(storedQuarantined) !== JSON.stringify(computedQuarantined)) {
      logChange(ctx, 'trustedInvites', r.ref.path, `trustedInvitedSubIds [${computed.join(', ')}]${computedQuarantined.length ? `; quarantined [${computedQuarantined.join(', ')}]` : ''}`, 'proven invitation uids only (contact with trusted linkedVia, or verified Auth email matching an invited email)');
      if (ctx.apply) {
        await ctx.writer.update(r.ref, { trustedInvitedSubIds: computed, quarantinedInvitedUids: computedQuarantined, migrationRunId: ctx.runId });
        recordApplied(ctx, 'trustedInvites', r.ref.path, 'trustedInvitedSubIds', stored.length ? stored.join(',') : null, computed.join(',') || '(empty)', 'proven invitation uids only');
      }
    }
  }
}

// ── Phase 5 — Verification (re-inventory) ─────────────────────────────────

export async function phase5Verification(db) {
  return phase0Inventory(db);
}

// ── Audit records (apply mode only) ───────────────────────────────────────
// SKY-003 round-7 follow-up (F4, Claude verification): this was
// module-private and never called by the test driver, so the round-7
// report's claim that the apply test proves "audit records written"
// was inaccurate. It is exported so the driver pins it directly.

export async function writeAuditRecords(db, ctx, countsBefore, countsAfter) {
  const runRef = db.collection('migrationRuns').doc(ctx.runId);
  await runRef.set({
    runId: ctx.runId,
    project: ctx.project,
    mode: 'apply',
    startedAt: ctx.startedAt,
    endedAt: new Date().toISOString(),
    operator: process.env.USER || process.env.USERNAME || 'unknown',
    countsBefore,
    countsAfter,
    plannedChanges: ctx.planned.length,
    appliedChanges: ctx.changes.length,
    flagged: ctx.flagged.length,
    changes: ctx.changes,
    flaggedItems: ctx.flagged,
    queueEntries: ctx.queueEntries,
  });
  for (const f of ctx.flagged) {
    const safeId = `${f.kind}__${String(f.id).replace(/[^A-Za-z0-9_-]/g, '_')}`;
    await runRef.collection('flagged').doc(safeId).set({
      kind: f.kind,
      id: f.id,
      detail: f.detail,
      runId: ctx.runId,
      at: new Date().toISOString(),
    });
  }
}

// ── Write-suspension guard (round 13, Fix 4) ─────────────────────────────
// --apply refuses to run unless bid writes are suspended
// (system/maintenance bidsWriteSuspended == true). The migration
// rewrites ownership/invitation fields in batched chunks, not in a
// single database-wide transaction, so a bid/bid-request write
// landing mid-run can be overwritten by a later chunk or overwrite a
// migrated record. The suspension flag blocks every other writer
// (rules deny client-SDK writes; Functions routes 503 — see
// functions/src/lib/maintenance.ts), and THIS guard is the other
// half: it stops an operator from applying a migration against a
// live-writing project by mistake. Fail CLOSED: a missing doc, a
// false/missing field, or a read error all refuse. Dry runs need no
// guard (they write nothing).
export async function assertWritesSuspended(db) {
  let snap;
  try {
    snap = await db.collection('system').doc('maintenance').get();
  } catch (e) {
    throw new Error(
      'Refusing --apply: could not read system/maintenance to confirm bid writes are suspended (' +
        (e?.message || e) +
        '). Suspend writes first, then re-run.',
    );
  }
  const suspended = snap.exists && snap.data()?.bidsWriteSuspended === true;
  if (!suspended) {
    throw new Error(
      'Refusing --apply: bid writes are NOT suspended (system/maintenance bidsWriteSuspended is not true). ' +
        'Suspend writes first — `node scripts/set-maintenance-flag.mjs --on --project <id>` — then re-run --apply. ' +
        'Dry runs need no suspension.',
    );
  }
}

// ── Main ──────────────────────────────────────────────────────────────────

export async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  validateArgs(args);
  initializeApp({ credential: applicationDefault(), projectId: args.project });
  const db = getFirestore();
  const auth = getAuth();
  return runMigration(args, { db, auth });
}

// SKY-003 round 14 (M-G7): the driver body, split from main() so the
// test driver can call it with an in-memory fake Firestore/Auth and
// prove the --apply suspension guard aborts BEFORE any phase or
// write (the round-13 mutation check M-G7 removed the guard call
// and zero tests failed — a coverage gap, not an absent guard).
export async function runMigration(args, { db, auth }) {
  const runId = `run-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  console.log(`migration ${runId} — project ${args.project} — ${args.apply ? 'APPLY' : 'DRY RUN (no writes)'}`);
  if (args.apply) {
    console.log('APPLY mode: backup confirmed with --confirm-backup. Writing changes + audit records.');
  }
  // SKY-003 round 13 (Fix 4): --apply refuses unless bid writes are
  // suspended — see assertWritesSuspended above. The guard runs
  // before ANY phase reads, so a refused run writes nothing and
  // changes nothing.
  if (args.apply) {
    await assertWritesSuspended(db);
    console.log('Write suspension confirmed (system/maintenance bidsWriteSuspended == true).');
  }
  const ctx = makeCtx({ db, auth, apply: args.apply, runId });
  ctx.project = args.project;
  ctx.startedAt = new Date().toISOString();

  const countsBefore = await phase0Inventory(db);
  console.log('Phase 0 inventory (before):', JSON.stringify(countsBefore, null, 2));
  // SKY-003 round 9 (f): surface the invalid-expiry invitation
  // lists where staff will see them — a dedicated section, not
  // buried in the Phase 0 JSON blob above. Nothing is auto-revoked
  // or reissued by this run; staff reissue each one (stamps a fresh
  // 30-day expiry) or revoke it. (Round 11: the lists cover EVERY
  // invalid expiry form, not just missing — the label changed from
  // NO-EXPIRY to INVALID-EXPIRY to match.)
  const noExpiryTotal = countsBefore.invitesNoExpiry.length + countsBefore.bidTokensNoExpiry.length;
  if (noExpiryTotal > 0) {
    console.log(`Invalid-expiry invitations needing staff review (${noExpiryTotal}): reissue each (stamps a fresh 30-day expiry) or revoke it — this run changes nothing.`);
    for (const p of countsBefore.invitesNoExpiry) console.log('INVALID-EXPIRY portal invite:', p);
    for (const t of countsBefore.bidTokensNoExpiry) console.log('INVALID-EXPIRY magic-link token:', JSON.stringify(t));
  } else {
    console.log('Invalid-expiry invitations needing staff review (0): none.');
  }
  await phase1LinkAudit(db, auth, ctx);
  await phase2BidOwnership(db, ctx);
  await phase3BidRequestBackfill(db, ctx);
  await phase4VendorsBackfill(db, ctx);
  await ctx.writer.flush();
  // SKY-003 round 11 (Fix 2): the trusted invitation set reads the
  // post-phase-4 vendors[] — flush first so a rebuilt array is
  // visible, then flush again so phase 5 verifies the written sets.
  await phase4bTrustedInvites(db, ctx);
  await ctx.writer.flush();

  const countsAfter = await phase5Verification(db);
  console.log('Phase 5 inventory (after):', JSON.stringify(countsAfter, null, 2));
  console.log(`planned changes: ${ctx.planned.length}, flagged for staff: ${ctx.flagged.length}`);
  for (const p of ctx.planned) console.log('PLAN:', JSON.stringify(p));
  for (const f of ctx.flagged) console.log('FLAG:', JSON.stringify(f));

  if (ctx.apply) {
    await writeAuditRecords(db, ctx, countsBefore, countsAfter);
    console.log(`Audit records written: migrationRuns/${runId} (+ ${ctx.flagged.length} flagged docs, ${ctx.queueEntries.length} linkReviewQueue entries).`);
    // SKY-003 round 14 (Fix 4, deployment certification): the
    // migration-completion marker the deploy workflow gates on.
    // The new rules depend on two migration-populated authorization
    // fields (ownerDisputed: false, trustedInvitedSubIds); the
    // workflow refuses to deploy unless this doc proves an --apply
    // run completed against this project at the required schema
    // version. Written only in apply mode, after every phase and
    // the audit records — a dry run or an aborted apply never
    // stamps it. Bump MIGRATION_SCHEMA_VERSION (here AND in
    // .github/workflows/deploy-on-push.yml) whenever a future
    // deploy depends on a new migration having run first.
    //
    // P0 round 2 / P1: a run that leaves flagged items is NOT complete.
    // The marker is still written (it records that the run happened and
    // how many items need staff reconciliation), but with an explicit
    // status: 'complete' ONLY when flagged == 0, otherwise 'flagged'
    // (complete: false). The deploy gate requires status == 'complete'
    // AND flagged == 0, so a flagged run can no longer certify a deploy.
    // Reconcile the flagged items, re-run --apply, and a clean run
    // overwrites this marker with status 'complete'.
    await db.collection('system').doc('bidMigration').set(buildMigrationMarker({
      runId,
      project: args.project,
      flaggedCount: ctx.flagged.length,
    }));
    console.log(`Migration marker written: system/bidMigration schemaVersion=${MIGRATION_SCHEMA_VERSION} runId=${runId} status=${ctx.flagged.length ? 'flagged' : 'complete'} flagged=${ctx.flagged.length}.`);
  } else {
    console.log('Dry run only — nothing was written. Re-run with --apply --confirm-backup (and Tyler\'s yes) to write.');
  }
  if (ctx.flagged.length) {
    console.log(`${ctx.flagged.length} item(s) need staff reconciliation — see FLAG lines above.`);
    return 1;
  }
  return 0;
}

import { fileURLToPath } from 'node:url';

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error('migration failed:', e?.message || e);
      if (e?.message && /credential|Could not load the default credentials|UNAUTHENTICATED/i.test(e.message)) {
        console.error('No Google credentials found — run `gcloud auth application-default login` or set GOOGLE_APPLICATION_CREDENTIALS first.');
      }
      process.exit(2);
    });
}
