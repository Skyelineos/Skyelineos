/**
 * Migration script test driver (SKY-003 round 7, P5).
 *
 * Proves scripts/migrate-bid-ownership.mjs against an in-memory fake
 * Firestore + fake Auth — no emulator, no network, no live Firebase.
 * Run: `node --test scripts/migrate-bid-ownership.test.mjs`
 * (requires the root node_modules installed so `firebase-admin`
 * resolves for the script's imports).
 *
 * What is proven here:
 *  1. Arg parsing/validation: --project required; production refused
 *     without --allow-production; --apply requires --confirm-backup.
 *  2. Dry run writes NOTHING (store byte-identical before/after) while
 *     still producing the full inventory + planned changes + flags.
 *  3. Apply mode: links stamped only on proof (verified email / used
 *     invite); unproven links flagged + queued; bid ownership backfilled
 *     only on exactly-one agreement; bidRequestId backfilled only on
 *     exactly-one match; vendors[] rebuilt from bids + invitedSubIds;
 *     audit records written (run doc + flagged docs); a committed batch
 *     is never reused (the fake batch throws on double commit — the
 *     apply run completes, proving fresh batches per chunk).
 *  4. Idempotency: a second apply changes nothing further.
 *  5. Phase 5 verification: after apply, only flagged items remain.
 *  6. (SKY-003 round 8, F5 repair) A stale populated subUserId is
 *     flagged, never trusted or copied; a raw UID in invitedSubIds
 *     is not copied without proof; existing nonempty vendors[] are
 *     audited and left untouched when untrusted; phase 3 never infers
 *     a bid request from an unverified stale subUserId; the merge
 *     cannot inject an unproven uid into a contact row; a verified
 *     subUserId IS used by the fallback.
 */
import { describe, test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseArgs,
  validateArgs,
  phase0Inventory,
  phase1LinkAudit,
  phase2BidOwnership,
  phase3BidRequestBackfill,
  phase4VendorsBackfill,
  phase4bTrustedInvites,
  phase5Verification,
  writeAuditRecords,
  assertWritesSuspended,
  runMigration,
  MIGRATION_SCHEMA_VERSION,
  buildMigrationMarker,
  ChunkedWriter,
} from './migrate-bid-ownership.mjs';

// ── In-memory fake Firestore ──────────────────────────────────────────────
// Mirrors the real SDK's failure mode that matters here: a committed
// WriteBatch throws if it is ever used again.

function docsAt(store, collectionPath) {
  const out = [];
  for (const [key, data] of store.entries()) {
    if (!key.startsWith(`${collectionPath}/`)) continue;
    const rest = key.slice(collectionPath.length + 1);
    if (rest.includes('/')) continue;
    out.push({ id: rest, data: () => data, ref: new FakeDocRef(store, key) });
  }
  return out;
}

class FakeDocRef {
  constructor(store, path) {
    this.store = store;
    this.path = path;
    this.id = path.split('/').pop();
  }

  async get() {
    const data = this.store.get(this.path);
    return { id: this.id, ref: this, exists: data !== undefined, data: () => data };
  }

  async set(data) {
    this.store.set(this.path, { ...(this.store.get(this.path) || {}), ...data });
  }

  collection(name) {
    return new FakeCollectionRef(this.store, `${this.path}/${name}`);
  }
}

class FakeQuery {
  constructor(store, collectionPath, conditions = []) {
    this.store = store;
    this.collectionPath = collectionPath;
    this.conditions = conditions;
  }

  where(field, _op, value) {
    return new FakeQuery(this.store, this.collectionPath, [...this.conditions, [field, value]]);
  }

  limit(_n) {
    return this;
  }

  async get() {
    const docs = docsAt(this.store, this.collectionPath).filter((d) =>
      this.conditions.every(([f, v]) => (d.data() || {})[f] === v),
    );
    return { docs, empty: docs.length === 0 };
  }
}

class FakeCollectionRef {
  constructor(store, path) {
    this.store = store;
    this.path = path;
  }

  doc(id) {
    return new FakeDocRef(this.store, id ? `${this.path}/${id}` : `${this.path}/auto-${this.store.size}`);
  }

  async add(data) {
    const ref = this.doc(`auto-${this.store.size}-${Date.now() % 100000}`);
    await ref.set(data);
    return ref;
  }

  where(field, op, value) {
    return new FakeQuery(this.store, this.path, [[field, value]]);
  }

  async get() {
    const docs = docsAt(this.store, this.path);
    return { docs, empty: docs.length === 0 };
  }
}

class FakeBatch {
  constructor(store, tracker) {
    this.store = store;
    this.tracker = tracker;
    this.staged = [];
    this.committed = false;
  }

  update(ref, data) {
    if (this.committed) throw new Error('Batch already committed — a committed batch cannot be reused');
    this.staged.push({ ref, data });
  }

  async commit() {
    if (this.committed) throw new Error('Batch already committed — a committed batch cannot be reused');
    this.committed = true;
    this.tracker.commits += 1;
    for (const { ref, data } of this.staged) {
      const cur = this.store.get(ref.path) || {};
      this.store.set(ref.path, { ...cur, ...data });
    }
  }
}

class FakeFirestore {
  constructor(seed = {}) {
    this.store = new Map(Object.entries(seed));
    this.batchTracker = { created: 0, commits: 0 };
  }

  collection(name) {
    return new FakeCollectionRef(this.store, name);
  }

  collectionGroup(name) {
    const docs = [];
    for (const [key, data] of this.store.entries()) {
      const parts = key.split('/');
      const idx = parts.indexOf(name);
      if (idx >= 0 && idx === parts.length - 2) {
        docs.push({ id: parts[parts.length - 1], data: () => data, ref: new FakeDocRef(this.store, key) });
      }
    }
    return { get: async () => ({ docs, empty: docs.length === 0 }) };
  }

  batch() {
    this.batchTracker.created += 1;
    return new FakeBatch(this.store, this.batchTracker);
  }
}

function makeAuth(map) {
  return {
    getUser: async (uid) => {
      const rec = map[uid];
      if (!rec) throw new Error('User not found');
      return rec;
    },
  };
}

function snapshot(store) {
  return JSON.stringify([...store.entries()].sort(), null, 0);
}

// ── Representative seed data ──────────────────────────────────────────────

function seedStore() {
  return {
    'users/u1': { role: 'sub', email: 'sub1@test.local' },
    'users/u2': { role: 'sub', email: 'sub2@test.local' },
    'users/u3': { role: 'sub', email: 'sub3@test.local' },
    'users/gc1': { role: 'gc', email: 'gc@test.local' },
    // c1: verified-email proof (u1 verified, email matches).
    'contacts/c1': { linkedUserId: 'u1', email: 'sub1@test.local' },
    // c2: invite proof only (u2's Auth email differs from the contact's).
    'contacts/c2': { linkedUserId: 'u2', email: 'other@test.local' },
    // c3: NO proof (u3 unverified, no invite) — flagged + queued.
    'contacts/c3': { linkedUserId: 'u3', email: 'sub3@test.local' },
    // c4: already trusted — untouched.
    'contacts/c4': { linkedUserId: 'u1', linkedVia: 'verified_email', email: 'sub1@test.local' },
    'portalInvites/inv1': { contactId: 'c2', claimedByUid: 'u2', status: 'used' },
    // b1: no subUserId; subId + trusted contact agree on u1 — backfill.
    'bids/b1': { subId: 'u1', subContactId: 'c1', submittedByUid: 'gc1', status: 'received', totalAmount: 1000, trade: 'Electrical', projectId: 'p1', bidRequestId: 'r1' },
    // b2: no subUserId; subId is stale (ghost) — flagged, never guessed.
    'bids/b2': { subId: 'ghost', subContactId: 'c1', submittedByUid: 'gc1', status: 'received', totalAmount: 2000, trade: 'Electrical', projectId: 'p1', bidRequestId: 'r1' },
    // b3: no bidRequestId; exactly one match (r1) — backfill.
    'bids/b3': { subUserId: 'u1', subContactId: 'c1', submittedByUid: 'u1', status: 'received', totalAmount: 3000, trade: 'Electrical', projectId: 'p1' },
    // b4: no bidRequestId; matches r1 AND r4 — flagged (never guesses).
    'bids/b4': { subUserId: 'u1', subContactId: 'c9', submittedByUid: 'u1', status: 'received', totalAmount: 4000, trade: 'Electrical', projectId: 'p1' },
    // b5: no bidRequestId and no projectId — flagged.
    'bids/b5': { subUserId: 'u1', subContactId: 'c1', submittedByUid: 'u1', status: 'received', totalAmount: 5000, trade: 'Electrical' },
    // b6: the bid r5's vendors[] rebuild is built from.
    'bids/b6': { subUserId: 'u2', subContactId: 'c2', submittedByUid: 'u2', status: 'received', totalAmount: 6000, trade: 'Plumbing', projectId: 'p1', bidRequestId: 'r5' },
    'projects/p1/bidRequests/r1': { trade: 'Electrical', vendors: [{ linkedUserId: 'u1', contactId: 'c1', email: 'sub1@test.local' }], invitedSubIds: ['u1', 'c1', 'sub1@test.local'] },
    'projects/p1/bidRequests/r2': { trade: 'Plumbing', vendors: [{ linkedUserId: 'u2', contactId: 'c2', email: 'other@test.local' }], invitedSubIds: ['u2', 'c2'] },
    'projects/p1/bidRequests/r4': { trade: 'Electrical', vendors: [{ contactId: 'c9' }], invitedSubIds: ['c9'] },
    // r5: no vendors array — rebuilt from b6 + invitedSubIds.
    'projects/p1/bidRequests/r5': { trade: 'Plumbing', invitedSubIds: ['u2', 'c2'] },
    // r6: no vendors, no bids, no invitees — flagged, cannot rebuild.
    'projects/p1/bidRequests/r6': { trade: 'Roofing' },
    // r7 (SKY-003 round 11, Fix 2): the br-stale analog — a vendors[]
    // row whose linkedUserId is UNPROVEN (u3 via c3: no trusted
    // linkedVia, u3 unverified). Phase 4 flags the row; phase 4b must
    // NOT trust u3 (trusted set empty) and must quarantine it, so the
    // read rule's UID arm can never admit u3 to this request again.
    'projects/p1/bidRequests/r7': { trade: 'Roofing', vendors: [{ linkedUserId: 'u3', contactId: 'c3', email: 'sub3@test.local' }], invitedSubIds: ['u3', 'c3', 'sub3@test.local'] },
  };
}

const AUTH_MAP = {
  u1: { uid: 'u1', email: 'sub1@test.local', emailVerified: true },
  u2: { uid: 'u2', email: 'sub2@test.local', emailVerified: true },
  u3: { uid: 'u3', email: 'sub3@test.local', emailVerified: false },
};

function makeCtx(db, auth, apply) {
  return {
    db,
    auth,
    apply,
    runId: 'run-test',
    writer: new ChunkedWriter(db),
    planned: [],
    flagged: [],
    changes: [],
    queueEntries: [],
  };
}

