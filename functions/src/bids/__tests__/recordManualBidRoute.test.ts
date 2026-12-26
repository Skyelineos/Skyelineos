/**
 * Record-manual-bid security regression tests (SKY-003 round 11, Fix 1).
 *
 * Tests POST /api/bids/record-manual
 * (functions/src/bids/recordManualBidRoute.ts) with a fake Express app
 * and an in-memory fake Firestore — no emulator, no network, no live
 * Firebase. firebase-admin is mocked; the verifyIdToken mock is stashed
 * on globalThis so individual tests can change the authenticated
 * identity.
 *
 * What is pinned here (each test fails if the guard regresses):
 *  1. A GC records a manual bid for a vendor whose row is PROVEN
 *     (backing contact links the uid with trusted linkedVia) — the bid
 *     is created (status 'pending_review', submissionMethod 'manual'),
 *     the vendor row flips to 'submitted', and ownerDisputed is false.
 *  2. A GC records for a vendor whose row is UNPROVEN (linkedUserId
 *     with no trusted linkedVia) — the bid is still recorded and the
 *     row still flips, but ownerDisputed is TRUE (staff-only until
 *     reconciled); a client-supplied ownerDisputed: false cannot
 *     override the server-computed stamp.
 *  3. A vendor with NO row at all is recorded with the supplied
 *     identifiers as labels and stamped disputed.
 *  4. A row naming NO owner (linkedUserId empty) stamps false —
 *     nobody to expose, staff-only by construction.
 *  5. Non-staff callers (sub/client/designer) get 403; a PM gets 403
 *     on an unassigned project and 200 on an assigned one.
 *  6. A pre-cutoff session gets 401 before any write.
 *  7. Missing request (404), project mismatch (400), and a
 *     non-positive total (400) all fail closed with nothing written.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerRecordManualBidRoute } from '../recordManualBidRoute';

// --- firebase-admin mock ---
jest.mock('firebase-admin', () => {
  const verifyIdToken = jest.fn(async (_token: string) => ({
    auth_time: 1796582401,
    uid: 'gc-uid-1',
    email: 'gc@skyelinehomes.com',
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

function getVerifyMock() {
  return (globalThis as any).__mockAdmin.verifyIdToken as any;
}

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
  });
  return {
    store,
    written,
    updated,
    collection: (name: string) => collectionRef(name),
    // SKY-003 round 12 (Fix 5): the route now writes inside
    // db.runTransaction (the batch used a vendors array read earlier,
    // outside the batch). Mirror the submit fake: a promise-chain
    // mutex serializes concurrent transactions, and tx.set/tx.update
    // BOTH record into the capture maps (so the existing assertions
    // on `written`/`updated` keep working) AND apply to the store
    // (so a concurrent transaction's re-read sees the first commit).
    runTransaction: (() => {
      let mutex: Promise<void> = Promise.resolve();
      return async (fn: (tx: any) => Promise<any>) => {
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
    })(),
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

const seedBidRequest = {
  projectId: 'proj-1',
  vendors: [
    {
      linkedUserId: 'sub-uid-1',
      email: 'sub@test.local',
      contactId: 'contact-1',
      vendorName: 'Sub One',
      bidStatus: 'pending',
    },
    {
      linkedUserId: 'sub-uid-2',
      email: 'other@test.local',
      contactId: 'contact-2',
      vendorName: 'Sub Two',
      bidStatus: 'pending',
    },
  ],
  invitedByUserId: 'gc-uid-1',
  trade: 'Electrical',
  projectName: 'Test Project',
};

const defaultSeedDocs: Record<string, any> = {
  'users/gc-uid-1': { role: 'gc', email: 'gc@skyelinehomes.com', name: 'GC User' },
  'users/sub-uid-1': { role: 'sub', email: 'sub@test.local' },
  'users/pm-uid-1': { role: 'projectManager', email: 'pm@skyelinehomes.com' },
  'projects/proj-1': { assignedUserIds: ['pm-uid-1'], name: 'Test Project' },
  'projects/proj-2': { assignedUserIds: [], name: 'Other Project' },
  'contacts/contact-1': { linkedUserId: 'sub-uid-1', linkedVia: 'verified_email', email: 'sub@test.local' },
  'contacts/contact-2': { linkedUserId: 'sub-uid-2', linkedVia: 'verified_email', email: 'other@test.local' },
  // contact-claimed: sub A's uid stamped on sub B's contact with NO
  // linkedVia — the unproven legacy link (round 5, Finding 3).
  'contacts/contact-claimed': { linkedUserId: 'sub-uid-3', email: 'other@test.local' },
};

function setup(seed: any | null = seedBidRequest, seedDocs: Record<string, any> = defaultSeedDocs) {
  const app = makeApp();
  const db = makeDb(seed, seedDocs);
  registerRecordManualBidRoute(app as any, db as any);
  const handler = app.routes.get('/api/bids/record-manual') as Handler;
  return { app, db, handler };
}

function recordBody(vendor: any, extra: Record<string, unknown> = {}) {
  return {
    bidRequestId: 'br-1',
    projectId: 'proj-1',
    projectName: 'Test Project',
    trade: 'Electrical',
    vendor,
    totalAmount: 12500,
    notes: 'Paper quote',
    inclusions: '',
    exclusions: '',
    ...extra,
  };
}

describe('POST /api/bids/record-manual — trusted manual-bid ownership', () => {
  beforeEach(() => {
    getVerifyMock().mockReset();
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'gc-uid-1',
      email: 'gc@skyelinehomes.com',
      email_verified: true,
    }));
  });

  test('GC records a manual bid for a proven vendor: undisputed, row flips', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      recordBody({ subContactId: 'contact-1', linkedUserId: 'sub-uid-1', vendorName: 'Sub One', email: 'sub@test.local' }),
      'Bearer tok',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    expect(out.payload.ownerDisputed).toBe(false);
    expect(out.payload.bidId).toBeTruthy();
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.status).toBe('pending_review');
    expect(stored.submissionMethod).toBe('manual');
    expect(stored.subUserId).toBe('sub-uid-1');
    expect(stored.subContactId).toBe('contact-1');
    expect(stored.totalAmount).toBe(12500);
    expect(stored.visibleToClient).toBe(false);
    expect(stored.submittedByUid).toBe('gc-uid-1');
    expect(stored.submittedByName).toBe('GC User');
    const brUpdate = db.updated.get('projects/proj-1/bidRequests/br-1');
    expect(brUpdate.vendors[0].bidStatus).toBe('submitted');
    expect(brUpdate.vendors[0].bidResponseId).toBe(out.payload.bidId);
  });

  test('GC records for an UNPROVEN vendor: bid recorded but ownerDisputed true (client stamp cannot override)', async () => {
    const unprovenRequest = {
      ...seedBidRequest,
      vendors: [
        {
          linkedUserId: 'sub-uid-3',
          email: 'other@test.local',
          contactId: 'contact-claimed',
          vendorName: 'Claimed Sub',
          bidStatus: 'pending',
        },
      ],
    };
    const { db, handler } = setup(unprovenRequest);
    const { req, res } = makeReqRes(
      recordBody(
        { subContactId: 'contact-claimed', linkedUserId: 'sub-uid-3', vendorName: 'Claimed Sub', email: 'other@test.local' },
        { ownerDisputed: false } as any,
      ),
      'Bearer tok',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ownerDisputed).toBe(true);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.subUserId).toBe('sub-uid-3');
    expect(stored.subContactId).toBe('contact-claimed');
    expect(stored.ownerDisputed).toBe(true);
    const brUpdate = db.updated.get('projects/proj-1/bidRequests/br-1');
    expect(brUpdate.vendors[0].bidStatus).toBe('submitted');
  });

  test('vendor with NO row is recorded with labels and stamped disputed', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      recordBody({ subContactId: 'contact-ghost', linkedUserId: 'ghost-uid-9', vendorName: 'Ghost Sub', email: 'ghost@test.local' }),
      'Bearer tok',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ownerDisputed).toBe(true);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.subUserId).toBe('ghost-uid-9');
    expect(stored.subContactId).toBe('contact-ghost');
    expect(stored.ownerDisputed).toBe(true);
    const brUpdate = db.updated.get('projects/proj-1/bidRequests/br-1');
    expect(brUpdate.vendors).toBeUndefined();
  });

  test('row naming NO owner stamps false (staff-only by construction)', async () => {
    const contactOnlyRequest = {
      ...seedBidRequest,
      vendors: [
        {
          contactId: 'contact-9',
          email: 'different@test.local',
          vendorName: 'Unlinked Sub',
          bidStatus: 'pending',
        },
      ],
    };
    const { db, handler } = setup(contactOnlyRequest, {
      ...defaultSeedDocs,
      'contacts/contact-9': { email: 'different@test.local' },
    });
    const { req, res } = makeReqRes(
      recordBody({ subContactId: 'contact-9', vendorName: 'Unlinked Sub', email: 'different@test.local' }),
      'Bearer tok',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ownerDisputed).toBe(false);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.subUserId).toBe('');
    expect(stored.subContactId).toBe('contact-9');
    expect(stored.ownerDisputed).toBe(false);
  });

  test('a sub cannot record a manual bid (403, nothing written)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-1',
      email: 'sub@test.local',
      email_verified: true,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      recordBody({ subContactId: 'contact-1', linkedUserId: 'sub-uid-1', vendorName: 'Sub One' }),
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
  });

  test('a PM cannot record on an unassigned project (403), but can on an assigned one', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'pm-uid-1',
      email: 'pm@skyelinehomes.com',
      email_verified: true,
    }));
    // Prove the assignment check by re-seeding proj-1 without the PM
    // (403, nothing written), then with the PM on the list (200).
    const unassignedDocs = {
      ...defaultSeedDocs,
      'projects/proj-1': { assignedUserIds: [], name: 'Test Project' },
    };
    const { db: dbUnassigned, handler: handlerUnassigned } = setup(seedBidRequest, unassignedDocs);
    const callUnassigned = makeReqRes(
      recordBody({ subContactId: 'contact-1', linkedUserId: 'sub-uid-1', vendorName: 'Sub One' }),
      'Bearer tok',
    );
    await handlerUnassigned(callUnassigned.req, callUnassigned.res);
    expect(callUnassigned.res._get().statusCode).toBe(403);
    expect(dbUnassigned.written.size).toBe(0);

    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      recordBody({ subContactId: 'contact-1', linkedUserId: 'sub-uid-1', vendorName: 'Sub One' }),
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(res._get().payload.ownerDisputed).toBe(false);
    expect(db.written.get('bids/new-bid-id').subUserId).toBe('sub-uid-1');
  });

  test('pre-cutoff session is rejected (401, nothing written)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1700000000,
      uid: 'gc-uid-1',
      email: 'gc@skyelinehomes.com',
      email_verified: true,
    }));
    const { db, handler } = setup();
    const before = JSON.stringify([...db.store.entries()]);
    const { req, res } = makeReqRes(
      recordBody({ subContactId: 'contact-1', linkedUserId: 'sub-uid-1', vendorName: 'Sub One' }),
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
    expect(db.written.size).toBe(0);
    expect(JSON.stringify([...db.store.entries()])).toBe(before);
  });

  test('missing bid request is 404, project mismatch is 400, non-positive total is 400 (nothing written)', async () => {
    const { db, handler } = setup();
    // Missing request: br-missing is not seeded.
    const missing = makeReqRes(
      { ...recordBody({ subContactId: 'contact-1', vendorName: 'Sub One' }), bidRequestId: 'br-missing' },
      'Bearer tok',
    );
    await handler(missing.req, missing.res);
    expect(missing.res._get().statusCode).toBe(404);
    // Project mismatch: the seeded request stores projectId 'proj-1'
    // but the path claims proj-2 (whose br-1 is not seeded either —
    // use the stored-field mismatch instead: seed a request whose
    // stored projectId disagrees with the path).
    const mismatchRequest = { ...seedBidRequest, projectId: 'proj-2' };
    const mismatchDb = makeDb(mismatchRequest, defaultSeedDocs);
    const mismatchApp = makeApp();
    registerRecordManualBidRoute(mismatchApp as any, mismatchDb as any);
    const mismatchHandler = mismatchApp.routes.get('/api/bids/record-manual') as Handler;
    const mismatch = makeReqRes(
      recordBody({ subContactId: 'contact-1', vendorName: 'Sub One' }),
      'Bearer tok',
    );
    await mismatchHandler(mismatch.req, mismatch.res);
    expect(mismatch.res._get().statusCode).toBe(400);
    // Non-positive total.
    const badTotal = makeReqRes(
      recordBody({ subContactId: 'contact-1', vendorName: 'Sub One' }, { totalAmount: -500 }),
      'Bearer tok',
    );
    await handler(badTotal.req, badTotal.res);
    expect(badTotal.res._get().statusCode).toBe(400);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
  });

  // SKY-003 round 12 (Fix 5 — serialize manual and portal vendor
  // updates): the old batch used a vendors array read EARLIER, outside
  // the batch, so a manual recording could race a portal submission
  // and the last writer overwrote the other's flip. The write now
  // runs inside db.runTransaction (shared vendorTx helper), so
  // concurrent recordings serialize and both flips land.
  test('two manual submissions cannot overwrite each other\'s vendor-status updates (SKY-003 round 12, Fix 5)', async () => {
    // NOTE (fake limitation): both bids get the fixed fake id
    // 'new-bid-id' — in production .doc() mints a unique id per
    // recording. This test proves the VENDOR flips, not bid-doc
    // uniqueness.
    const { db, handler } = setup();
    const recordOne = async (vendor: any) => {
      const { req, res } = makeReqRes(recordBody(vendor), 'Bearer tok');
      await handler(req, res);
      return res._get();
    };
    const [r1, r2] = await Promise.all([
      recordOne({ subContactId: 'contact-1', linkedUserId: 'sub-uid-1', vendorName: 'Sub One', email: 'sub@test.local' }),
      recordOne({ subContactId: 'contact-2', linkedUserId: 'sub-uid-2', vendorName: 'Sub Two', email: 'other@test.local' }),
    ]);
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    const br = db.store.get('projects/proj-1/bidRequests/br-1') as any;
    expect(br.vendors[0].bidStatus).toBe('submitted');
    expect(br.vendors[1].bidStatus).toBe('submitted');
    expect(br.allResponsesIn).toBe(true);
  });

  test('vendor reassignment between read and commit aborts (SKY-003 round 12, Fix 5)', async () => {
    // The GC read the request when vendors[0] was Sub One; before
    // the transaction commits, the row is reassigned to a different
    // vendor — same email and name (so the matcher still finds the
    // row), but a different linked uid and contact. The re-picked row
    // is a different invitation, so the transaction aborts with 409
    // and nothing is written — the GC re-records against the right
    // vendor. (The row deliberately keeps the email/name match so
    // the test exercises the sameVendorIdentity check itself, not
    // just the matcher failing to find the row.)
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const br = db.store.get('projects/proj-1/bidRequests/br-1');
      const reassigned = {
        ...br,
        vendors: [
          { linkedUserId: 'ghost-uid-9', email: 'sub@test.local', contactId: 'contact-ghost', vendorName: 'Sub One', bidStatus: 'pending' },
          br.vendors[1],
        ],
      };
      db.store.set('projects/proj-1/bidRequests/br-1', reassigned);
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(
      recordBody({ subContactId: 'contact-1', linkedUserId: 'sub-uid-1', vendorName: 'Sub One', email: 'sub@test.local' }),
      'Bearer tok',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(409);
    expect(out.payload.error).toMatch(/invitation changed/i);
    expect(db.written.size).toBe(0);
    expect(db.updated.size).toBe(0);
    const br = db.store.get('projects/proj-1/bidRequests/br-1') as any;
    expect(br.vendors[0].bidStatus).toBe('pending');
  });

  test('contact-provenance revocation between read and commit stamps the bid disputed, not undisputed (SKY-003 round 12, Fix 5)', async () => {
    // The GC read the request when contact-1 proved Sub One; before
    // the transaction commits, the contact is re-linked to a
    // different sub. The paper bid is still recorded (staff
    // paper-trail) and the row still flips — but the stamp is
    // recomputed from the FRESH contact doc, so the bid is disputed
    // (staff-only until reconciled) instead of undisputed.
    const { db, handler } = setup();
    const origRunTx = (db as any).runTransaction;
    (db as any).runTransaction = async (fn: any) => {
      const c = db.store.get('contacts/contact-1');
      db.store.set('contacts/contact-1', { ...c, linkedUserId: 'sub-uid-2' });
      return origRunTx(fn);
    };
    const { req, res } = makeReqRes(
      recordBody({ subContactId: 'contact-1', linkedUserId: 'sub-uid-1', vendorName: 'Sub One', email: 'sub@test.local' }),
      'Bearer tok',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ownerDisputed).toBe(true);
    const stored = db.written.get('bids/new-bid-id');
    expect(stored.ownerDisputed).toBe(true);
    expect(stored.subUserId).toBe('sub-uid-1');
    const brUpdate = db.updated.get('projects/proj-1/bidRequests/br-1');
    expect(brUpdate.vendors[0].bidStatus).toBe('submitted');
  });
});
