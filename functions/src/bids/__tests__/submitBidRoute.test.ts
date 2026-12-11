/**
 * Bid-submission security regression tests (SKY-003 fixes round).
 *
 * Tests POST /api/bids/submit (functions/src/bids/submitBidRoute.ts) with a
 * fake Express app and an in-memory fake Firestore — no emulator, no
 * network, no live Firebase. firebase-admin and fireTrigger are mocked;
 * the pricing recompute (bidPricing.ts) is REAL, but these tests use flat
 * pdfQuote-style bids so no recompute runs.
 *
 * What is pinned here (each test fails if the guard regresses):
 *  1. visibleToClient: true in the payload never reaches the stored bid.
 *  2. status 'awarded' in the payload never survives (stored: 'received').
 *  3. complianceVerifiedAt / awardedAt / awardedByUserId are stripped.
 *  4. Impersonation fails: submittedByUid comes from the verified ID token,
 *     never from the payload.
 *  5. Unknown bid request -> 404, nothing written. Missing auth -> 401.
 *  6. The legitimate flows still work: a sub's own submission writes the
 *     bid and flips the vendor row; staff submitting on a sub's behalf
 *     (the route's documented paper-trail path) also works.
 *  7. (SKY-003 round 2, tightened round 5) Cross-vendor submission is
 *     rejected: a sub submitting against ANOTHER sub's vendor row — via a
 *     spoofed subContactId or a caller-supplied vendorIndex — gets 403 and
 *     nothing is written (neither the bid nor the vendor row changes). A
 *     sub whose only link to their row is a linked contact doc
 *     (verified-email / invite / staff-approved link) can still submit.
 *     (Round 5, Finding 4: the payload's subContactId is no longer a
 *     resolution hint at all — the real portal payload sets it to the
 *     caller's uid — so a spoofed contact id resolves no row.)
 *  8. (SKY-003 round 3) Identity precedence, fail-closed on conflict: a
 *     row whose linkedUserId names sub B but whose email is sub A's is
 *     rejected for A (the old OR match authorized it); a non-staff caller
 *     with NO resolved vendor row is rejected (the old check skipped
 *     idx == -1); a row whose linkedUserId names the caller is authorized
 *     even if its email belongs to someone else (uid wins).
 *  9. (SKY-003 round 4, P0-2) The role gate: a client or designer
 *     whose email matches an invited vendor row still gets 403 — the
 *     row match is an invitation check, not a role check. A caller
 *     with no user doc (no role) also gets 403. And ownership is
 *     canonicalized from the resolved row: a sub submitting with
 *     another sub's contact id / uid in the payload stores THEIR OWN
 *     identifiers; a staff paper bid stores the ROW's vendor, never
 *     the GC submitter.
 * 10. (SKY-003 round 5, Finding 3) A claimed contact is NOT vendor
 *     identity: sub A claiming sub B's contact (linkedUserId stamp with
 *     no trusted provenance and a mismatching email) cannot submit
 *     against B's invitation — 403, nothing written. Only a trusted
 *     link (linkedVia verified_email / invite / staff / staff_approved,
 *     or the contact's email matching the caller's VERIFIED email)
 *     authorizes the contact path.
 * 11. (SKY-003 round 6, P2a) An UNVERIFIED email match is not vendor
 *     identity either: a sub whose (unproven) email exactly matches an
 *     invited vendor row with no linkedUserId gets 403 — the row
 *     selection and the authorization check both use the VERIFIED email
 *     only. A verified caller with the same row still succeeds (the
 *     legitimate email-match path).
 * 12. (SKY-003 round-7 follow-up, F2) A flat (pdfQuote) bid's
 *     totalAmount is validated at submit: negative, zero, NaN, string,
 *     or missing totals get 400 and nothing is written; a positive
 *     total still submits. Line-item bids are unaffected (their total
 *     is recomputed from the line items).
 * 13. (SKY-003 round 9, Issue 1) A projectManager may submit only on
 *     a project they are assigned to: PM submit on an assigned project
 *     succeeds; PM submit on an unassigned project gets 403 and nothing
 *     is written; GC submit on any project still works (company-wide
 *     access preserved). The project is read from the bid request
 *     itself — a stored projectId disagreeing with the request's path
 *     fails closed with 400.
 * 14. (SKY-003 round 10, C1) Server-controlled ownership
 *     canonicalization: a staff paper bid whose vendor resolves to no
 *     vendor row is stored ownerDisputed: true (labels kept, never
 *     exposed to an arbitrary sub); a resolved staff or sub submission
 *     stamps ownerDisputed: false explicitly.
 *
 * The direct-Firestore write path is covered separately by the emulator
 * rules test (client/src/components/bidding/__tests__/bidsRules.test.tsx),
 * which exercises the real firestore.rules. The award route
 * (executeAward) has no regression test yet — SKY-006 follow-up.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerSubmitBidRoute } from '../submitBidRoute';
import { registerRecordManualBidRoute } from '../recordManualBidRoute';

// --- firebase-admin mock ---
// The factory defines everything inline (jest.mock factories are hoisted,
// so no out-of-scope references). The verifyIdToken mock is stashed on
// globalThis so individual tests can change the authenticated identity.
jest.mock('firebase-admin', () => {
  const verifyIdToken = jest.fn(async (_token: string) => ({
    auth_time: 1796582401,
    uid: 'sub-uid-1',
    email: 'sub@test.local',
    // SKY-003 round 5 (Finding 2): the route only trusts a VERIFIED
    // email for the contact-email fallback. The default test identity
    // is a normal verified user; tests that need an unverified caller
    // override this.
    email_verified: true,
  }));
  (globalThis as any).__mockAdmin = { verifyIdToken };
  return {
    auth: () => ({ verifyIdToken }),
    firestore: {
      FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
      Timestamp: { now: () => 'NOW', fromMillis: (ms: number) => ms },
    },
  };
});

jest.mock('../../notifications/fireTrigger', () => ({
  fireTrigger: jest.fn(async () => undefined),
}));

type Handler = (req: any, res: any) => Promise<any>;

function makeApp() {
  const routes = new Map<string, Handler>();
  return {
    routes,
    post: (path: string, handler: Handler) => {
      routes.set(path, handler);
    },
  };
}

interface FakeDoc {
  exists: boolean;
  data: () => any;
}

/** In-memory fake Firestore: path-keyed store + batch capture. */
function makeDb(seedBidRequest: any | null, seedDocs: Record<string, any> = {}) {
  const store = new Map<string, any>();
  if (seedBidRequest) store.set('projects/proj-1/bidRequests/br-1', seedBidRequest);
  for (const [path, data] of Object.entries(seedDocs)) store.set(path, data);
  const written = new Map<string, any>();
  const updated = new Map<string, any>();
  const docRef = (path: string) => ({
    id: path.split('/').pop() as string,
    path,
    get: async (): Promise<FakeDoc> => {
      const data = store.get(path);
      return { exists: data !== undefined, data: () => data };
    },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const collectionRef = (path: string) => ({
    doc: (id?: string) => docRef(id ? `${path}/${id}` : `${path}/new-bid-id`),
    // Only '==' is needed (contacts.linkedUserId == uid in the route).
    where: (field: string, _op: string, value: unknown) => ({
      get: async () => {
        const docs: { id: string; data: () => any }[] = [];
        for (const [key, data] of store.entries()) {
          if (key.startsWith(`${path}/`) && (data as any)?.[field] === value) {
            docs.push({ id: key.slice(path.length + 1), data: () => data });
          }
        }
        return { docs };
      },
    }),
  });
  // SKY-003 round 11 (Fix 4): runTransaction with a promise-chain
  // mutex, mirroring the postSignupLink/award fakes — concurrent
  // submissions serialize, so the second transaction re-reads the
  // request AFTER the first has committed its vendor flip. The fake
  // has no snapshot isolation (tx.get reads the live store), but
  // serializing the whole transaction body through the mutex gives
  // the same observable result: both flips land. Real Firestore
  // provides true serializability on top of this.
  // NOTE: tx.set/tx.update BOTH record into the capture maps (so the
  // existing assertions on `written`/`updated` keep working) AND
  // apply to the store (so a concurrent transaction's re-read sees
  // the first commit). The old batch was capture-only; the store
  // application is what makes the concurrency test meaningful.
  let mutex: Promise<void> = Promise.resolve();
  const runTransaction = async (fn: (tx: any) => Promise<any>) => {
    const run = async () => {
      const tx = {
        get: async (ref: any) => ref.get(),
        set: async (ref: any, data: any, _opts?: any) => {
          written.set(ref.path, data);
          store.set(ref.path, { ...(store.get(ref.path) || {}), ...data });
        },
        update: async (ref: any, data: any) => {
          updated.set(ref.path, { ...(updated.get(ref.path) ?? {}), ...data });
          store.set(ref.path, { ...(store.get(ref.path) || {}), ...data });
        },
      };
      return fn(tx);
    };
    const p = mutex.then(run, run);
    mutex = p.then(() => undefined, () => undefined);
    return p;
  };
  return {
    store,
    written,
    updated,
    collection: (name: string) => collectionRef(name),
    runTransaction,
    batch: () => ({
      set: (ref: any, data: any) => {
        written.set(ref.path, data);
      },
      update: (ref: any, data: any) => {
        updated.set(ref.path, { ...(updated.get(ref.path) ?? {}), ...data });
      },
      commit: async () => {},
    }),
  };
}

function makeReqRes(body: any, authHeader?: string) {
  const req: any = { headers: {}, body };
  if (authHeader !== undefined) req.headers.authorization = authHeader;
  let statusCode = 200;
  let payload: any;
  const res: any = {
    status: (code: number) => {
      statusCode = code;
      return res;
    },
    json: (data: any) => {
      payload = data;
      return res;
    },
    _get: () => ({ statusCode, payload }),
  };
  return { req, res };
}

function getVerifyMock() {
  return (globalThis as any).__mockAdmin.verifyIdToken as any;
}

const seedBidRequest = {
  vendors: [
    {
      linkedUserId: 'sub-uid-1',
      email: 'sub@test.local',
      contactId: 'contact-1',
      bidStatus: 'pending',
    },
    {
      linkedUserId: 'sub-uid-2',
      email: 'other@test.local',
      contactId: 'contact-2',
      bidStatus: 'pending',
    },
  ],
  invitedByUserId: 'gc-uid-1',
  trade: 'Electrical',
  projectName: 'Test Project',
};

const seedBidRequestContactOnly = {
  vendors: [
    {
      // No linkedUserId, email differs from the caller's — the ONLY way
      // this row matches its sub is via the linked contact doc.
      contactId: 'contact-9',
      email: 'different@test.local',
      bidStatus: 'pending',
    },
  ],
  invitedByUserId: 'gc-uid-1',
  trade: 'Electrical',
  projectName: 'Test Project',
};

// Round 3 (A): the row's linkedUserId names sub B while its email is sub
// A's address. The old OR match authorized A through the email; identity
// precedence says the linked uid is authoritative, so this is a conflict
// and must be fail-closed.
const seedBidRequestConflict = {
  vendors: [
    {
      linkedUserId: 'sub-uid-1',
      email: 'sub@test.local',
      contactId: 'contact-1',
      bidStatus: 'pending',
    },
    {
      linkedUserId: 'sub-uid-2',
      email: 'sub@test.local',
      contactId: 'contact-2',
      bidStatus: 'pending',
    },
  ],
  invitedByUserId: 'gc-uid-1',
  trade: 'Electrical',
  projectName: 'Test Project',
};

// Round 3 (uid precedence, positive case): the row's linkedUserId names
// the caller but its email belongs to someone else. The uid is the
// verified identity and wins — the submission is legitimate.
const seedBidRequestUidWins = {
  vendors: [
    {
      linkedUserId: 'sub-uid-1',
      email: 'other@test.local',
      contactId: 'contact-1',
      bidStatus: 'pending',
    },
  ],
  invitedByUserId: 'gc-uid-1',
  trade: 'Electrical',
  projectName: 'Test Project',
};

// Default seed docs: user profiles the route's staff check reads, plus the
// contact doc the contact-path test needs.
const defaultSeedDocs: Record<string, any> = {
  'users/sub-uid-1': { role: 'sub', email: 'sub@test.local' },
  'users/sub-uid-2': { role: 'sub', email: 'other@test.local' },
  'users/sub-uid-9': { role: 'sub', email: 'nine@test.local' },
  // SKY-003 round-4 follow-up (P0-2): sub-uid-3 is seeded as a sub on
  // purpose. The three row-authorization tests use this caller — without
  // a user doc the round-4 role gate 403s them before the row check is
  // ever reached, so they no longer pinned the row check (removing the
  // row block failed only the conflicting-identity test). With the seed
  // the gate passes and their 403s must come from the row check.
  'users/sub-uid-3': { role: 'sub', email: 'attacker@test.local' },
  'users/gc-uid-1': { role: 'gc', email: 'gc@skyelinehomes.com' },
  'users/client-uid-1': { role: 'client', email: 'client@test.local' },
  'users/designer-uid-1': { role: 'designer', email: 'designer@test.local' },
  'contacts/contact-9': { linkedUserId: 'sub-uid-9', email: 'nine@test.local' },
  // SKY-003 round-6 follow-up (Claude P2a gap): the backing contact
  // doc for the default rows. A vendor row's linkedUserId is copied
  // from its contact doc at invite time (SendBidPackageModal), and
  // the submit route's uid arm only trusts the link when the contact
  // is one of the caller's TRUSTED associations — so the seeds must
  // carry the backing link with trusted provenance, or the uid arm
  // cannot resolve the row at all. contact-1 is sub-uid-1's contact,
  // proven by verified email.
  'contacts/contact-1': { linkedUserId: 'sub-uid-1', linkedVia: 'verified_email', email: 'sub@test.local' },
  // SKY-003 round 11 (Fix 1): the backing contact doc for the
  // default row 1 (sub-uid-2 / contact-2). The round-10 positive
  // control asserts a staff submission against row 1 stamps
  // ownerDisputed: false — which now requires the row's contact to
  // prove the uid with trusted provenance. Without this seed the
  // row's contact does not exist and the stamp would be true.
  'contacts/contact-2': { linkedUserId: 'sub-uid-2', linkedVia: 'verified_email', email: 'other@test.local' },
  // SKY-003 round 5 (Finding 3): the CLAIMED contact. Sub A (sub-uid-3)
  // stamped linkedUserId on sub B's contact — no linkedVia (no trusted
  // provenance) and the contact's email (other@test.local) is not A's
  // verified email (attacker@test.local). The old code trusted this
  // stamp as vendor identity; the new code must ignore it.
  'contacts/contact-claimed': { linkedUserId: 'sub-uid-3', email: 'other@test.local' },
};

// Round 5 (Finding 3): the vendor row belongs to sub B (contact-claimed,
// email other@test.local) — but the contact doc carries a linkedUserId
// stamp for sub A (sub-uid-3, the attacker) with NO trusted provenance
// (no linkedVia) and an email that does not match A's verified email.
// That is the manual-claim stamp the old code trusted as vendor
// identity. The row must NOT authorize A.
const seedBidRequestClaimedContact = {
  vendors: [
    {
      contactId: 'contact-claimed',
      email: 'other@test.local',
      bidStatus: 'pending',
    },
  ],
  invitedByUserId: 'gc-uid-1',
  trade: 'Electrical',
  projectName: 'Test Project',
};

// Round 4 (P0-2): vendor rows with NO linkedUserId whose emails belong
// to a client and a designer. Under the old code the email match alone
// authorized them — the role gate must now reject both with 403.
const seedBidRequestNonSubEmail = {
  vendors: [
    { email: 'client@test.local', contactId: 'contact-1', bidStatus: 'pending' },
    { email: 'designer@test.local', contactId: 'contact-2', bidStatus: 'pending' },
  ],
  invitedByUserId: 'gc-uid-1',
  trade: 'Electrical',
  projectName: 'Test Project',
};

const baseBid = {
  trade: 'Electrical',
  // SKY-003 round 5 (Finding 4): the REAL portal payload
  // (SubBidSubmissionForm) sets subContactId/subId/subUserId to the
  // caller's Firebase UID — subContactId is NOT a contact id. The old
  // baseBid carried a real contact id ('contact-1'), which the old
  // pickVendorIndex treated as a resolution hint; the new resolver
  // ignores the payload's subContactId entirely and resolves through
  // the caller's verified contact association instead.
  subContactId: 'sub-uid-1',
  subId: 'sub-uid-1',
  subUserId: 'sub-uid-1',
  subName: 'Test Sub',
  subEmail: 'sub@test.local',
  bidMode: 'pdfQuote',
  totalAmount: 12500,
  notes: 'Test bid',
  status: 'received',
  submittedViaPortal: true,
  visibleToClient: false,
};

function setup(seed: any | null = seedBidRequest, seedDocs: Record<string, any> = defaultSeedDocs) {
  const app = makeApp();
  const db = makeDb(seed, seedDocs);
  registerSubmitBidRoute(app as any, db as any);
  const handler = app.routes.get('/api/bids/submit') as Handler;
  return { app, db, handler };
}

function submitBody(bid: any, extra: Record<string, unknown> = {}) {
  return { bidRequestId: 'br-1', projectId: 'proj-1', bid, ...extra };
}

describe('POST /api/bids/submit — security sanitizing', () => {
  beforeEach(() => {
    getVerifyMock().mockReset();
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-1',
      email: 'sub@test.local',
      email_verified: true,
    }));
  });

  test('strips visibleToClient: true from the stored bid', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(submitBody({ ...baseBid, visibleToClient: true }), 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored).toBeDefined();
    expect('visibleToClient' in stored).toBe(false);
  });

  test('strips a smuggled status of awarded (stored: received)', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(submitBody({ ...baseBid, status: 'awarded' }), 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(db.written.get('bids/new-bid-id').status).toBe('received');
  });

  test('strips complianceVerifiedAt', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      submitBody({ ...baseBid, complianceVerifiedAt: '2026-12-08T00:00:00Z' }),
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect('complianceVerifiedAt' in db.written.get('bids/new-bid-id')).toBe(false);
  });

  test('strips awardedAt and awardedByUserId', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      submitBody({ ...baseBid, awardedAt: '2026-12-08T00:00:00Z', awardedByUserId: 'gc-uid-1' }),
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    const stored = db.written.get('bids/new-bid-id');
    expect('awardedAt' in stored).toBe(false);
    expect('awardedByUserId' in stored).toBe(false);
  });

  test('impersonation: submittedByUid comes from the verified token, not the payload', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      submitBody({
        ...baseBid,
        submittedByUid: 'attacker-uid',
        subContactId: 'contact-2',
      }),
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.submittedByUid).toBe('sub-uid-1');
    expect(stored.submittedByUid).not.toBe('attacker-uid');
  });

  test('cross-vendor via spoofed subContactId: the payload contact id no longer resolves a row (403, nothing written)', async () => {
    // SKY-003 round 5 (Finding 4): the caller is sub-uid-3, whose uid/email
    // match NO vendor row; only the payload's subContactId ('contact-2',
    // sub B's) names a row. The old pickVendorIndex treated the payload
    // contact id as a resolution hint, so the row resolved and the 403
    // came from the authorization check. The new resolver ignores the
    // payload's subContactId entirely (the real portal payload sets it to
    // the caller's uid, not a contact id) — no row resolves, and the 403
    // comes from the no-row check. Either way nothing is written and B's
    // row stays pending.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-3',
      email: 'attacker@test.local',
      email_verified: true,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(submitBody({ ...baseBid, subContactId: 'contact-2' }), 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
    const br = db.store.get('projects/proj-1/bidRequests/br-1');
    expect(br.vendors[1].bidStatus).toBe('pending');
  });

  test('cross-vendor via vendorIndex: sub A cannot flip sub B row (403, nothing written)', async () => {
    // Same attack through the caller-supplied vendorIndex hint.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-3',
      email: 'attacker@test.local',
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(submitBody({ ...baseBid }, { vendorIndex: 1 }), 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
    const br = db.store.get('projects/proj-1/bidRequests/br-1');
    expect(br.vendors[1].bidStatus).toBe('pending');
  });

  test('conflicting identity: linked uid names B but email is A (403, nothing written)', async () => {
    // SKY-003 round 3 (A): identity precedence. The row's linkedUserId is
    // authoritative when present — an email match cannot override it. The
    // caller is sub-uid-1 (email sub@test.local); the row is linked to
    // sub-uid-2 with sub-uid-1's email on it. The old OR match authorized
    // this; the conflict must fail closed.
    const { db, handler } = setup(seedBidRequestConflict);
    const { req, res } = makeReqRes(submitBody({ ...baseBid }, { vendorIndex: 1 }), 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
    const br = db.store.get('projects/proj-1/bidRequests/br-1');
    expect(br.vendors[1].bidStatus).toBe('pending');
  });

  test('conflicting row is skipped in resolution when it is the only row with the caller email (SKY-003 round 10, D1)', async () => {
    // Same conflict as the vendorIndex test, but WITHOUT a hint: the
    // shared resolver must not resolve the conflicting row through its
    // email at all — no row resolves, and the 403 comes from the
    // no-row check (not from the authorization check). The caller's
    // email appears ONLY on the conflicting row, so there is no other
    // row to fall back to.
    const { db, handler } = setup({
      vendors: [
        {
          linkedUserId: 'sub-uid-2',
          email: 'sub@test.local',
          contactId: 'contact-2',
          bidStatus: 'pending',
        },
      ],
      invitedByUserId: 'gc-uid-1',
      trade: 'Electrical',
      projectName: 'Test Project',
    });
    const { req, res } = makeReqRes(submitBody({ ...baseBid }), 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
    const br = db.store.get('projects/proj-1/bidRequests/br-1');
    expect(br.vendors[0].bidStatus).toBe('pending');
  });

  test('no resolved vendor row: non-staff caller is rejected (403, nothing written)', async () => {
    // SKY-003 round 3 (B): the old check was skipped when idx == -1, so a
    // non-staff caller could submit a bid with no vendor row resolved
    // (bid written, no row flipped). Now a non-staff submission with no
    // resolved row is rejected outright.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-3',
      email: 'attacker@test.local',
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      submitBody({ ...baseBid, subContactId: 'contact-unknown' }),
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
  });

  test('uid wins over a different email on the row (200)', async () => {
    // Positive control for identity precedence: the row's linkedUserId is
    // the caller, even though the row's email belongs to someone else.
    // The verified uid is the strongest identity — the submission is
    // legitimate and flips the row. SKY-003 round-6 follow-up (Claude
    // P2a gap): the uid arm requires the link to be backed by trusted
    // provenance — contacts/contact-1 carries linkedVia 'verified_email'
    // for sub-uid-1, so the uid arm resolves it. A bare stamp with no
    // linkedVia would NOT resolve (see the legacy-link test below).
    const { db, handler } = setup(seedBidRequestUidWins);
    const { req, res } = makeReqRes(submitBody({ ...baseBid, subContactId: 'contact-1' }), 'Bearer tok');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    const brUpdate = db.updated.get('projects/proj-1/bidRequests/br-1');
    expect(brUpdate.vendors[0].bidStatus).toBe('submitted');
  });

  test('contact-linked sub can submit when only the contact matches (verified-email contact link)', async () => {
    // The vendor row has no linkedUserId and a different email; the caller
    // is matched to it ONLY through contacts/contact-9 (linkedUserId ==
    // sub-uid-9). The link is trusted because the contact's email matches
    // the caller's VERIFIED email (nine@test.local) — the verified-email
    // fallback in callerContactIds. This is how a sub who signed up with
    // a different email than the GC put on their contact card submits,
    // once the link is proven (verified match, invite, or staff approval).
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: true,
    }));
    const { db, handler } = setup(seedBidRequestContactOnly);
    const { req, res } = makeReqRes(
      submitBody({ ...baseBid, subContactId: 'contact-9', subId: 'sub-uid-9', subEmail: 'nine@test.local' }),
      'Bearer tok',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.submittedByUid).toBe('sub-uid-9');
    const brUpdate = db.updated.get('projects/proj-1/bidRequests/br-1');
    expect(brUpdate.vendors[0].bidStatus).toBe('submitted');
    expect(brUpdate.vendors[0].bidResponseId).toBe('new-bid-id');
  });

  test('unknown bid request -> 404 and nothing is written', async () => {
    const { db, handler } = setup(null);
    const { req, res } = makeReqRes(submitBody({ ...baseBid }), 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(404);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
  });

  test('missing auth header -> 401 and nothing is written', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(submitBody({ ...baseBid }));
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
  });

  test('legitimate sub submission writes the bid and flips the vendor row', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(submitBody({ ...baseBid }), 'Bearer tok');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.status).toBe('received');
    expect(stored.submittedByUid).toBe('sub-uid-1');
    // SKY-003 round 10 (C1): a resolved submission stamps
    // ownerDisputed: false explicitly.
    expect(stored.ownerDisputed).toBe(false);
    const brUpdate = db.updated.get('projects/proj-1/bidRequests/br-1');
    expect(brUpdate.vendors[0].bidStatus).toBe('submitted');
    expect(brUpdate.vendors[0].bidResponseId).toBe('new-bid-id');
  });

  test('staff submission on a sub behalf works (documented paper-trail path)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'gc-uid-1',
      email: 'gc@skyelinehomes.com',
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(submitBody({ ...baseBid }, { vendorIndex: 1 }), 'Bearer tok');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.submittedByUid).toBe('gc-uid-1');
    const brUpdate = db.updated.get('projects/proj-1/bidRequests/br-1');
    expect(brUpdate.vendors[1].bidStatus).toBe('submitted');
  });

  test('client whose email matches an invited vendor row still gets 403 (SKY-003 round 4, P0-2)', async () => {
    // The row match is an invitation check, not a role check. Before the
    // role gate, this client was authorized by the email match alone and
    // the submission went through (200). Now the role gate rejects them
    // before the row is even considered.
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'client-uid-1',
      email: 'client@test.local',
    }));
    const { db, handler } = setup(seedBidRequestNonSubEmail);
    const { req, res } = makeReqRes(submitBody({ ...baseBid, subContactId: 'contact-1' }), 'Bearer x');
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
  });

  test('designer whose email matches an invited vendor row still gets 403 (SKY-003 round 4, P0-2)', async () => {
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'designer-uid-1',
      email: 'designer@test.local',
    }));
    const { db, handler } = setup(seedBidRequestNonSubEmail);
    const { req, res } = makeReqRes(submitBody({ ...baseBid, subContactId: 'contact-2' }), 'Bearer x');
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
  });

  test('caller with no user doc (no role) gets 403 even with a matching email (SKY-003 round 4, P0-2)', async () => {
    // Fail closed: a missing role is not a sub. The email matches row 0,
    // so the old code authorized this caller through the email match.
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'ghost-uid-1',
      email: 'client@test.local',
    }));
    const { db, handler } = setup(seedBidRequestNonSubEmail);
    const { req, res } = makeReqRes(submitBody({ ...baseBid, subContactId: 'contact-1' }), 'Bearer x');
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
  });

  test('stored ownership is canonicalized from the resolved row, not the payload (SKY-003 round 4, P0-2)', async () => {
    // Sub A submits against their own row (uid match) while stamping
    // sub B's contact id and uid in the payload. The stored bid must
    // carry A's identifiers — the payload's ownership fields never
    // survive.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      submitBody({ ...baseBid, subContactId: 'contact-2', subUserId: 'sub-uid-2', subId: 'sub-uid-2' }),
      'Bearer x',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.subContactId).toBe('contact-1');
    expect(stored.subUserId).toBe('sub-uid-1');
    expect(stored.subId).toBe('sub-uid-1');
    expect(stored.submittedByUid).toBe('sub-uid-1');
  });

  test('staff paper bid stores the row vendor, never the GC submitter (SKY-003 round 4, P0-2)', async () => {
    // The GC submits on behalf of the vendor in row 1. The stored bid's
    // owner must be that vendor (sub-uid-2 / contact-2), not the GC —
    // otherwise the award flow would check the GC's compliance instead
    // of the vendor's (ChatGPT third review, award-endpoint issue).
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'gc-uid-1',
      email: 'gc@skyelinehomes.com',
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(submitBody({ ...baseBid }, { vendorIndex: 1 }), 'Bearer x');
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.submittedByUid).toBe('gc-uid-1');
    expect(stored.subUserId).toBe('sub-uid-2');
    expect(stored.subId).toBe('sub-uid-2');
    expect(stored.subContactId).toBe('contact-2');
  });

  test('staff submission without a resolvable vendor is stored ownerDisputed (SKY-003 round 10, C1)', async () => {
    // A staff paper bid for a vendor who is on NO vendor row: the
    // supplied identifiers are only labels, and the bid is stamped
    // ownerDisputed: true — the sub read rule denies disputed bids,
    // so it can never be exposed to an arbitrary sub until staff
    // reconciles it and a later migration run clears the marker. No
    // vendor row is flipped (there is none to flip).
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'gc-uid-1',
      email: 'gc@skyelinehomes.com',
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      submitBody({ ...baseBid, subContactId: 'contact-ghost', subUserId: 'ghost-uid-9', subId: 'ghost-uid-9', subEmail: 'ghost@test.local' }),
      'Bearer x',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.ownerDisputed).toBe(true);
    // Labels kept, so staff can see who the paper bid was FOR — but
    // the ghost uid names no real sub, and the dispute marker keeps
    // it out of every sub's My Bids.
    expect(stored.subUserId).toBe('ghost-uid-9');
    expect(stored.subContactId).toBe('contact-ghost');
    expect(stored.submittedByUid).toBe('gc-uid-1');
    const brUpdate = db.updated.get('projects/proj-1/bidRequests/br-1');
    expect(brUpdate).toBeDefined();
    expect(brUpdate.vendors).toBeUndefined();
  });

  test('staff submission with a resolvable vendor is stored undisputed (SKY-003 round 10, C1)', async () => {
    // Positive control: the same staff paper-trail path, but the
    // vendor IS on a row — the bid canonicalizes to the row vendor
    // and stamps ownerDisputed: false explicitly.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'gc-uid-1',
      email: 'gc@skyelinehomes.com',
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(submitBody({ ...baseBid }, { vendorIndex: 1 }), 'Bearer x');
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.ownerDisputed).toBe(false);
    expect(stored.subUserId).toBe('sub-uid-2');
  });

  test('staff submission with a resolved row whose contact link is UNPROVEN is stored ownerDisputed (SKY-003 round 11, Fix 1)', async () => {
    // The tenth review's C1 staff weakness: a resolved staff vendor
    // row supplies linkedUserId directly, and idx >= 0 stamped the
    // bid undisputed — even when the row's linkedUserId is an unproven
    // legacy stamp (contact-claimed: sub A's uid on sub B's contact,
    // no linkedVia). Stamping it undisputed would expose B's pricing
    // to A through the sub read rule. The bid is still recorded (the
    // row flips), but ownerDisputed: true keeps it staff-only until
    // reconciled. A client-supplied ownerDisputed: false cannot
    // override the server-computed stamp.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'gc-uid-1',
      email: 'gc@skyelinehomes.com',
    }));
    const unprovenRowRequest = {
      vendors: [
        {
          linkedUserId: 'sub-uid-3',
          email: 'other@test.local',
          contactId: 'contact-claimed',
          bidStatus: 'pending',
        },
      ],
      invitedByUserId: 'gc-uid-1',
      trade: 'Electrical',
      projectName: 'Test Project',
    };
    const { db, handler } = setup(unprovenRowRequest);
    const { req, res } = makeReqRes(
      submitBody({ ...baseBid, ownerDisputed: false }, { vendorIndex: 0 }),
      'Bearer x',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.subUserId).toBe('sub-uid-3');
    expect(stored.subContactId).toBe('contact-claimed');
    expect(stored.ownerDisputed).toBe(true);
    const brUpdate = db.updated.get('projects/proj-1/bidRequests/br-1');
    expect(brUpdate.vendors[0].bidStatus).toBe('submitted');
  });

  test('staff submission with a resolved row naming no owner is stored undisputed (SKY-003 round 11, Fix 1)', async () => {
    // A contact-only row (no linkedUserId) names nobody — there is no
    // sub the bid could be exposed to, so it stamps false as before
    // (the dispute marker is about owner identity, not about the row
    // being unlinked). The bid canonicalizes to the contact with an
    // empty subUserId, staff-only by construction.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'gc-uid-1',
      email: 'gc@skyelinehomes.com',
    }));
    const { db, handler } = setup(seedBidRequestContactOnly);
    const { req, res } = makeReqRes(submitBody({ ...baseBid }, { vendorIndex: 0 }), 'Bearer x');
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.subUserId).toBe('');
    expect(stored.subContactId).toBe('contact-9');
    expect(stored.ownerDisputed).toBe(false);
  });

  test('claimed contact is NOT vendor identity: sub A cannot submit against sub B invitation (SKY-003 round 5, Finding 3)', async () => {
    // Sub A (sub-uid-3, verified, attacker@test.local) claimed sub B's
    // contact (contacts/contact-claimed carries linkedUserId sub-uid-3
    // with no linkedVia and an email that is not A's). The row is B's
    // (contact-claimed, other@test.local). The untrusted claim resolves
    // NO row (round 5, Finding 4: resolution uses only verified contact
    // associations) and authorizes nothing — 403, nothing written, B's
    // row stays pending.
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-3',
      email: 'attacker@test.local',
      email_verified: true,
    }));
    const { db, handler } = setup(seedBidRequestClaimedContact);
    const { req, res } = makeReqRes(
      submitBody({ ...baseBid, subContactId: 'contact-claimed', subId: 'sub-uid-3', subEmail: 'attacker@test.local' }),
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
    const br = db.store.get('projects/proj-1/bidRequests/br-1');
    expect(br.vendors[0].bidStatus).toBe('pending');
  });

  test('verified-email contact submission canonicalizes to the caller, not the payload (SKY-003 round 4, P0-2)', async () => {
    // The row has no linkedUserId; the caller matches only through the
    // linked contact doc. The payload stamps someone else's uid — the
    // stored bid must still carry the verified caller.
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-9',
      email: 'nine@test.local',
      email_verified: true,
    }));
    const { db, handler } = setup(seedBidRequestContactOnly);
    const { req, res } = makeReqRes(
      submitBody({ ...baseBid, subContactId: 'contact-9', subUserId: 'someone-else', subId: 'someone-else' }),
      'Bearer x',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.subUserId).toBe('sub-uid-9');
    expect(stored.subId).toBe('sub-uid-9');
    expect(stored.subContactId).toBe('contact-9');
  });

  test('unverified email match does NOT authorize: unverified sub whose email exactly matches an unlinked invited vendor row gets 403 (SKY-003 round 6, P2a)', async () => {
    // The vendor row has NO linkedUserId; its email is the caller's
    // (unverified) email exactly. Anyone can register a Firebase account
    // with someone else's unregistered email, so the match proves
    // nothing — row selection AND authorization both use the VERIFIED
    // email only, and this caller has none. 403, nothing written, the
    // row stays pending.
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-unv',
      email: 'unverified@test.local',
      email_verified: false,
    }));
    const unlinkedRowRequest = {
      vendors: [
        {
          email: 'unverified@test.local',
          contactId: 'contact-unv',
          bidStatus: 'pending',
        },
      ],
      invitedByUserId: 'gc-uid-1',
      trade: 'Electrical',
      projectName: 'Test Project',
    };
    const { db, handler } = setup(unlinkedRowRequest, {
      ...defaultSeedDocs,
      'users/sub-uid-unv': { role: 'sub', email: 'unverified@test.local' },
    });
    const { req, res } = makeReqRes(
      submitBody({ ...baseBid, subContactId: 'sub-uid-unv', subUserId: 'sub-uid-unv', subId: 'sub-uid-unv' }),
      'Bearer x',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
    const br = db.store.get('projects/proj-1/bidRequests/br-1');
    expect(br.vendors[0].bidStatus).toBe('pending');
  });

  test('verified email match still authorizes an unlinked invited vendor row (SKY-003 round 6, P2a — legitimate path preserved)', async () => {
    // Same row shape as the unverified test, but the caller HAS verified
    // the email. The email match is a real invitation check here — the
    // submission succeeds and the row flips to submitted.
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-unv',
      email: 'unverified@test.local',
      email_verified: true,
    }));
    const unlinkedRowRequest = {
      vendors: [
        {
          email: 'unverified@test.local',
          contactId: 'contact-unv',
          bidStatus: 'pending',
        },
      ],
      invitedByUserId: 'gc-uid-1',
      trade: 'Electrical',
      projectName: 'Test Project',
    };
    const { db, handler } = setup(unlinkedRowRequest, {
      ...defaultSeedDocs,
      'users/sub-uid-unv': { role: 'sub', email: 'unverified@test.local' },
    });
    const { req, res } = makeReqRes(
      submitBody({ ...baseBid, subContactId: 'sub-uid-unv', subUserId: 'sub-uid-unv', subId: 'sub-uid-unv' }),
      'Bearer x',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.subUserId).toBe('sub-uid-unv');
    // The fake db captures batch.update in `updated`, not in `store` —
    // the row flip is visible there, not on the seed doc.
    const brUpdate = db.updated.get('projects/proj-1/bidRequests/br-1');
    expect(brUpdate.vendors[0].bidStatus).toBe('submitted');
  });

  test('legacy unproven link does NOT authorize the uid arm: sub A stamped on sub B contact cannot submit against B invitation (SKY-003 round-6 follow-up, Claude P2a gap)', async () => {
    // The GC invited B's contact, so the row carries linkedUserId: A
    // (copied from contacts/contact-claimed at invite time,
    // SendBidPackageModal) — but the link has NO linkedVia: a legacy
    // manual-claim stamp from before round 5 closed claiming. The uid
    // arm requires the row's contactId to be one of the caller's
    // TRUSTED contact associations; contact-claimed is not (no
    // linkedVia, and its email other@test.local is not A's verified
    // attacker@test.local). The uid arm resolves no row, the email arm
    // cannot match, and the contact arm has nothing trusted — 403,
    // nothing written, B's row stays pending.
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-3',
      email: 'attacker@test.local',
      email_verified: true,
    }));
    const legacyRowRequest = {
      vendors: [
        {
          linkedUserId: 'sub-uid-3',
          email: 'other@test.local',
          contactId: 'contact-claimed',
          bidStatus: 'pending',
        },
      ],
      invitedByUserId: 'gc-uid-1',
      trade: 'Electrical',
      projectName: 'Test Project',
    };
    const { db, handler } = setup(legacyRowRequest);
    const { req, res } = makeReqRes(
      submitBody({ ...baseBid, subContactId: 'sub-uid-3', subUserId: 'sub-uid-3', subId: 'sub-uid-3', subEmail: 'attacker@test.local' }),
      'Bearer x',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
    const br = db.store.get('projects/proj-1/bidRequests/br-1');
    expect(br.vendors[0].bidStatus).toBe('pending');
  });

  test('proven link DOES authorize the uid arm: same legacy row with linkedVia verified_email succeeds (SKY-003 round-6 follow-up, Claude P2a gap — legitimate path preserved)', async () => {
    // Same row shape as the legacy-link test, but the contact link
    // carries trusted provenance (linkedVia: 'verified_email'). The
    // row's contactId is then one of the caller's trusted
    // associations, so the uid arm resolves and authorizes it — 200,
    // the bid canonicalizes to the caller, and the row flips.
getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-3',
      email: 'attacker@test.local',
      email_verified: true,
    }));
    const legacyRowRequest = {
      vendors: [
        {
          linkedUserId: 'sub-uid-3',
          email: 'other@test.local',
          contactId: 'contact-claimed',
          bidStatus: 'pending',
        },
      ],
      invitedByUserId: 'gc-uid-1',
      trade: 'Electrical',
      projectName: 'Test Project',
    };
    const { db, handler } = setup(legacyRowRequest, {
      ...defaultSeedDocs,
      'contacts/contact-claimed': { linkedUserId: 'sub-uid-3', email: 'other@test.local', linkedVia: 'verified_email' },
    });
    const { req, res } = makeReqRes(
      submitBody({ ...baseBid, subContactId: 'sub-uid-3', subUserId: 'sub-uid-3', subId: 'sub-uid-3', subEmail: 'attacker@test.local' }),
      'Bearer x',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.subUserId).toBe('sub-uid-3');
    expect(stored.subContactId).toBe('contact-claimed');
    const brUpdate = db.updated.get('projects/proj-1/bidRequests/br-1');
    expect(brUpdate.vendors[0].bidStatus).toBe('submitted');
  });

  // SKY-003 round-7 follow-up (F2, Claude verification): line-item
  // bids get their total recomputed, but a flat (pdfQuote) bid's
  // totalAmount was left as submitted with no validation — a sub could
  // submit -500 (or omit it) and the Admin SDK write bypasses the
  // rules. The award gate blocks awarding it, but a negative bid would
  // sit in the leveling view. Each bad value below gets a FRESH setup
  // (fresh fake db) so "nothing written" is meaningful per value.
  test('flat bid with a negative totalAmount is rejected (400, nothing written)', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(submitBody({ ...baseBid, totalAmount: -500 }), 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(400);
    expect(res._get().payload.error).toMatch(/positive number/);
    expect(db.written.has('bids/new-bid-id')).toBe(false);
    expect(db.updated.has('projects/proj-1/bidRequests/br-1')).toBe(false);
  });

  test('flat bid with a zero, NaN, string, or missing totalAmount is rejected (400, nothing written)', async () => {
    for (const badTotal of [0, Number.NaN, '12500', undefined]) {
      const { db, handler } = setup();
      const { req, res } = makeReqRes(
        submitBody({ ...baseBid, totalAmount: badTotal as any }),
        'Bearer tok',
      );
      await handler(req, res);
      expect(res._get().statusCode).toBe(400);
      expect(db.written.has('bids/new-bid-id')).toBe(false);
      expect(db.updated.has('projects/proj-1/bidRequests/br-1')).toBe(false);
    }
  });

  test('flat bid with a positive totalAmount still submits (200) — legitimate path preserved', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(submitBody({ ...baseBid }), 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(db.written.get('bids/new-bid-id').totalAmount).toBe(12500);
  });

  // SKY-003 round 9 (Issue 1, ChatGPT eighth review): projectManager
  // is in STAFF_ROLES, so the vendor-row authorization block is skipped
  // for staff — with no assignment check a PM could record a bid
  // against an UNASSIGNED project's invitation. The check reads the
  // project from the bid request itself and requires the PM's uid in
  // that project's assignedUserIds, before any write. GC/admin keep
  // company-wide access.
  const pmSeedDocs: Record<string, any> = {
    ...defaultSeedDocs,
    'users/pm-uid-1': { role: 'projectManager', email: 'pm@test.local' },
    'projects/proj-1': { assignedUserIds: ['pm-uid-1'] },
    'projects/proj-2': { assignedUserIds: ['gc-uid-1'] },
    'projects/proj-2/bidRequests/br-2': {
      ...seedBidRequest,
      projectId: 'proj-2',
    },
  };

  test('PM submit on an assigned project succeeds (200) — staff paper-trail path', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'pm-uid-1',
      email: 'pm@test.local',
      email_verified: true,
    }));
    const { db, handler } = setup(
      { ...seedBidRequest, projectId: 'proj-1' },
      pmSeedDocs,
    );
    const { req, res } = makeReqRes(submitBody({ ...baseBid }, { vendorIndex: 1 }), 'Bearer tok');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.submittedByUid).toBe('pm-uid-1');
    expect(stored.subUserId).toBe('sub-uid-2');
    const brUpdate = db.updated.get('projects/proj-1/bidRequests/br-1');
    expect(brUpdate.vendors[1].bidStatus).toBe('submitted');
  });

  test('PM submit on an unassigned project is rejected (403, nothing written)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'pm-uid-1',
      email: 'pm@test.local',
      email_verified: true,
    }));
    const { db, handler } = setup(seedBidRequest, pmSeedDocs);
    const { req, res } = makeReqRes(
      { bidRequestId: 'br-2', projectId: 'proj-2', bid: { ...baseBid } },
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(res._get().payload.error).toMatch(/not assigned/);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
    const br = db.store.get('projects/proj-2/bidRequests/br-2');
    expect(br.vendors[0].bidStatus).toBe('pending');
  });

  test('GC submit on an unassigned-to-PM project still succeeds (200) — company-wide access preserved', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'gc-uid-1',
      email: 'gc@skyelinehomes.com',
      email_verified: true,
    }));
    const { db, handler } = setup(seedBidRequest, pmSeedDocs);
    const { req, res } = makeReqRes(
      { bidRequestId: 'br-2', projectId: 'proj-2', bid: { ...baseBid } },
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(db.written.get('bids/new-bid-id')).toBeDefined();
  });

  test('bid request whose stored projectId disagrees with its path fails closed (400, nothing written)', async () => {
    const { db, handler } = setup({ ...seedBidRequest, projectId: 'proj-2' });
    const { req, res } = makeReqRes(submitBody({ ...baseBid }), 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(400);
    expect(res._get().payload.error).toMatch(/project mismatch/);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
  });

  // SKY-003 round 9 (Issue 2): the handler verifies its own token and
  // must enforce the emergency session cutoff itself — a session from
  // before the cutoff is rejected with 401 before any bid or vendor-row
  // write, even though the token is otherwise valid. A post-cutoff
  // session is accepted (every other test in this file).
  test('two legitimate concurrent submissions cannot overwrite each other\'s vendor-status updates (SKY-003 round 11, Fix 4)', async () => {
    // The tenth review's P2: the old handler read the vendors array
    // and wrote the whole array back in a batch, so two concurrent
    // submissions lost one flip (last writer wins — the first sub's
    // row stayed 'pending' even though their bid was stored). The
    // transaction re-reads the request and re-resolves the row, so
    // both flips land and allResponsesIn becomes true.
    // NOTE (fake limitation): both bids get the fixed fake id
    // 'new-bid-id' — in production .doc() mints a unique id per
    // submission. This test proves the VENDOR flips, not bid-doc
    // uniqueness.
    getVerifyMock().mockImplementation(async (token: string) => {
      if (token === 'token-sub-2') {
        return { auth_time: 1796582401, uid: 'sub-uid-2', email: 'other@test.local', email_verified: true };
      }
      return { auth_time: 1796582401, uid: 'sub-uid-1', email: 'sub@test.local', email_verified: true };
    });
    const { db, handler } = setup();
    const bid2 = {
      ...baseBid,
      subContactId: 'sub-uid-2',
      subId: 'sub-uid-2',
      subUserId: 'sub-uid-2',
      subName: 'Test Sub Two',
      subEmail: 'other@test.local',
      totalAmount: 9800,
    };
    const submitOne = async (bid: any, token: string) => {
      const { req, res } = makeReqRes(submitBody(bid), `Bearer ${token}`);
      await handler(req, res);
      return res._get();
    };
    const [r1, r2] = await Promise.all([
      submitOne({ ...baseBid }, 'token-sub-1'),
      submitOne(bid2, 'token-sub-2'),
    ]);
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    const br = db.store.get('projects/proj-1/bidRequests/br-1') as any;
    expect(br.vendors[0].bidStatus).toBe('submitted');
    expect(br.vendors[1].bidStatus).toBe('submitted');
    expect(br.allResponsesIn).toBe(true);
  });

  test('contact-provenance revocation between authorization and commit aborts (SKY-003 round 12, Fix 5)', async () => {
    // The sub was authorized against row 0 through contact-1 (a
    // trusted link). Before the transaction commits, the contact is
    // re-linked to a different sub — the trusted proof is gone. The
    // transaction re-checks the contact proof (not merely the
    // unchanged row identifiers), so the submission aborts with 409
    // and nothing is written. The sub resubmits; on the re-run the
    // contact is no longer a trusted association, so the row is
    // authorized (or rejected) on its remaining arms instead.
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const c = db.store.get('contacts/contact-1');
      db.store.set('contacts/contact-1', { ...c, linkedUserId: 'sub-uid-2' });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(submitBody({ ...baseBid }), 'Bearer token-sub-1');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(409);
    expect(out.payload.error).toMatch(/invitation changed/i);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
    const br = db.store.get('projects/proj-1/bidRequests/br-1') as any;
    expect(br.vendors[0].bidStatus).toBe('pending');
  });

  test('manual vs portal competition: a quote arriving by email and through the portal both land (SKY-003 round 12, Fix 5)', async () => {
    // The same vendor's quote arrives twice — the sub submits through
    // the portal while the GC records the emailed PDF manually. Both
    // writes run inside transactions on the same request, so the
    // second re-reads after the first commits and both bids land with
    // the row flipped (no lost update, no spurious 409 for a
    // legitimate duplicate). NOTE (fake limitation): both bids get
    // the fixed fake id 'new-bid-id' — in production .doc() mints a
    // unique id per recording. This test proves the VENDOR flip and
    // that both calls succeed, not bid-doc uniqueness.
    getVerifyMock().mockImplementation(async (token: string) => {
      if (token === 'token-gc') {
        return { auth_time: 1796582401, uid: 'gc-uid-1', email: 'gc@skyelinehomes.com', email_verified: true };
      }
      return { auth_time: 1796582401, uid: 'sub-uid-1', email: 'sub@test.local', email_verified: true };
    });
    const app = makeApp();
    const db = makeDb(seedBidRequest, defaultSeedDocs);
    registerSubmitBidRoute(app as any, db as any);
    registerRecordManualBidRoute(app as any, db as any);
    const portalHandler = app.routes.get('/api/bids/submit') as Handler;
    const manualHandler = app.routes.get('/api/bids/record-manual') as Handler;
    const portalCall = makeReqRes(submitBody({ ...baseBid }), 'Bearer token-sub-1');
    const manualCall = makeReqRes(
      {
        bidRequestId: 'br-1',
        projectId: 'proj-1',
        projectName: 'Test Project',
        trade: 'Electrical',
        vendor: { subContactId: 'contact-1', linkedUserId: 'sub-uid-1', vendorName: 'Sub One', email: 'sub@test.local' },
        totalAmount: 12500,
        notes: 'Paper quote',
        inclusions: '',
        exclusions: '',
      },
      'Bearer token-gc',
    );
    const [portalOut, manualOut] = await Promise.all([
      (async () => { await portalHandler(portalCall.req, portalCall.res); return portalCall.res._get(); })(),
      (async () => { await manualHandler(manualCall.req, manualCall.res); return manualCall.res._get(); })(),
    ]);
    expect(portalOut.statusCode).toBe(200);
    expect(manualOut.statusCode).toBe(200);
    const br = db.store.get('projects/proj-1/bidRequests/br-1') as any;
    expect(br.vendors[0].bidStatus).toBe('submitted');
  });

  test('pre-cutoff session is rejected (401, nothing written)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1700000000,
      uid: 'sub-uid-1',
      email: 'sub@test.local',
      email_verified: true,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(submitBody({ ...baseBid }), 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
  });
});