async function runAllPhases(db, auth, ctx) {
  const before = await phase0Inventory(db);
  await phase1LinkAudit(db, auth, ctx);
  await phase2BidOwnership(db, ctx);
  await phase3BidRequestBackfill(db, ctx);
  await phase4VendorsBackfill(db, ctx);
  await ctx.writer.flush();
  // SKY-003 round 11 (Fix 2): the trusted invitation set reads the
  // post-phase-4 vendors[] — flush first so a rebuilt array is
  // visible, then flush again so the written sets are in the store
  // for phase 5 / the assertions below.
  await phase4bTrustedInvites(db, ctx);
  await ctx.writer.flush();
  const after = await phase5Verification(db);
  return { before, after };
}

// ── Tests ─────────────────────────────────────────────────────────────────

describe('migration script: CLI parsing + validation', () => {
  test('--project is required', () => {
    assert.throws(() => validateArgs(parseArgs([])), /--project is required/);
  });

  test('production project refused without --allow-production', () => {
    assert.throws(
      () => validateArgs(parseArgs(['--project', 'skyelineos'])),
      /without --allow-production/,
    );
  });

  test('production project allowed with --allow-production', () => {
    validateArgs(parseArgs(['--project', 'skyelineos', '--allow-production']));
  });

  test('staging project needs no --allow-production', () => {
    validateArgs(parseArgs(['--project', 'skyelineos-staging']));
  });

  test('--apply requires --confirm-backup', () => {
    assert.throws(
      () => validateArgs(parseArgs(['--project', 'skyelineos-staging', '--apply'])),
      /--confirm-backup/,
    );
  });

  test('--apply with --confirm-backup passes validation', () => {
    validateArgs(parseArgs(['--project', 'skyelineos-staging', '--apply', '--confirm-backup']));
  });

  test('unknown argument throws', () => {
    assert.throws(() => parseArgs(['--project', 'x', '--nope']), /Unknown argument/);
  });
});

describe('migration script: dry run writes nothing', () => {
  let db;
  let auth;
  beforeEach(() => {
    db = new FakeFirestore(seedStore());
    auth = makeAuth(AUTH_MAP);
  });

  test('inventory counts match the seed', async () => {
    const inv = await phase0Inventory(db);
    assert.equal(inv.bids, 6);
    assert.deepEqual(inv.noOwner, ['b1', 'b2']);
    assert.deepEqual(inv.noRequest, ['b3', 'b4', 'b5']);
    assert.deepEqual(inv.noProject, ['b5']);
    assert.deepEqual(inv.conflict, []);
    assert.equal(inv.contacts, 4);
    assert.deepEqual(inv.unprovenLinks, ['c1', 'c2', 'c3']);
    assert.equal(inv.requests, 6);
    assert.deepEqual(inv.requestsNoVendors, ['projects/p1/bidRequests/r5', 'projects/p1/bidRequests/r6']);
  });

  test('dry run plans everything and writes nothing', async () => {
    const before = snapshot(db.store);
    const ctx = makeCtx(db, auth, false);
    const { before: inventory, after } = await runAllPhases(db, auth, ctx);
    // Store byte-identical: dry run writes NOTHING (no stamps, no
    // backfills, no run doc, no queue entries).
    assert.equal(snapshot(db.store), before);
    // Capture the full dry-run inventory + plan as JSON (evidence for
    // the round-7 report — this is what a real dry run prints).
    console.log(
      'DRY-RUN-INVENTORY ' +
        JSON.stringify({ inventory, planned: ctx.planned, flagged: ctx.flagged }, null, 2),
    );
    // SKY-003 round 10 (C2): 10 planned, not 5 — the five
    // explicit-false stamps are planned too (b1's backfill + b3/b4/b5/b6
    // verified). Dry run still writes nothing.
    // SKY-003 round 11 (Fix 2): 14 planned — phase 4b adds four
    // trusted-invitation sets (r1, r2, r5, r7).
    // SKY-003 round 13 (Fix 1): still 14 planned — b4's planned
    // stamp flips direction (ownerDisputed -> true instead of
    // -> false: its only claim is now-corroborating submittedByUid),
    // so the count is unchanged and the kinds list below is too.
    assert.equal(ctx.planned.length, 14);
    assert.deepEqual(
      ctx.planned.map((p) => p.kind).sort(),
      ['bid-owner', 'bid-owner', 'bid-owner', 'bid-owner', 'bid-owner', 'bid-owner', 'bid-request', 'link', 'link', 'trustedInvites', 'trustedInvites', 'trustedInvites', 'trustedInvites', 'vendors'],
    );
    // SKY-003 round 13 (Fix 1): 7 flags, not 6 — b4 gains a
    // bid-owner flag (its populated subUserId has no independent
    // proof once submittedByUid is corroborating-only).
    assert.equal(ctx.flagged.length, 7);
    assert.deepEqual(
      ctx.flagged.map((f) => `${f.kind}:${f.id}`).sort(),
      ['bid-owner:b2', 'bid-owner:b4', 'bid-request:b4', 'bid-request:b5', 'link:c3', 'vendors:projects/p1/bidRequests/r6', 'vendors:projects/p1/bidRequests/r7'],
    );
    // And the post-run inventory is unchanged (nothing was written).
    assert.deepEqual(after.noOwner, ['b1', 'b2']);
    assert.deepEqual(after.unprovenLinks, ['c1', 'c2', 'c3']);
  });
});

describe('migration script: apply mode', () => {
  let db;
  let auth;
  beforeEach(() => {
    db = new FakeFirestore(seedStore());
    auth = makeAuth(AUTH_MAP);
  });

  test('apply stamps only proven links, backfills only exact matches, rebuilds vendors, audits everything', async () => {
    const ctx = makeCtx(db, auth, true);
    const { after } = await runAllPhases(db, auth, ctx);
    // Phase 1 — links: c1 verified-email, c2 invite, c3 flagged + queued.
    assert.equal(db.store.get('contacts/c1').linkedVia, 'verified_email');
    assert.equal(db.store.get('contacts/c2').linkedVia, 'invite');
    assert.equal(db.store.get('contacts/c3').linkedVia, undefined);
    assert.equal(db.store.get('contacts/c4').linkedVia, 'verified_email');
    const queueDocs = [...db.store.entries()].filter(([k]) => k.startsWith('linkReviewQueue/'));
    assert.equal(queueDocs.length, 1);
    assert.equal(queueDocs[0][1].contactId, 'c3');
    assert.equal(queueDocs[0][1].source, 'migration');
    assert.equal(queueDocs[0][1].status, 'pending');
    // Phase 2 — ownership: b1 backfilled, b2 flagged (stale subId).
    assert.equal(db.store.get('bids/b1').subUserId, 'u1');
    assert.equal(db.store.get('bids/b1').subId, 'u1');
    assert.equal(db.store.get('bids/b2').subUserId, undefined);
    // Phase 3 — requests: b3 -> r1, b4/b5 flagged.
    assert.equal(db.store.get('bids/b3').bidRequestId, 'r1');
    assert.equal(db.store.get('bids/b4').bidRequestId, undefined);
    assert.equal(db.store.get('bids/b5').bidRequestId, undefined);
    // Phase 4 — vendors: r5 rebuilt from b6 + invitedSubIds, r6 flagged.
    const r5vendors = db.store.get('projects/p1/bidRequests/r5').vendors;
    assert.equal(r5vendors.length, 1);
    assert.equal(r5vendors[0].contactId, 'c2');
    assert.equal(r5vendors[0].linkedUserId, 'u2');
    assert.equal(r5vendors[0].bidStatus, 'pending');
    assert.equal(db.store.get('projects/p1/bidRequests/r6').vendors, undefined);
    // Phase 4b — trusted invitation sets (SKY-003 round 11, Fix 2):
    // only proven uids enter the read rule's UID arm; the unproven
    // u3 on r7 is quarantined, and invitedSubIds is left intact (it
    // is a display/invite record now, not an authorization list).
    assert.deepEqual(db.store.get('projects/p1/bidRequests/r1').trustedInvitedSubIds, ['u1']);
    assert.deepEqual(db.store.get('projects/p1/bidRequests/r2').trustedInvitedSubIds, ['u2']);
    assert.deepEqual(db.store.get('projects/p1/bidRequests/r5').trustedInvitedSubIds, ['u2']);
    assert.deepEqual(db.store.get('projects/p1/bidRequests/r7').trustedInvitedSubIds, []);
    assert.deepEqual(db.store.get('projects/p1/bidRequests/r7').quarantinedInvitedUids, ['u3']);
    assert.deepEqual(db.store.get('projects/p1/bidRequests/r7').invitedSubIds, ['u3', 'c3', 'sub3@test.local']);
    // Requests with no uids at all get no trusted set written (r4,
    // r6) — an absent set reads as [] under the rule.
    assert.equal(db.store.get('projects/p1/bidRequests/r4').trustedInvitedSubIds, undefined);
    assert.equal(db.store.get('projects/p1/bidRequests/r6').trustedInvitedSubIds, undefined);
    // Batch freshness: batches were created and committed, and no
    // committed batch was ever reused (the fake throws on reuse — the
    // run completing proves fresh batches per chunk).
    assert.ok(db.batchTracker.created >= 1);
    assert.ok(db.batchTracker.commits >= 1);
    // Phase 5 — only flagged items remain.
    assert.deepEqual(after.noOwner, ['b2']);
    assert.deepEqual(after.noRequest, ['b4', 'b5']);
    assert.deepEqual(after.noProject, ['b5']);
    assert.deepEqual(after.unprovenLinks, ['c3']);
    assert.deepEqual(after.requestsNoVendors, ['projects/p1/bidRequests/r6']);
    // Flags: 7 (c3, b2, b4 x2, b5, r6, r7 — r7's unproven vendor row).
    // SKY-003 round 13 (Fix 1): b4 is flagged TWICE — its phase-3
    // bid-request flag (matches r1 AND r4) plus a new phase-2
    // bid-owner flag (its populated subUserId has no independent
    // proof once submittedByUid is corroborating-only).
    assert.equal(ctx.flagged.length, 7);
    // SKY-003 round 10 (C2): 10 changes, not 5 — the five
    // explicit-false stamps (b1's backfill + b3/b4/b5/b6 verified).
    // SKY-003 round 11 (Fix 2): 14 changes — phase 4b adds four
    // trusted-invitation sets (r1, r2, r5, r7).
    // SKY-003 round 13 (Fix 1): still 14 changes — b4's stamp flips
    // direction (ownerDisputed -> true: its only claim is
    // now-corroborating submittedByUid), so the count is unchanged.
    assert.equal(ctx.changes.length, 14);
  });

  test('writeAuditRecords writes the run doc + one flagged doc per flagged item (SKY-003 round-7 follow-up, F4)', async () => {
    // The round-7 report claimed the apply test above proves audit
    // records are written — it did not: writeAuditRecords is only
    // called by main(), never by the test driver. This test calls it
    // directly and pins the audit trail (the core of P5's "auditable
    // approval" requirement). Removing the call in main() — or
    // breaking the doc shape — must fail here.
    const ctx = makeCtx(db, auth, true);
    ctx.startedAt = '2026-12-09T00:00:00.000Z';
    const { before, after } = await runAllPhases(db, auth, ctx);
    await writeAuditRecords(db, ctx, before, after);
    const runDoc = db.store.get('migrationRuns/run-test');
    assert.ok(runDoc, 'run doc exists');
    assert.equal(runDoc.runId, 'run-test');
    assert.equal(runDoc.mode, 'apply');
    assert.equal(runDoc.startedAt, '2026-12-09T00:00:00.000Z');
    // SKY-003 round 10 (C2): 10 changes, not 5 — the five
    // explicit-false stamps (b1's backfill + b3/b4/b5/b6 verified).
    // SKY-003 round 11 (Fix 2): 14 — phase 4b adds four
    // trusted-invitation sets.
    assert.equal(runDoc.plannedChanges, 14);
    assert.equal(runDoc.appliedChanges, 14);
    // SKY-003 round 13 (Fix 1): 7 flags, not 6 — b4 gains a
    // bid-owner flag (its populated subUserId has no independent
    // proof once submittedByUid is corroborating-only).
    assert.equal(runDoc.flagged, 7);
    assert.equal(runDoc.changes.length, 14);
    assert.equal(runDoc.flaggedItems.length, 7);
    assert.equal(runDoc.queueEntries.length, 1);
    // A change carries old/new values + proof basis.
    const linkChange = runDoc.changes.find((c) => c.docPath === 'contacts/c1');
    assert.ok(linkChange, 'c1 link change recorded');
    assert.equal(linkChange.oldValue, null);
    assert.equal(linkChange.newValue, 'verified_email');
    assert.match(linkChange.proof, /verified-email/);
    // One flagged subcollection doc per flagged item, keyed
    // `{kind}__{id}` with unsafe characters replaced.
    const flaggedIds = [
      'link__c3',
      'bid-owner__b2',
      'bid-owner__b4',
      'bid-request__b4',
      'bid-request__b5',
      'vendors__projects_p1_bidRequests_r6',
      'vendors__projects_p1_bidRequests_r7',
    ];
    for (const safeId of flaggedIds) {
      const doc = db.store.get(`migrationRuns/run-test/flagged/${safeId}`);
      assert.ok(doc, `flagged doc ${safeId} exists`);
      assert.equal(doc.runId, 'run-test');
      assert.match(doc.detail, /\S/);
    }
    const flaggedDoc = db.store.get('migrationRuns/run-test/flagged/link__c3');
    assert.equal(flaggedDoc.kind, 'link');
    assert.equal(flaggedDoc.id, 'c3');
    // Dry run must NOT write audit records (runAllPhases never calls
    // writeAuditRecords on its own).
    const dryDb = new FakeFirestore(seedStore());
    const dryCtx = makeCtx(dryDb, auth, false);
    await runAllPhases(dryDb, auth, dryCtx);
    assert.equal(dryDb.store.get('migrationRuns/run-test'), undefined);
  });

  test('second apply is a no-op for already-fixed docs', async () => {
    const ctx1 = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx1);
    // SKY-003 round 10 (C2): 10, not 5 — the five explicit-false
    // stamps are new (b1's backfill + b3/b4/b5/b6 verified). The stamp
    // is idempotent: a second run finds ownerDisputed already false
    // and writes nothing.
    // SKY-003 round 11 (Fix 2): 14 — phase 4b adds four
    // trusted-invitation sets; the second run recomputes the same
    // sets and writes nothing.
    assert.equal(ctx1.changes.length, 14);
    const afterFirst = snapshot(db.store);
    // Second run: same flags re-derived, but ZERO new changes.
    const ctx2 = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx2);
    assert.equal(ctx2.changes.length, 0);
    assert.equal(ctx2.planned.length, 0);
    // SKY-003 round 13 (Fix 1): 7 flags — b4's bid-owner flag is
    // re-derived on the second run too.
    assert.equal(ctx2.flagged.length, 7);
    assert.equal(snapshot(db.store), afterFirst);
  });

  test('ChunkedWriter never reuses a committed batch (fresh batch per chunk)', async () => {
    // Force many writes through one writer with a tiny effective
    // limit by staging 3 updates and flushing twice: the second
    // flush must use a fresh batch, not the committed one.
    const writer = new ChunkedWriter(db);
    const ref = db.collection('contacts').doc('c1');
    await writer.update(ref, { linkedVia: 'verified_email' });
    await writer.flush();
    await writer.update(ref, { migrationRunId: 'run-test' });
    await writer.flush();
    // 3 batches created (initial + one fresh batch after each flush),
    // 2 commits — the second flush used a fresh batch, never the
    // committed first one.
    assert.equal(db.batchTracker.created, 3);
    assert.equal(db.batchTracker.commits, 2);
    assert.equal(db.store.get('contacts/c1').linkedVia, 'verified_email');
    assert.equal(db.store.get('contacts/c1').migrationRunId, 'run-test');
  });
});

describe('migration script: round 11 — Fix 2 trusted invitation set', () => {
  test('phase 4b plans the trusted sets in dry run and writes nothing', async () => {
    const db = new FakeFirestore(seedStore());
    const auth = makeAuth(AUTH_MAP);
    const before = snapshot(db.store);
    const ctx = makeCtx(db, auth, false);
    await runAllPhases(db, auth, ctx);
    assert.equal(snapshot(db.store), before);
    const planned = ctx.planned.filter((p) => p.kind === 'trustedInvites');
    assert.equal(planned.length, 4);
    assert.deepEqual(
      planned.map((p) => p.docPath).sort(),
      [
        'projects/p1/bidRequests/r1',
        'projects/p1/bidRequests/r2',
        'projects/p1/bidRequests/r5',
        'projects/p1/bidRequests/r7',
      ],
    );
    // r7's plan names the quarantine — the unproven uid is visible in
    // the dry-run output before anything is written. It must ALSO show
    // an EMPTY trusted set: branch (b) quarantines u3 independently
    // (its raw uid is on invitedSubIds too), so the quarantine match
    // alone would still pass if branch (a) wrongly trusted the row —
    // a mutation check caught that the trusted-set assertion was the
    // only thing pinning branch (a) for r7 (SKY-003 round 11).
    const r7 = planned.find((p) => p.docPath.endsWith('/r7'));
    assert.match(r7.change, /quarantined \[u3\]/);
    assert.match(r7.change, /trustedInvitedSubIds \[\]/);
  });
});

describe('migration script: round 12 — Fix 1 evidence tiers + Fix 2 request-specific invitation proof', () => {
  // Fix 1: the exact disputed record the new manual route produces
  // (POST /api/bids/record-manual): subUserId and subId copied from
  // the same vendor-row UID, submitted by the GC, contact link
  // unproven. The migration must NOT clear its disputed marker on
  // the agreement of the two copied UID fields.
  test('a manual-route disputed record stays disputed — subId agreement alone never clears it (SKY-003 round 12, Fix 1)', async () => {
    const db = new FakeFirestore({
      'users/u3': { role: 'sub', email: 'sub3@test.local' },
      'users/gc1': { role: 'gc', email: 'gc@test.local' },
      // c3: unproven link (u3 unverified, no invite) — the contact
      // the manual route copied the uid from.
      'contacts/c3': { linkedUserId: 'u3', email: 'sub3@test.local' },
      'bids/b-manual-disputed': {
        subUserId: 'u3', subId: 'u3', subContactId: 'c3', submittedByUid: 'gc1',
        status: 'pending_review', submissionMethod: 'manual', ownerDisputed: true,
        totalAmount: 100, trade: 'Roofing', projectId: 'p1', bidRequestId: 'r7',
      },
      'projects/p1/bidRequests/r7': { trade: 'Roofing', vendors: [{ linkedUserId: 'u3', contactId: 'c3', email: 'sub3@test.local' }], invitedSubIds: ['u3', 'c3', 'sub3@test.local'] },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await phase1LinkAudit(db, auth, ctx);
    await phase2BidOwnership(db, ctx);
    await ctx.writer.flush();
    // Still disputed, and the flag names the missing independent
    // proof — the old code cleared this (subId agreed with
    // subUserId) and the record would have become sub-visible.
    assert.equal(db.store.get('bids/b-manual-disputed').ownerDisputed, true);
    assert.equal(ctx.verifiedSubUserIds.has('bids/b-manual-disputed'), false);
    const flag = ctx.flagged.find((f) => f.kind === 'bid-owner' && f.id === 'b-manual-disputed');
    assert.ok(flag, 'manual disputed record must be flagged');
    assert.match(flag.detail, /no independent proof/);
    assert.equal(ctx.changes.some((c) => c.docPath === 'bids/b-manual-disputed'), false);
  });

  test('a manual-route record WITH a proven contact clears the dispute (SKY-003 round 12, Fix 1 — control)', async () => {
    const db = new FakeFirestore({
      'users/u1': { role: 'sub', email: 'sub1@test.local' },
      'users/gc1': { role: 'gc', email: 'gc@test.local' },
      // c1: verified-email proof (u1 verified, email matches).
      'contacts/c1': { linkedUserId: 'u1', email: 'sub1@test.local' },
      'bids/b-manual-proven': {
        subUserId: 'u1', subId: 'u1', subContactId: 'c1', submittedByUid: 'gc1',
        status: 'pending_review', submissionMethod: 'manual', ownerDisputed: true,
        totalAmount: 100, trade: 'Roofing', projectId: 'p1', bidRequestId: 'r1',
      },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await phase1LinkAudit(db, auth, ctx);
    await phase2BidOwnership(db, ctx);
    await ctx.writer.flush();
    assert.equal(db.store.get('bids/b-manual-proven').ownerDisputed, false);
    assert.equal(ctx.verifiedSubUserIds.has('bids/b-manual-proven'), true);
    assert.equal(ctx.flagged.some((f) => f.kind === 'bid-owner' && f.id === 'b-manual-proven'), false);
  });

  test('an unpopulated bid with ONLY a subId naming a user is not backfilled (SKY-003 round 12, Fix 1)', async () => {
    const db = new FakeFirestore({
      'users/u1': { role: 'sub', email: 'sub1@test.local' },
      'users/gc1': { role: 'gc', email: 'gc@test.local' },
      // No subContactId, submitter is the GC (not a sub) — the only
      // identifier is the copied subId. The old code backfilled
      // subUserId u1 on it, laundering the recording path's own uid
      // into a "verified" owner.
      'bids/b-subid-only': {
        subId: 'u1', submittedByUid: 'gc1',
        status: 'received', totalAmount: 100, trade: 'Roofing', projectId: 'p1', bidRequestId: 'r1',
      },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await phase2BidOwnership(db, ctx);
    await ctx.writer.flush();
    assert.equal(db.store.get('bids/b-subid-only').subUserId, undefined);
    assert.equal(ctx.verifiedSubUserIds.has('bids/b-subid-only'), false);
    const flag = ctx.flagged.find((f) => f.kind === 'bid-owner' && f.id === 'b-subid-only');
    assert.ok(flag, 'subId-only bid must be flagged');
    assert.match(flag.detail, /no independent proof/);
  });

  // Fix 2: br-stale extended — the incorrectly inherited uid ALSO
  // owns a separate legitimate trusted contact (on a different
  // email, from a different invitation). It must still be excluded
  // unless there is separate proof it was genuinely invited to
  // THIS request.
  test('br-stale uid with a separate legitimate trusted contact is still excluded (SKY-003 round 12, Fix 2)', async () => {
    const seed = seedStore();
    // c5: a SEPARATE legitimate trusted contact for u3 — verified
    // email proof on a different email, from a different
    // invitation. The old uidProven admitted u3 on this contact
    // alone; the contact is not tied to r7's invitation.
    seed['contacts/c5'] = { linkedUserId: 'u3', linkedVia: 'verified_email', email: 'other3@test.local' };
    const db = new FakeFirestore(seed);
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    const r7 = db.store.get('projects/p1/bidRequests/r7');
    assert.deepEqual(r7.trustedInvitedSubIds, []);
    assert.deepEqual(r7.quarantinedInvitedUids, ['u3']);
    // The sets are disjoint — no uid is simultaneously trusted and
    // quarantined.
    assert.equal(r7.trustedInvitedSubIds.some((u) => r7.quarantinedInvitedUids.includes(u)), false);
  });

  test('a uid whose verified Auth email matches an invited email IS admitted even when its row contact is unproven (SKY-003 round 12, Fix 2 — control)', async () => {
    const db = new FakeFirestore({
      'users/u2': { role: 'sub', email: 'sub2@test.local' },
      // c2x: links u2 but is UNPROVEN (no linkedVia, contact email
      // does not match u2's verified Auth email, no invite).
      'contacts/c2x': { linkedUserId: 'u2', email: 'other@test.local' },
      'projects/p1/bidRequests/r8': {
        trade: 'Plumbing',
        vendors: [{ linkedUserId: 'u2', contactId: 'c2x', email: 'sub2@test.local' }],
        invitedSubIds: ['u2', 'c2x', 'sub2@test.local'],
      },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    const r8 = db.store.get('projects/p1/bidRequests/r8');
    // Branch (a) quarantines u2 (row contact unproven) but branch
    // (b) proves it — u2's verified Auth email IS an invited email
    // on this request, so u2 was genuinely invited. The proof
    // stands; the sets stay disjoint (quarantine never overrides a
    // genuine request-specific proof).
    assert.deepEqual(r8.trustedInvitedSubIds, ['u2']);
    assert.deepEqual(r8.quarantinedInvitedUids, []);
  });

  test('a uid proven by its row contact stays trusted when its raw invited entry has no email tie (SKY-003 round 12, Fix 2 — disjoint sets)', async () => {
    const db = new FakeFirestore({
      'users/u1': { role: 'sub', email: 'sub1@test.local' },
      // c1: verified-email proof (u1 verified, email matches).
      'contacts/c1': { linkedUserId: 'u1', email: 'sub1@test.local' },
      'projects/p1/bidRequests/r9': {
        trade: 'Electrical',
        vendors: [{ linkedUserId: 'u1', contactId: 'c1', email: 'sub1@test.local' }],
        // c1 is deliberately NOT an invited entry, and the invited
        // email belongs to someone else — so branch (b) cannot prove
        // u1 and would quarantine it. Branch (a) proves it via the
        // row's own contact. The uid is trusted, never quarantined.
        invitedSubIds: ['u1', 'other@test.local'],
      },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    const r9 = db.store.get('projects/p1/bidRequests/r9');
    assert.deepEqual(r9.trustedInvitedSubIds, ['u1']);
    assert.deepEqual(r9.quarantinedInvitedUids, []);
  });
});

describe('migration script: round 13 — Fix 1 submittedByUid corroborating-only + Fix 2 composite grouping', () => {
  // Fix 1: the twelfth review's counterexample — a historical bid
  // whose submittedByUid names a current sub-role user, with no
  // trusted contact link and no other independent evidence. The old
  // code treated that as PROVEN (it only proves current role, not
  // that the named user originally submitted the bid — the old
  // Firestore rule never bound submittedByUid to the authenticated
  // writer). It must stay disputed and gain no authorization.
  test('a historically forged submittedByUid stays disputed — a sub-role submitter alone never proves ownership (SKY-003 round 13, Fix 1)', async () => {
    const db = new FakeFirestore({
      'users/u2': { role: 'sub', email: 'sub2@test.local' },
      // No contact for u2 at all: the ONLY identifiers are the bid's
      // own copied fields. A direct write under the old rules could
      // have stamped any uid here.
      'bids/b-forged': {
        subUserId: 'u2', subId: 'u2', submittedByUid: 'u2',
        status: 'received', totalAmount: 100, trade: 'Electrical',
        projectId: 'p1', bidRequestId: 'r-forged', ownerDisputed: true,
      },
      'projects/p1/bidRequests/r-forged': { trade: 'Electrical', invitedSubIds: [] },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    // Still disputed, never verified — and the flag names the actual
    // defect (this is a code-derived counterexample, not evidence
    // such a forged record exists in production).
    assert.equal(db.store.get('bids/b-forged').ownerDisputed, true);
    assert.equal(ctx.verifiedSubUserIds.has('bids/b-forged'), false);
    const flag = ctx.flagged.find((f) => f.kind === 'bid-owner' && f.id === 'b-forged');
    assert.ok(flag, 'forged-submitter bid must be flagged');
    assert.match(flag.detail, /no independent proof/);
    assert.match(flag.detail, /never bound to the authenticated writer/);
    // And phase 4 builds no authorization-bearing row from it: the
    // operational vendors[] is EMPTY (round 14, Fix 1 — the forged
    // association is quarantined in unresolvedBidAssociations, the
    // staff reconciliation record) and there is no trusted set, so
    // the forged bid produces no Firestore read access, no API
    // submission row, and no dispatch candidate.
    assert.deepEqual(db.store.get('projects/p1/bidRequests/r-forged').vendors, []);
    assert.equal(db.store.get('projects/p1/bidRequests/r-forged').trustedInvitedSubIds, undefined);
    const unresolved = db.store.get('projects/p1/bidRequests/r-forged').unresolvedBidAssociations;
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0].bidId, 'b-forged');
    assert.equal(unresolved[0].ownerVerified, false);
  });

  test('an unpopulated bid with ONLY a submittedByUid naming a sub is not backfilled (SKY-003 round 13, Fix 1)', async () => {
    const db = new FakeFirestore({
      'users/u2': { role: 'sub', email: 'sub2@test.local' },
      'bids/b-forged-unpop': {
        subId: 'u2', submittedByUid: 'u2',
        status: 'received', totalAmount: 100, trade: 'Electrical', projectId: 'p1', bidRequestId: 'r1',
      },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await phase2BidOwnership(db, ctx);
    await ctx.writer.flush();
    assert.equal(db.store.get('bids/b-forged-unpop').subUserId, undefined);
    assert.equal(ctx.verifiedSubUserIds.has('bids/b-forged-unpop'), false);
    const flag = ctx.flagged.find((f) => f.kind === 'bid-owner' && f.id === 'b-forged-unpop');
    assert.ok(flag, 'submitter-only bid must be flagged');
    assert.match(flag.detail, /no independent proof/);
    assert.match(flag.detail, /never bound to the authenticated writer/);
  });

  test('a submitter WITH a proven contact still verifies — corroboration does not break the legitimate path (SKY-003 round 13, Fix 1 — control)', async () => {
    const db = new FakeFirestore({
      'users/u1': { role: 'sub', email: 'sub1@test.local' },
      // c1: verified-email proof (u1 verified, email matches).
      'contacts/c1': { linkedUserId: 'u1', email: 'sub1@test.local' },
      'bids/b-submitter-control': {
        subUserId: 'u1', subId: 'u1', subContactId: 'c1', submittedByUid: 'u1',
        status: 'received', totalAmount: 100, trade: 'Electrical',
        projectId: 'p1', bidRequestId: 'r1', ownerDisputed: true,
      },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await phase1LinkAudit(db, auth, ctx);
    await phase2BidOwnership(db, ctx);
    await ctx.writer.flush();
    assert.equal(db.store.get('bids/b-submitter-control').ownerDisputed, false);
    assert.equal(ctx.verifiedSubUserIds.has('bids/b-submitter-control'), true);
    assert.equal(ctx.flagged.some((f) => f.kind === 'bid-owner' && f.id === 'b-submitter-control'), false);
  });

  // Fix 2: two projects share the same request document id. A bid
  // submitted against p1's request must rebuild ONLY p1's vendors[]
  // — the old bidRequestId-only grouping rebuilt p2's request too,
  // and phase 4b then trusted the laundered row as invitation
  // evidence for p2's request.
  test('a bid rebuilds only its own project request — same request id in another project gains no access (SKY-003 round 13, Fix 2)', async () => {
    const db = new FakeFirestore({
      'users/u1': { role: 'sub', email: 'sub1@test.local' },
      // c1: verified-email proof (u1 verified, email matches).
      'contacts/c1': { linkedUserId: 'u1', email: 'sub1@test.local' },
      'bids/b-cross': {
        subUserId: 'u1', subContactId: 'c1', submittedByUid: 'u1',
        status: 'received', totalAmount: 100, trade: 'Electrical',
        projectId: 'p1', bidRequestId: 'r-shared',
      },
      // p1's request: the bid's real request — u1 is invited here.
      'projects/p1/bidRequests/r-shared': { trade: 'Electrical', invitedSubIds: ['u1', 'c1', 'sub1@test.local'] },
      // p2's request: SAME document id, different project — u1 was
      // never independently invited here.
      'projects/p2/bidRequests/r-shared': { trade: 'Electrical', invitedSubIds: [] },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    // p1's request rebuilds from the bid: one row, uid kept.
    const p1vendors = db.store.get('projects/p1/bidRequests/r-shared').vendors;
    assert.equal(p1vendors.length, 1);
    assert.equal(p1vendors[0].linkedUserId, 'u1');
    assert.deepEqual(db.store.get('projects/p1/bidRequests/r-shared').trustedInvitedSubIds, ['u1']);
    // p2's request gains NOTHING: no vendors[], no trusted set, and
    // a flag records that it could not be rebuilt.
    assert.equal(db.store.get('projects/p2/bidRequests/r-shared').vendors, undefined);
    assert.equal(db.store.get('projects/p2/bidRequests/r-shared').trustedInvitedSubIds, undefined);
    assert.ok(ctx.flagged.find((f) => f.kind === 'vendors' && f.id === 'projects/p2/bidRequests/r-shared' && /cannot be rebuilt/.test(f.detail)));
  });

  // Fix 2: a disputed bid must not generate an authorization-bearing
  // row even on its OWN request. The bid below has a TRUSTED contact
  // link (c1 proves u1) but a stale subId poisons the bid — phase 2
  // flags it and never verifies it. Round 13 built a contact-only
  // row; round 14 (Fix 1) builds NO row at all — a contact-only row
  // still authorized API submissions via vendorRowIdentifiesSub's
  // contact/email arms and generated dispatch invitations. The
  // association is quarantined in unresolvedBidAssociations instead,
  // and phase 4b must not trust u1.
  test('a disputed bid builds NO operational row — quarantined unresolved, no trusted set (SKY-003 round 13 Fix 2, round 14 Fix 1)', async () => {
    const db = new FakeFirestore({
      'users/u1': { role: 'sub', email: 'sub1@test.local' },
      'users/gc1': { role: 'gc', email: 'gc@test.local' },
      // c1: verified-email proof (u1 verified, email matches).
      'contacts/c1': { linkedUserId: 'u1', email: 'sub1@test.local' },
      'bids/b-disputed': {
        subId: 'ghost', subContactId: 'c1', submittedByUid: 'u1',
        status: 'received', totalAmount: 100, trade: 'Electrical',
        projectId: 'p1', bidRequestId: 'r10',
      },
      'projects/p1/bidRequests/r10': { trade: 'Electrical', invitedSubIds: [] },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    assert.ok(ctx.flagged.find((f) => f.kind === 'bid-owner' && f.id === 'b-disputed'), 'disputed bid flagged by phase 2');
    assert.equal(ctx.verifiedSubUserIds.has('bids/b-disputed'), false);
    assert.deepEqual(db.store.get('projects/p1/bidRequests/r10').vendors, []);
    const unresolved = db.store.get('projects/p1/bidRequests/r10').unresolvedBidAssociations;
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0].bidId, 'b-disputed');
    assert.equal(unresolved[0].subContactId, 'c1');
    assert.equal(db.store.get('projects/p1/bidRequests/r10').trustedInvitedSubIds, undefined);
  });
  // Fix 6: an existing vendors[] row carrying a legacy inviteToken
  // gets the token stripped by the phase-4 audit (the row's ownership
  // data is untouched; only the credential leaves the readable doc).
  // The token lookup docs are the source of truth for redemption, so
  // links already sent keep working.
  test('phase 4 strips legacy inviteToken fields from existing vendors[] rows (SKY-003 round 13, Fix 6)', async () => {
    const db = new FakeFirestore({
      'users/u1': { role: 'sub', email: 'sub1@test.local' },
      // c1: verified-email proof (u1 verified, email matches).
      'contacts/c1': { linkedUserId: 'u1', email: 'sub1@test.local' },
      'projects/p1/bidRequests/r-legacy': {
        trade: 'Electrical',
        vendors: [{ linkedUserId: 'u1', contactId: 'c1', email: 'sub1@test.local', inviteToken: 'tok-legacy-1234567890', inviteTokenExpiresAt: '2027-01-01T00:00:00Z' }],
        invitedSubIds: ['u1', 'c1', 'sub1@test.local'],
      },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    const vendors = db.store.get('projects/p1/bidRequests/r-legacy').vendors;
    assert.equal(vendors.length, 1);
    assert.equal(vendors[0].linkedUserId, 'u1');
    assert.equal(vendors[0].contactId, 'c1');
    assert.equal(vendors[0].email, 'sub1@test.local');
    assert.equal(vendors[0].inviteToken, undefined);
    assert.equal(vendors[0].inviteTokenExpiresAt, undefined);
    // The trusted row draws no untrusted flag — the strip is not an
    // ownership repair.
    assert.equal(ctx.flagged.some((f) => f.id === 'projects/p1/bidRequests/r-legacy'), false);
  });
});

describe('migration script: round 8 — F5 repair (ChatGPT seventh review)', () => {
  // The seventh review found three bypasses in the round-7 F5 fix:
  // (a) a raw UID entry in invitedSubIds was copied into vendors[]
  // with no proof; (b) a stale populated bid subUserId was copied by
  // the fallback because phase 2 SKIPPED populated subUserId
  // entirely; (c) existing nonempty vendors[] arrays were never
  // audited. Phase 3 could also infer a bid request from an
  // unverified stale subUserId. Each test below isolates one bypass
  // and would FAIL on the round-7 code.
  function r8Seed() {
    return {
      'users/u1': { role: 'sub', email: 'sub1@test.local' },
      'users/u2': { role: 'sub', email: 'sub2@test.local' },
      'users/u3': { role: 'sub', email: 'sub3@test.local' },
      'users/gc1': { role: 'gc', email: 'gc@test.local' },
      // c1: verified-email proof (u1 verified, email matches).
      'contacts/c1': { linkedUserId: 'u1', email: 'sub1@test.local' },
      // c2: invite proof only (used invite inv1).
      'contacts/c2': { linkedUserId: 'u2', email: 'other@test.local' },
      // c3: NO proof (u3 unverified, no invite).
      'contacts/c3': { linkedUserId: 'u3', email: 'sub3@test.local' },
      // c7: no linkedUserId at all — the contact that cannot supply a uid.
      'contacts/c7': { email: 'vendor7@test.local' },
      'portalInvites/inv1': { contactId: 'c2', claimedByUid: 'u2', status: 'used' },
      // r1: the request the true owner (u1) was invited to; existing
      // vendors[] is trusted — the audit control (no flag, untouched).
      'projects/p1/bidRequests/r1': { trade: 'Electrical', vendors: [{ linkedUserId: 'u1', contactId: 'c1', email: 'sub1@test.local' }], invitedSubIds: ['u1', 'c1', 'sub1@test.local'] },
      // r-stale: rebuilt from b-stale (whose subUserId lies about u2).
      // invitedSubIds is empty on purpose: the rebuild is purely
      // bid-driven, and an empty list keeps r-stale out of phase 3's
      // match set for b-noreq (otherwise c1 would match it too and
      // the phase-3 test would see two matches instead of one).
      'projects/p1/bidRequests/r-stale': { trade: 'Electrical', invitedSubIds: [] },
      // r-uid: invited ONLY by a bare uid with no proof.
      'projects/p1/bidRequests/r-uid': { trade: 'Electrical', invitedSubIds: ['u3'] },
      // r-uid-ok: bare uid WITH proof (trusted contact c2 + the
      // invited email matching u2's verified Auth email).
      'projects/p1/bidRequests/r-uid-ok': { trade: 'Electrical', invitedSubIds: ['u2', 'sub2@test.local'] },
      // r-existing: vendors[] already carries an unproven uid.
      'projects/p1/bidRequests/r-existing': { trade: 'Electrical', vendors: [{ linkedUserId: 'u3', contactId: 'c3', email: 'sub3@test.local' }], invitedSubIds: ['u3', 'c3'] },
      // r-stale2: the trap request for phase 3 — only the stale uid
      // is on its list.
      'projects/p1/bidRequests/r-stale2': { trade: 'Electrical', invitedSubIds: ['u2'] },
      // r-merge: bare uid + unproven contact sharing one email.
      'projects/p1/bidRequests/r-merge': { trade: 'Electrical', invitedSubIds: ['u3', 'c3'] },
      // r-fallback / r-fallback-stale: rebuilt from a bid whose
      // contact cannot supply a uid, so the row's linkedUserId can
      // only come from the bid subUserId fallback.
      'projects/p1/bidRequests/r-fallback': { trade: 'Electrical', invitedSubIds: ['c7'] },
      'projects/p1/bidRequests/r-fallback-stale': { trade: 'Electrical', invitedSubIds: ['c7'] },
      // b-stale: populated subUserId u2, but subId + submitter + the
      // trusted contact all agree the owner is u1.
      'bids/b-stale': { subUserId: 'u2', subId: 'u1', subContactId: 'c1', submittedByUid: 'u1', status: 'received', totalAmount: 100, trade: 'Electrical', projectId: 'p1', bidRequestId: 'r-stale' },
      // b-noreq: same stale shape, but with NO bidRequestId — phase 3
      // must not let the stale u2 divert it to r-stale2.
      'bids/b-noreq': { subUserId: 'u2', subId: 'u1', subContactId: 'c1', submittedByUid: 'u1', status: 'received', totalAmount: 100, trade: 'Electrical', projectId: 'p1' },
      // b-fallback: VERIFIED subUserId u1 (subId + submitter agree),
      // contact c7 cannot supply a uid.
      'bids/b-fallback': { subUserId: 'u1', subId: 'u1', subContactId: 'c7', submittedByUid: 'u1', status: 'received', totalAmount: 100, trade: 'Electrical', projectId: 'p1', bidRequestId: 'r-fallback' },
      // b-fallback-stale: STALE subUserId u2, same contact.
      'bids/b-fallback-stale': { subUserId: 'u2', subId: 'u1', subContactId: 'c7', submittedByUid: 'u1', status: 'received', totalAmount: 100, trade: 'Electrical', projectId: 'p1', bidRequestId: 'r-fallback-stale' },
    };
  }

  test('stale populated subUserId is flagged and never copied into vendors[]', async () => {
    const db = new FakeFirestore(r8Seed());
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    // Phase 2 flags the disagreement — and never overwrites it.
    const ownerFlag = ctx.flagged.find((f) => f.kind === 'bid-owner' && f.id === 'b-stale');
    assert.ok(ownerFlag, 'b-stale flagged by phase 2');
    assert.match(ownerFlag.detail, /disagrees with proven owner u1/);
    assert.equal(db.store.get('bids/b-stale').subUserId, 'u2');
    // SKY-003 round 14 (Fix 1): r-stale has NO invitation evidence
    // (invitedSubIds is empty), so the disputed bid builds NO
    // operational row at all — round 13's contact-only row still
    // authorized submissions via the contact/email arms and
    // generated dispatch invitations. The association is
    // quarantined in unresolvedBidAssociations for staff
    // reconciliation. The stale u2 appears nowhere, as before.
    assert.deepEqual(db.store.get('projects/p1/bidRequests/r-stale').vendors, []);
    const unresolved = db.store.get('projects/p1/bidRequests/r-stale').unresolvedBidAssociations;
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0].bidId, 'b-stale');
    assert.equal(JSON.stringify(unresolved).includes('"linkedUserId"'), false);
  });

  test('raw UID entry in invitedSubIds is not copied without proof; proven UID is', async () => {
    const db = new FakeFirestore(r8Seed());
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    // r-uid: u3 has no trusted link and no verified email — the entry
    // contributes nothing, is flagged, and no vendors[] is written.
    assert.equal(db.store.get('projects/p1/bidRequests/r-uid').vendors, undefined);
    const uidFlag = ctx.flagged.find((f) => f.kind === 'vendors' && f.id === 'projects/p1/bidRequests/r-uid');
    assert.ok(uidFlag, 'bare uid entry flagged');
    assert.match(uidFlag.detail, /bare uid/);
    // r-uid-ok: u2 IS proven (trusted contact c2 + the invited email
    // matching u2's verified Auth email) — one merged row, uid kept.
    const okVendors = db.store.get('projects/p1/bidRequests/r-uid-ok').vendors;
    assert.equal(okVendors.length, 1);
    assert.equal(okVendors[0].linkedUserId, 'u2');
    assert.equal(okVendors[0].email, 'sub2@test.local');
  });

  test('existing vendors[] with an untrusted UID is flagged and left untouched', async () => {
    const db = new FakeFirestore(r8Seed());
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    // The array is byte-identical to the seed — no auto-repair.
    assert.deepEqual(
      db.store.get('projects/p1/bidRequests/r-existing').vendors,
      [{ linkedUserId: 'u3', contactId: 'c3', email: 'sub3@test.local' }],
    );
    const auditFlag = ctx.flagged.find((f) => f.kind === 'vendors' && f.id === 'projects/p1/bidRequests/r-existing');
    assert.ok(auditFlag, 'untrusted existing row flagged');
    assert.match(auditFlag.detail, /untrusted/);
    assert.match(auditFlag.detail, /left untouched/);
    // Control: r1's trusted existing row draws no flag.
    assert.equal(ctx.flagged.some((f) => f.id === 'projects/p1/bidRequests/r1'), false);
  });

  test('phase 3 does not infer a bid request from an unverified stale subUserId', async () => {
    const db = new FakeFirestore(r8Seed());
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    // The stale u2 would match r-stale2 on its own; the proven
    // identifiers (c1, u1) match r1. Exactly one match wins — r1,
    // the request the true owner was invited to. On round-7 code the
    // bid matched BOTH and was flagged with no backfill.
    assert.equal(db.store.get('bids/b-noreq').bidRequestId, 'r1');
    assert.equal(ctx.flagged.some((f) => f.kind === 'bid-request' && f.id === 'b-noreq'), false);
    assert.ok(ctx.flagged.find((f) => f.kind === 'bid-owner' && f.id === 'b-noreq'), 'stale subUserId still flagged by phase 2');
  });

  test('merge of an untrusted UID-derived row with a contact-derived row sharing an email cannot inject the UID', async () => {
    const db = new FakeFirestore(r8Seed());
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    // Old code: the 'u3' entry built {linkedUserId u3, email
    // sub3@test.local} and merged it into the c3 row on the shared
    // email, baking the untrusted uid into the contact's row. Now the
    // uid entry is skipped + flagged, and the row is contact/email
    // only.
    const vendors = db.store.get('projects/p1/bidRequests/r-merge').vendors;
    assert.equal(vendors.length, 1);
    assert.equal(vendors[0].contactId, 'c3');
    assert.equal(vendors[0].email, 'sub3@test.local');
    assert.equal(vendors[0].linkedUserId, undefined);
    assert.ok(ctx.flagged.find((f) => f.kind === 'vendors' && f.id === 'projects/p1/bidRequests/r-merge' && /bare uid/.test(f.detail)));
  });

  test('phase 0 inventory lists pending invites with no expiry (the staff reissue queue)', async () => {
    // Old invites created before the 30-day default are the only ones
    // listed; used invites and invites WITH an expiry are not.
    const db = new FakeFirestore({
      'portalInvites/old-pending': { token: 't1', contactId: 'c1', email: 'a@test.local', status: 'pending' },
      'portalInvites/old-used': { token: 't2', contactId: 'c1', email: 'a@test.local', status: 'used' },
      'portalInvites/new-one': { token: 't3', contactId: 'c1', email: 'a@test.local', status: 'pending', expiresAt: '2027-01-01T00:00:00Z' },
    });
    const inv = await phase0Inventory(db);
    assert.deepEqual(inv.invitesNoExpiry, ['portalInvites/old-pending']);
  });

  test('phase 0 inventory lists non-expiring magic-link tokens whose vendor has not responded (SKY-003 round 9, (f))', async () => {
    // bidTokenEndpoint treats a token doc WITHOUT expiresAt as not
    // expired, so legacy token docs are a second non-expiring
    // invitation surface the portal-invite scan misses. Only live
    // ones are listed: the vendor row must not be submitted/declined.
    // Tokens WITH an expiry are not listed; tokens whose request
    // cannot be found ARE listed (staff should revoke what they
    // cannot explain). The token value itself is never in the list.
    const db = new FakeFirestore({
      'projects/p1/bidRequests/r1': {
        vendors: [
          { vendorName: 'Sub One', email: 'one@test.local', bidStatus: 'pending' },
          { vendorName: 'Sub Two', email: 'two@test.local', bidStatus: 'submitted' },
          { vendorName: 'Sub Three', email: 'three@test.local', bidStatus: 'declined' },
        ],
      },
      'bidInviteTokens/tok-pending': { projectId: 'p1', bidRequestId: 'r1', vendorIndex: 0 },
      'bidInviteTokens/tok-submitted': { projectId: 'p1', bidRequestId: 'r1', vendorIndex: 1 },
      'bidInviteTokens/tok-declined': { projectId: 'p1', bidRequestId: 'r1', vendorIndex: 2 },
      'bidInviteTokens/tok-with-expiry': { projectId: 'p1', bidRequestId: 'r1', vendorIndex: 0, expiresAt: '2027-01-01T00:00:00Z' },
      'bidInviteTokens/tok-orphan': { projectId: 'p1', bidRequestId: 'r-missing', vendorIndex: 0 },
    });
    const inv = await phase0Inventory(db);
    assert.deepEqual(inv.bidTokensNoExpiry, [
      { projectId: 'p1', bidRequestId: 'r1', vendorIndex: 0, vendorEmail: 'one@test.local', vendorName: 'Sub One' },
      { projectId: 'p1', bidRequestId: 'r-missing', vendorIndex: 0, vendorEmail: null, vendorName: null },
    ]);
    // The token values themselves never appear in the inventory.
    assert.equal(JSON.stringify(inv.bidTokensNoExpiry).includes('tok-'), false);
  });

  test('phase 0 inventory lists EVERY invalid expiry form for portal invites, not just missing (SKY-003 round 11, small item)', async () => {
    // The shared parser rejects unparseable strings, NaN/Infinity
    // numbers, invalid Dates, throwing/non-numeric toMillis/toDate,
    // and wrong types — and both redemption paths fail closed on all
    // of them. The old inventory listed only missing/null/empty, so
    // the staff reissue queue missed invitations that were already
    // dead. Valid forms (number epoch, Date, toMillis, toDate) are
    // NOT listed; a used invite with a bad expiry is not listed
    // either (it can no longer be redeemed).
    const db = new FakeFirestore({
      'portalInvites/missing': { token: 't1', status: 'pending' },
      'portalInvites/malformed-string': { token: 't2', status: 'pending', expiresAt: 'not-a-date' },
      'portalInvites/nan-number': { token: 't3', status: 'pending', expiresAt: NaN },
      'portalInvites/inf-number': { token: 't4', status: 'pending', expiresAt: Infinity },
      'portalInvites/bool': { token: 't5', status: 'pending', expiresAt: true },
      'portalInvites/plain-object': { token: 't6', status: 'pending', expiresAt: { foo: 1 } },
      'portalInvites/throwing-millis': { token: 't7', status: 'pending', expiresAt: { toMillis: () => { throw new Error('boom'); } } },
      'portalInvites/nan-millis': { token: 't8', status: 'pending', expiresAt: { toMillis: () => NaN } },
      'portalInvites/invalid-date': { token: 't9', status: 'pending', expiresAt: new Date(NaN) },
      'portalInvites/valid-number': { token: 't10', status: 'pending', expiresAt: Date.parse('2027-01-01T00:00:00Z') },
      'portalInvites/valid-date': { token: 't11', status: 'pending', expiresAt: new Date('2027-01-01T00:00:00Z') },
      'portalInvites/valid-millis': { token: 't12', status: 'pending', expiresAt: { toMillis: () => Date.parse('2027-01-01T00:00:00Z') } },
      'portalInvites/valid-todate': { token: 't13', status: 'pending', expiresAt: { toDate: () => new Date('2027-01-01T00:00:00Z') } },
      'portalInvites/used-malformed': { token: 't14', status: 'used', expiresAt: 'not-a-date' },
    });
    const inv = await phase0Inventory(db);
    assert.deepEqual(inv.invitesNoExpiry.sort(), [
      'portalInvites/missing',
      'portalInvites/malformed-string',
      'portalInvites/nan-number',
      'portalInvites/inf-number',
      'portalInvites/bool',
      'portalInvites/plain-object',
      'portalInvites/throwing-millis',
      'portalInvites/nan-millis',
      'portalInvites/invalid-date',
    ].sort());
  });

  test('phase 0 inventory lists magic-link tokens with ANY invalid expiry form (SKY-003 round 11, small item)', async () => {
    // Same widening on the token side: a malformed expiry is a dead
    // link (bidTokenEndpoint returns 410), so the token belongs in
    // the reissue queue even though an expiry field IS present. Valid
    // forms are not listed; a submitted vendor's token is not listed
    // (spent either way).
    const db = new FakeFirestore({
      'projects/p1/bidRequests/r1': {
        vendors: [
          { vendorName: 'Sub One', email: 'one@test.local', bidStatus: 'pending' },
          { vendorName: 'Sub Two', email: 'two@test.local', bidStatus: 'pending' },
          { vendorName: 'Sub Three', email: 'three@test.local', bidStatus: 'pending' },
        ],
      },
      'bidInviteTokens/tok-malformed': { projectId: 'p1', bidRequestId: 'r1', vendorIndex: 0, expiresAt: 'not-a-date' },
      'bidInviteTokens/tok-nan': { projectId: 'p1', bidRequestId: 'r1', vendorIndex: 1, expiresAt: NaN },
      'bidInviteTokens/tok-valid-number': { projectId: 'p1', bidRequestId: 'r1', vendorIndex: 2, expiresAt: Date.parse('2027-01-01T00:00:00Z') },
    });
    const inv = await phase0Inventory(db);
    assert.deepEqual(inv.bidTokensNoExpiry, [
      { projectId: 'p1', bidRequestId: 'r1', vendorIndex: 0, vendorEmail: 'one@test.local', vendorName: 'Sub One' },
      { projectId: 'p1', bidRequestId: 'r1', vendorIndex: 1, vendorEmail: 'two@test.local', vendorName: 'Sub Two' },
    ]);
  });

  test('the subUserId fallback requires phase-2 verification; copied-UID agreement alone is not verification (SKY-003 round 13, Fix 1)', async () => {
    const db = new FakeFirestore(r8Seed());
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    // SKY-003 round 13 (Fix 1): b-fallback's ONLY evidence is
    // subId + submittedByUid agreeing on u1, with a contact (c7)
    // that cannot supply a link at all. Both agreeing fields are
    // corroborating-only now — subId because both recording paths
    // copy it from the same vendor-row UID, submittedByUid because
    // a historical value was never bound to the authenticated
    // writer — so the bid has no independent proof, is flagged for
    // staff reconciliation, and the fallback does NOT copy u1 into
    // the row. (Before round 13 this test asserted the opposite:
    // subId + submitter agreement counted as verification. That
    // was the exact defect Fix 1 removes.)
    const okVendors = db.store.get('projects/p1/bidRequests/r-fallback').vendors;
    assert.equal(okVendors.length, 1);
    assert.equal(okVendors[0].contactId, 'c7');
    assert.equal(okVendors[0].linkedUserId, undefined);
    const fbFlag = ctx.flagged.find((f) => f.kind === 'bid-owner' && f.id === 'b-fallback');
    assert.ok(fbFlag, 'b-fallback flagged by phase 2');
    assert.match(fbFlag.detail, /no independent proof/);
    // b-fallback-stale: the same shape with a STALE subUserId — the
    // fallback is gated, so the row carries no uid at all.
    const staleVendors = db.store.get('projects/p1/bidRequests/r-fallback-stale').vendors;
    assert.equal(staleVendors.length, 1);
    assert.equal(staleVendors[0].contactId, 'c7');
    assert.equal(staleVendors[0].linkedUserId, undefined);
    assert.ok(ctx.flagged.find((f) => f.kind === 'bid-owner' && f.id === 'b-fallback-stale'));
  });
});

describe('migration script: round-8 follow-up — ownerDisputed marker (Claude verification, Fix 1)', () => {
  // The round-8 F5 repair only DETECTED a stale populated subUserId
  // (flagged it for staff) — but the Firestore rules still authorized
  // whoever the stored subUserId named, so the wrong sub could read a
  // competitor's pricing and rewrite the bid while staff reconciled
  // it. Phase 2 now stamps ownerDisputed: true on the bid in apply
  // mode (the rules deny disputed bids to subs), and a later run that
  // verifies the (reconciled) subUserId clears it. Dry run plans the
  // stamp/clear but writes nothing.
  function disputeSeed() {
    return {
      'users/u1': { role: 'sub', email: 'sub1@test.local' },
      'users/u2': { role: 'sub', email: 'sub2@test.local' },
      'users/gc1': { role: 'gc', email: 'gc@test.local' },
      // c1: verified-email proof (u1 verified, email matches) — phase 1
      // stamps linkedVia, so phase 2's contact check also agrees on u1.
      'contacts/c1': { linkedUserId: 'u1', email: 'sub1@test.local' },
      // b-disputed: populated subUserId u2, but subId + submitter +
      // the trusted contact all agree the owner is u1.
      'bids/b-disputed': { subUserId: 'u2', subId: 'u1', subContactId: 'c1', submittedByUid: 'u1', status: 'received', totalAmount: 100, trade: 'Electrical', projectId: 'p1', bidRequestId: 'r1' },
      // b-clean: VERIFIED populated subUserId u1, carrying a marker
      // from a previous run (staff reconciled the owner) — the clear
      // path.
      'bids/b-clean': { subUserId: 'u1', subId: 'u1', subContactId: 'c1', submittedByUid: 'u1', status: 'received', totalAmount: 100, trade: 'Electrical', projectId: 'p1', bidRequestId: 'r1', ownerDisputed: true },
      // b-ok: verified, never disputed — the marker must not appear.
      'bids/b-ok': { subUserId: 'u1', subId: 'u1', subContactId: 'c1', submittedByUid: 'u1', status: 'received', totalAmount: 100, trade: 'Electrical', projectId: 'p1', bidRequestId: 'r1' },
      'projects/p1/bidRequests/r1': { trade: 'Electrical', vendors: [{ linkedUserId: 'u1', contactId: 'c1', email: 'sub1@test.local' }], invitedSubIds: ['u1', 'c1', 'sub1@test.local'] },
    };
  }

  test('apply mode stamps ownerDisputed on a bid whose populated subUserId fails verification', async () => {
    const db = new FakeFirestore(disputeSeed());
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    // The stamp lands on the flagged bid, alongside the bid-owner flag.
    assert.equal(db.store.get('bids/b-disputed').ownerDisputed, true);
    assert.ok(ctx.flagged.find((f) => f.kind === 'bid-owner' && f.id === 'b-disputed'), 'stale bid still flagged');
    assert.ok(
      ctx.changes.some((c) => c.field === 'ownerDisputed' && c.docPath === 'bids/b-disputed' && c.newValue === true),
      'stamp recorded in the audit trail',
    );
    // The subUserId itself is never overwritten — the stamp is the
    // enforcement; staff reconciliation owns the value.
    assert.equal(db.store.get('bids/b-disputed').subUserId, 'u2');
    // SKY-003 round 10 (C2): the explicit-false model — a verified bid
    // that was never disputed now gets ownerDisputed: false stamped
    // explicitly (the My Bids query filters ownerDisputed == false, so
    // a bid with no marker at all would be excluded from its owner's
    // list). This deliberately reverses the round-8 expectation that
    // the marker stays absent.
    assert.equal(db.store.get('bids/b-ok').ownerDisputed, false);
    assert.ok(
      ctx.changes.some((c) => c.field === 'ownerDisputed' && c.docPath === 'bids/b-ok' && c.newValue === false),
      'explicit-false stamp recorded in the audit trail',
    );
    assert.equal(ctx.flagged.some((f) => f.kind === 'bid-owner' && f.id === 'b-ok'), false);
  });

  test('dry run plans the stamp but writes nothing', async () => {
    const db = new FakeFirestore(disputeSeed());
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, false);
    const before = snapshot(db.store);
    await runAllPhases(db, auth, ctx);
    // Store byte-identical: no stamp, no clear.
    assert.equal(snapshot(db.store), before);
    assert.equal(db.store.get('bids/b-disputed').ownerDisputed, undefined);
    assert.equal(db.store.get('bids/b-clean').ownerDisputed, true);
    // But the plan still shows both the stamp and the clear, and the
    // flag is still raised for staff. Round 10 (C2): the plan also
    // shows the explicit-false stamp for the verified bid that never
    // carried a marker (b-ok).
    assert.ok(ctx.planned.some((p) => p.docPath === 'bids/b-disputed' && /ownerDisputed -> true/.test(p.change)));
    assert.ok(ctx.planned.some((p) => p.docPath === 'bids/b-clean' && /ownerDisputed -> false/.test(p.change)));
    assert.ok(ctx.planned.some((p) => p.docPath === 'bids/b-ok' && /ownerDisputed -> false/.test(p.change)));
    assert.ok(ctx.flagged.find((f) => f.kind === 'bid-owner' && f.id === 'b-disputed'));
  });

  test('a later run that verifies the reconciled subUserId clears the marker', async () => {
    const db = new FakeFirestore(disputeSeed());
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    // b-clean's owner checks out (subId + submitter + trusted contact
    // all agree on u1) — the marker lifts, no flag, and the true
    // owner can read/update their bid again (rules side is pinned by
    // the emulator tests).
    assert.equal(db.store.get('bids/b-clean').ownerDisputed, false);
    assert.equal(ctx.flagged.some((f) => f.kind === 'bid-owner' && f.id === 'b-clean'), false);
    assert.ok(
      ctx.changes.some((c) => c.field === 'ownerDisputed' && c.docPath === 'bids/b-clean' && c.newValue === false),
      'clear recorded in the audit trail',
    );
  });

  test('a backfilled bid gets ownerDisputed: false stamped explicitly (SKY-003 round 10, C2)', async () => {
    // A bid with NO subUserId whose owner is proven by exactly-one
    // agreement (subId + trusted contact + submitter all say u1) is
    // undisputed by construction — the backfill stamps the explicit
    // false marker alongside the backfilled uid, so the bid shows up
    // in the owner's My Bids query.
    const db = new FakeFirestore({
      ...disputeSeed(),
      'bids/b-backfill': { subId: 'u1', subContactId: 'c1', submittedByUid: 'u1', status: 'received', totalAmount: 100, trade: 'Electrical', projectId: 'p1', bidRequestId: 'r1' },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    assert.equal(db.store.get('bids/b-backfill').subUserId, 'u1');
    assert.equal(db.store.get('bids/b-backfill').ownerDisputed, false);
    assert.ok(
      ctx.changes.some((c) => c.field === 'ownerDisputed' && c.docPath === 'bids/b-backfill' && c.newValue === false),
      'explicit-false stamp recorded in the audit trail',
    );
  });
});

describe('migration script: phase 4 does not bake unproven links into vendors[] (SKY-003 round-7 follow-up, F5)', () => {
  // The award's invitation check trusts a vendor row's linkedUserId
  // outright, so phase 4 must only copy a contact's linkedUserId when
  // the link is trusted (trusted linkedVia, or the linked user's
  // verified Auth email matching the contact email — the same two
  // bases phase 1 uses). An unproven legacy link contributes
  // contactId/email only. Each bid below deliberately carries NO
  // subUserId, so the contact link is the ONLY possible source of the
  // row's linkedUserId — the test would pass vacuously if the bid's
  // subUserId were the source instead.
  function f5Seed() {
    return {
      'users/u1': { role: 'sub', email: 'sub1@test.local' },
      'users/u3': { role: 'sub', email: 'sub3@test.local' },
      // c3: unproven link (u3 unverified, no invite) — must NOT be copied.
      'contacts/c3': { linkedUserId: 'u3', email: 'sub3@test.local' },
      // c5: trusted linkedVia — copied.
      'contacts/c5': { linkedUserId: 'u1', linkedVia: 'verified_email', email: 'sub1@test.local' },
      // c6: no linkedVia, but u1's Auth email is verified and matches
      // the contact email — copied via the verified-email arm.
      'contacts/c6': { linkedUserId: 'u1', email: 'sub1@test.local' },
      'bids/b7': { subContactId: 'c3', submittedByUid: 'u3', status: 'received', totalAmount: 7000, trade: 'Roofing', projectId: 'p1', bidRequestId: 'r7' },
      'bids/b8': { subContactId: 'c5', submittedByUid: 'u1', status: 'received', totalAmount: 8000, trade: 'Electrical', projectId: 'p1', bidRequestId: 'r8' },
      'bids/b9': { subContactId: 'c6', submittedByUid: 'u1', status: 'received', totalAmount: 9000, trade: 'Electrical', projectId: 'p1', bidRequestId: 'r9' },
      'projects/p1/bidRequests/r7': { trade: 'Roofing', invitedSubIds: ['c3'] },
      'projects/p1/bidRequests/r8': { trade: 'Electrical', invitedSubIds: ['c5'] },
      'projects/p1/bidRequests/r9': { trade: 'Electrical', invitedSubIds: ['c6'] },
    };
  }

  test('unproven link is not copied; trusted link and verified-email link are', async () => {
    const db = new FakeFirestore(f5Seed());
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    // r7 (unproven c3): exactly one merged entry, keyed by
    // contactId/email — NO linkedUserId. Both the bid path (a) and
    // the invitedSubIds path (b) consult the same unproven contact.
    const r7vendors = db.store.get('projects/p1/bidRequests/r7').vendors;
    assert.equal(r7vendors.length, 1);
    assert.equal(r7vendors[0].contactId, 'c3');
    assert.equal(r7vendors[0].email, 'sub3@test.local');
    assert.equal(r7vendors[0].linkedUserId, undefined);
    assert.equal(r7vendors[0].bidStatus, 'pending');
    // r8 (trusted linkedVia): the uid IS copied.
    const r8vendors = db.store.get('projects/p1/bidRequests/r8').vendors;
    assert.equal(r8vendors.length, 1);
    assert.equal(r8vendors[0].contactId, 'c5');
    assert.equal(r8vendors[0].linkedUserId, 'u1');
    // r9 (verified-email arm): the uid IS copied even though the
    // contact carries no linkedVia yet — phase 4 reads pre-phase-1
    // docs, so the stamp is not there to consult.
    const r9vendors = db.store.get('projects/p1/bidRequests/r9').vendors;
    assert.equal(r9vendors.length, 1);
    assert.equal(r9vendors[0].contactId, 'c6');
    assert.equal(r9vendors[0].linkedUserId, 'u1');
  });
});

describe('migration script: round 14 — Fix 1 invitation provenance (ChatGPT thirteenth review P1)', () => {
  // The thirteenth review's two residual paths: (A) verified bid
  // ownership is not proof of invitation to that particular request;
  // (B) a contact-only bid-derived row (no linked UID) still
  // authorized API submissions via vendorRowIdentifiesSub's
  // verified-email / trusted-contact arms, and dispatch generated
  // outbound invitations from it. Phase 4 now builds vendors[] from
  // invitedSubIds invitation evidence ONLY; historical bids are
  // matched against it and unresolved associations are quarantined
  // in unresolvedBidAssociations (staff reconciliation record).
  test('a VERIFIED-owner bid with no invitation evidence stays unresolved — ownership is not invitation proof', async () => {
    const db = new FakeFirestore({
      'users/u1': { role: 'sub', email: 'sub1@test.local' },
      // c1: verified-email proof — phase 2 verifies b-verified's owner.
      'contacts/c1': { linkedUserId: 'u1', email: 'sub1@test.local' },
      'bids/b-verified': {
        subUserId: 'u1', subId: 'u1', subContactId: 'c1', submittedByUid: 'u1',
        status: 'received', totalAmount: 100, trade: 'Electrical',
        projectId: 'p1', bidRequestId: 'r-noinvite',
      },
      // The request carries NO invitation evidence for u1/c1.
      'projects/p1/bidRequests/r-noinvite': { trade: 'Electrical', invitedSubIds: [] },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    // Ownership verified (ownerDisputed false) — and STILL no row:
    // no Firestore invitation access (no trusted set), no API
    // submission row, no dispatch candidate.
    assert.equal(db.store.get('bids/b-verified').ownerDisputed, false);
    assert.equal(ctx.verifiedSubUserIds.has('bids/b-verified'), true);
    assert.deepEqual(db.store.get('projects/p1/bidRequests/r-noinvite').vendors, []);
    assert.equal(db.store.get('projects/p1/bidRequests/r-noinvite').trustedInvitedSubIds, undefined);
    const unresolved = db.store.get('projects/p1/bidRequests/r-noinvite').unresolvedBidAssociations;
    assert.equal(unresolved.length, 1);
    assert.equal(unresolved[0].ownerVerified, true);
    const flag = ctx.flagged.find((f) => f.kind === 'vendors' && f.id === 'projects/p1/bidRequests/r-noinvite');
    assert.ok(flag, 'unresolved association flagged for staff');
    assert.match(flag.detail, /ownership is not invitation proof/);
  });

  test('a forged bid cannot merge an attacker contact into a victim invited-email row', async () => {
    const db = new FakeFirestore({
      'users/u2': { role: 'sub', email: 'sub2@test.local' },
      // c-attacker: TRUSTED contact for u2 (invite-proven) — if the
      // migration merged it into the victim's email row, the contact
      // arm of vendorRowIdentifiesSub would authorize u2 to submit
      // against the victim's invitation.
      'contacts/c-attacker': { linkedUserId: 'u2', linkedVia: 'invite', email: 'attacker@test.local' },
      // Forged historical bid: names the victim's invited email AND
      // the attacker's contact.
      'bids/b-forge-merge': {
        subUserId: 'u2', subId: 'u2', subContactId: 'c-attacker', subEmail: 'victim@test.local',
        submittedByUid: 'u2', status: 'received', totalAmount: 100, trade: 'Electrical',
        projectId: 'p1', bidRequestId: 'r-victim',
      },
      'projects/p1/bidRequests/r-victim': { trade: 'Electrical', invitedSubIds: ['victim@test.local'] },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    const vendors = db.store.get('projects/p1/bidRequests/r-victim').vendors;
    assert.equal(vendors.length, 1);
    assert.equal(vendors[0].email, 'victim@test.local');
    // Nothing from the bid merged in: no attacker contact, no uid.
    assert.equal(vendors[0].contactId, undefined);
    assert.equal(vendors[0].linkedUserId, undefined);
    assert.equal(db.store.get('projects/p1/bidRequests/r-victim').trustedInvitedSubIds, undefined);
  });

  test('a bid matching independent invited-contact evidence resolves against that row — no duplicate, no uid laundering', async () => {
    const db = new FakeFirestore({
      'users/u3': { role: 'sub', email: 'sub3@test.local' },
      // c3: invited contact with an UNPROVEN link (u3 unverified) —
      // the evidence row is contact/email only by design.
      'contacts/c3': { linkedUserId: 'u3', email: 'sub3@test.local' },
      'bids/b-match': {
        subUserId: 'u3', subId: 'u3', subContactId: 'c3', submittedByUid: 'u3',
        status: 'received', totalAmount: 100, trade: 'Roofing',
        projectId: 'p1', bidRequestId: 'r-match',
      },
      'projects/p1/bidRequests/r-match': { trade: 'Roofing', invitedSubIds: ['c3'] },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx);
    const vendors = db.store.get('projects/p1/bidRequests/r-match').vendors;
    assert.equal(vendors.length, 1);
    assert.equal(vendors[0].contactId, 'c3');
    // The bid's claimed uid did NOT enter the row — the contact link
    // is unproven, so no trusted set either.
    assert.equal(vendors[0].linkedUserId, undefined);
    assert.equal(db.store.get('projects/p1/bidRequests/r-match').trustedInvitedSubIds, undefined);
    // Resolved: no unresolved record, no vendors flag for r-match.
    assert.deepEqual(db.store.get('projects/p1/bidRequests/r-match').unresolvedBidAssociations, []);
    assert.equal(ctx.flagged.some((f) => f.kind === 'vendors' && f.id === 'projects/p1/bidRequests/r-match'), false);
  });

  test('second apply over quarantined associations is a no-op (convergence)', async () => {
    const db = new FakeFirestore({
      'users/u1': { role: 'sub', email: 'sub1@test.local' },
      'contacts/c1': { linkedUserId: 'u1', email: 'sub1@test.local' },
      'bids/b-verified': {
        subUserId: 'u1', subId: 'u1', subContactId: 'c1', submittedByUid: 'u1',
        status: 'received', totalAmount: 100, trade: 'Electrical',
        projectId: 'p1', bidRequestId: 'r-noinvite',
      },
      'projects/p1/bidRequests/r-noinvite': { trade: 'Electrical', invitedSubIds: [] },
    });
    const auth = makeAuth(AUTH_MAP);
    const ctx1 = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx1);
    const afterFirst = snapshot(db.store);
    const ctx2 = makeCtx(db, auth, true);
    await runAllPhases(db, auth, ctx2);
    assert.equal(ctx2.changes.length, 0);
    assert.equal(ctx2.planned.length, 0);
    assert.equal(snapshot(db.store), afterFirst);
  });
});

describe('migration script: round 13 — Fix 4 write-suspension guard (--apply)', () => {
  test('assertWritesSuspended resolves when the flag is on', async () => {
    const db = new FakeFirestore({ 'system/maintenance': { bidsWriteSuspended: true } });
    await assertWritesSuspended(db);
  });

  test('assertWritesSuspended refuses when the doc is missing (fail closed)', async () => {
    const db = new FakeFirestore({});
    await assert.rejects(() => assertWritesSuspended(db), /NOT suspended/);
  });

  test('assertWritesSuspended refuses when the flag is false', async () => {
    const db = new FakeFirestore({ 'system/maintenance': { bidsWriteSuspended: false } });
    await assert.rejects(() => assertWritesSuspended(db), /NOT suspended/);
  });

  test('assertWritesSuspended refuses when the flag is a non-boolean (fail closed)', async () => {
    const db = new FakeFirestore({ 'system/maintenance': { bidsWriteSuspended: 'yes' } });
    await assert.rejects(() => assertWritesSuspended(db), /NOT suspended/);
  });

  test('assertWritesSuspended refuses when the flag cannot be read (fail closed)', async () => {
    const throwingDb = {
      collection: () => ({
        doc: () => ({
          get: async () => {
            throw new Error('Firestore unavailable');
          },
        }),
      }),
    };
    await assert.rejects(() => assertWritesSuspended(throwingDb), /could not read/);
  });
});

describe('migration script: round 14 — M-G7 driver-level suspension refusal + completion marker', () => {
  // M-G7 (round-13 mutation check): removing the assertWritesSuspended
  // call from the driver failed ZERO tests — the guard existed but
  // nothing proved the DRIVER calls it before any phase/write. These
  // tests call runMigration itself (the exact body main() runs)
  // against the fake store.
  test('unsuspended --apply aborts before any phase or write (M-G7)', async () => {
    const db = new FakeFirestore(seedStore());
    const auth = makeAuth(AUTH_MAP);
    const before = snapshot(db.store);
    await assert.rejects(
      () => runMigration(
        { project: 'skyelineos-staging', apply: true, confirmBackup: true, allowProduction: false, help: false },
        { db, auth },
      ),
      /NOT suspended/,
    );
    // Byte-identical store: no phase ran, nothing was written — no
    // stamps, no backfills, no audit records, no completion marker.
    assert.equal(snapshot(db.store), before);
    assert.equal(db.store.get('system/bidMigration'), undefined);
    assert.equal([...db.store.keys()].some((k) => k.startsWith('migrationRuns/')), false);
  });

  test('suspended --apply completes and stamps the migration-completion marker (round 14, Fix 4)', async () => {
    const seed = seedStore();
    seed['system/maintenance'] = { bidsWriteSuspended: true };
    const db = new FakeFirestore(seed);
    const auth = makeAuth(AUTH_MAP);
    const code = await runMigration(
      { project: 'skyelineos-staging', apply: true, confirmBackup: true, allowProduction: false, help: false },
      { db, auth },
    );
    // Flagged items remain in the seed, so exit code 1. P0 round 2 / P1:
    // the marker is still written as a run record, but it must NOT claim
    // completion — status 'flagged', complete: false, flagged > 0 — so
    // the deploy gate refuses it.
    assert.equal(code, 1);
    const marker = db.store.get('system/bidMigration');
    assert.ok(marker, 'run marker written');
    assert.equal(marker.schemaVersion, MIGRATION_SCHEMA_VERSION);
    assert.equal(marker.project, 'skyelineos-staging');
    assert.match(marker.runId, /^run-/);
    assert.ok(marker.flagged > 0, 'flagged count recorded');
    assert.equal(marker.complete, false);
    assert.equal(marker.status, 'flagged');
  });

  test('marker body: complete only when flagged == 0 (P0 round 2 / P1)', () => {
    const clean = buildMigrationMarker({ runId: 'run-x', project: 'p', flaggedCount: 0 });
    assert.equal(clean.complete, true);
    assert.equal(clean.status, 'complete');
    assert.equal(clean.flagged, 0);
    const dirty = buildMigrationMarker({ runId: 'run-x', project: 'p', flaggedCount: 3 });
    assert.equal(dirty.complete, false);
    assert.equal(dirty.status, 'flagged');
    assert.equal(dirty.flagged, 3);
    assert.throws(() => buildMigrationMarker({ runId: 'run-x', project: 'p', flaggedCount: -1 }));
    assert.throws(() => buildMigrationMarker({ runId: 'run-x', project: 'p', flaggedCount: undefined }));
  });

  test('dry run writes no completion marker', async () => {
    const db = new FakeFirestore(seedStore());
    const auth = makeAuth(AUTH_MAP);
    const before = snapshot(db.store);
    await runMigration(
      { project: 'skyelineos-staging', apply: false, confirmBackup: false, allowProduction: false, help: false },
      { db, auth },
    );
    assert.equal(snapshot(db.store), before);
    assert.equal(db.store.get('system/bidMigration'), undefined);
  });
});
