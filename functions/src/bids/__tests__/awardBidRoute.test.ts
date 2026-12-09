/**
 * Award-endpoint security regression tests (SKY-003 round 4, P0-4).
 *
 * Tests POST /api/bids/award (functions/src/bids/awardBidRoute.ts) with a
 * fake Express app and an in-memory fake Firestore — no emulator, no
 * network, no live Firebase. firebase-admin, fireTrigger, and generatePo
 * are mocked; the estimate reconciliation, budget sync, and PO generation
 * are exercised only as far as their (mocked/empty) collaborators allow.
 *
 * What is pinned here (each test fails if the guard regresses):
 *  1. The D-016 compliance check inspects the ACTUAL awarded vendor —
 *     not submittedByUid. For a GC-recorded paper bid submittedByUid is
 *     the GC: the old resolution order tried it first, so a compliant GC
 *     could award a non-compliant sub (or be blocked on the GC's own
 *     paperwork). Now the order is subUserId → subId → contact link →
 *     submittedByUid-only-if-a-sub.
 *  2. A complianceVerifiedAt stamp sitting on the bid doc does not pass
 *     the gate — the endpoint re-checks the vendor's user doc, so a
 *     fabricated stamp is inert here.
 *  3. The awarded vendor must actually BE a sub (role guard): a bid
 *     whose owner is a client/designer/GC — craftable under the old
 *     direct-write hole — cannot be awarded on their paperwork.
 *  4. Unauthorized awards: only gc/admin award directly; a PM's award
 *     queues an approval request; clients, designers, and subs get 403;
 *     no token gets 401.
 *  6. (SKY-003 round 5, Finding 8) Award resolution is fail-closed on
 *     disagreement: a bid whose populated ownership fields resolve to
 *     DIFFERENT users (compliant A in subUserId, non-compliant B in
 *     subId/contact) is NOT awarded on whichever profile happens to be
 *     compliant — it fails with a reconcile message. A subUserId naming
 *     a missing user doc does NOT silently fall back to subId/contact.
 *     And the vendor must be on the bid request's invitation (when the
 *     request carries a vendors array) — a vendor not invited fails.
 *
 * The direct-Firestore award restriction (round 3) is covered by the
 * emulator rules test (client/src/components/bidding/__tests__/
 * bidsRules.test.tsx). The PM approve/deny endpoints share executeAward,
 * so the vendor-resolution fix flows through them; they have no
 * dedicated tests here yet — SKY-006 follow-up.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerAwardBidRoute } from '../awardBidRoute';

// --- firebase-admin mock ---
// Same pattern as submitBidRoute.test.ts: the verifyIdToken mock is stashed
// on globalThis so individual tests can change the authenticated identity.
jest.mock('firebase-admin', () => {
  const verifyIdToken = jest.fn(async (_token: string) => ({
    uid: 'gc-uid-1',
    email: 'gc@skyelinehomes.com',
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

jest.mock('../generatePoRoute', () => ({
  generatePo: jest.fn(async () => ({ ok: true })),
}));

function getVerifyMock(): jest.Mock {
  return (globalThis as any).__mockAdmin.verifyIdToken;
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

function makeReqRes(body: any, authHeader?: string) {
  const res: any = {
    statusCode: 200,
    payload: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: any) {
      this.payload = payload;
      return this;
    },
  };
  res._get = () => ({ statusCode: res.statusCode, payload: res.payload });
  return {
    req: { body, headers: authHeader ? { authorization: authHeader } : {}, params: {} },
    res,
  };
}

/** In-memory fake Firestore: path-keyed store + batch capture + chainable queries. */
function makeDb(seedDocs: Record<string, any> = {}) {
  const store = new Map<string, any>();
  for (const [path, data] of Object.entries(seedDocs)) store.set(path, data);
  const sets = new Map<string, any>();
  const updates = new Map<string, any>();

  const docRef = (path: string) => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      // Real Firestore snapshots carry .id — executeAward returns
      // check.resolvedUid, which is userSnap.id.
      return { id: path.split('/').pop() as string, exists: data !== undefined, data: () => data };
    },
    set: async (data: any, _opts?: any) => {
      const merged = { ...(store.get(path) || {}), ...data };
      store.set(path, merged);
      sets.set(path, data);
    },
    update: async (data: any) => {
      const merged = { ...(store.get(path) || {}), ...data };
      store.set(path, merged);
      updates.set(path, data);
    },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });

  const collectionRef = (path: string) => ({
    doc: (id?: string) => docRef(id ? `${path}/${id}` : `${path}/new-doc-id`),
    add: async (data: any) => {
      const id = 'new-req-id';
      store.set(`${path}/${id}`, data);
      return { id };
    },
    // Chainable where/limit/get: the award route uses
    // .where().where().limit(1).get() for the estimate and dupe checks.
    where: (field: string, _op: string, value: unknown) => {
      const conditions: [string, unknown][] = [[field, value]];
      const query: any = {
        where: (f: string, _o: string, v: unknown) => {
          conditions.push([f, v]);
          return query;
        },
        limit: (_n: number) => query,
        get: async () => {
          const docs: { id: string; data: () => any; ref: any }[] = [];
          for (const [key, data] of store.entries()) {
            if (!key.startsWith(`${path}/`) || key.slice(path.length + 1).includes('/')) continue;
            if (conditions.every(([f, v]) => (data as any)?.[f] === v)) {
              docs.push({ id: key.slice(path.length + 1), data: () => data, ref: docRef(key) });
            }
          }
          return { docs, empty: docs.length === 0 };
        },
      };
      return query;
    },
  });

  return {
    store,
    sets,
    updates,
    collection: (name: string) => collectionRef(name),
    batch: () => {
      const staged: { ref: any; data: any }[] = [];
      return {
        update: (ref: any, data: any) => {
          staged.push({ ref, data });
        },
        commit: async () => {
          for (const { ref, data } of staged) {
            const merged = { ...(store.get(ref.path) || {}), ...data };
            store.set(ref.path, merged);
            updates.set(ref.path, data);
          }
        },
      };
    },
  };
}

// --- Seeds ---
// The GC is deliberately FULLY compliant — that is the trap for the old
// resolution order: if compliance were checked against submittedByUid,
// a GC-recorded paper bid for a non-compliant vendor would award.
const compliantGc = {
  role: 'gc',
  email: 'gc@skyelinehomes.com',
  w9Filed: true,
  insuranceCurrent: true,
  agreementSigned: true,
  contractorLicenseNumber: 'GC-LIC-1',
};
const compliantSub = {
  role: 'sub',
  email: 'sub@test.local',
  w9Filed: true,
  insuranceCurrent: true,
  agreementSigned: true,
  contractorLicenseNumber: 'SUB-LIC-1',
};
const nonCompliantSub = {
  role: 'sub',
  email: 'other@test.local',
  w9Filed: false,
  insuranceCurrent: true,
  agreementSigned: false,
  contractorLicenseNumber: '',
};

const defaultSeedDocs: Record<string, any> = {
  'users/gc-uid-1': compliantGc,
  'users/sub-uid-1': compliantSub,
  'users/sub-uid-2': nonCompliantSub,
  'users/client-uid-1': { role: 'client', email: 'client@test.local' },
  'users/designer-uid-1': { role: 'designer', email: 'designer@test.local' },
  'users/pm-uid-1': { role: 'projectManager', email: 'pm@test.local' },
  'contacts/contact-1': { linkedUserId: 'sub-uid-1', linkedVia: 'verified_email', email: 'sub@test.local' },
  'contacts/contact-2': { linkedUserId: 'sub-uid-2', linkedVia: 'verified_email', email: 'other@test.local' },
  // Portal bid, compliant vendor, submitted by the sub themselves.
  'bids/bid-1': {
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: 'contact-1',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
  },
  // GC-recorded paper bid (manual modal shape: no subId), vendor is
  // NON-compliant while the GC recorder IS compliant.
  'bids/bid-paper-bad': {
    subUserId: 'sub-uid-2',
    subContactId: 'contact-2',
    submittedByUid: 'gc-uid-1',
    status: 'pending_review',
    totalAmount: 9000,
    trade: 'Plumbing',
    projectName: 'Test Project',
    subName: 'Sub Two',
  },
  // GC-recorded paper bid, vendor IS compliant.
  'bids/bid-paper-good': {
    subUserId: 'sub-uid-1',
    subContactId: 'contact-1',
    submittedByUid: 'gc-uid-1',
    status: 'pending_review',
    totalAmount: 7000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
  },
  // Non-compliant vendor's bid with a compliance stamp already on it.
  'bids/bid-fabricated': {
    subUserId: 'sub-uid-2',
    subId: 'sub-uid-2',
    subContactId: 'contact-2',
    submittedByUid: 'sub-uid-2',
    status: 'received',
    complianceVerifiedAt: '2026-01-01T00:00:00Z',
    totalAmount: 4000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub Two',
  },
  'bids/bid-awarded': {
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-1',
    subContactId: 'contact-1',
    submittedByUid: 'sub-uid-1',
    status: 'awarded',
    totalAmount: 5000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
  },
  // Crafted under the old direct-write hole: the bid's owner is a client.
  // (SKY-003 round 5: the ownership is CONSISTENT — subId agrees with
  // subUserId and there is no contact link — so the failure comes from
  // the vendor-role guard, not from a conflict. A disagreeing contact
  // link is pinned by the bid-conflict test below.)
  'bids/bid-client-owner': {
    subUserId: 'client-uid-1',
    subId: 'client-uid-1',
    subContactId: '',
    submittedByUid: 'client-uid-1',
    status: 'received',
    totalAmount: 3000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Not A Sub',
  },
  // No subUserId on the bid at all — resolution must fall through to the
  // contact link (sub-uid-2, non-compliant).
  'bids/bid-contact-only': {
    subUserId: '',
    subContactId: 'contact-2',
    submittedByUid: 'gc-uid-1',
    status: 'pending_review',
    totalAmount: 6000,
    trade: 'Plumbing',
    projectName: 'Test Project',
    subName: 'Sub Two',
  },
  // (SKY-003 round 5, Finding 8) Compliant A in subUserId, non-compliant
  // B in subId AND the contact link. The old resolver fell back to
  // whichever profile resolved and the compliance check inspected A —
  // so this bid could be awarded on A's paperwork while the money went
  // to B. Now the disagreement fails closed.
  'bids/bid-conflict': {
    subUserId: 'sub-uid-1',
    subId: 'sub-uid-2',
    subContactId: 'contact-2',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 8000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
  },
  // (SKY-003 round 5, Finding 8) subUserId names a user doc that does
  // not exist; the other fields name the compliant sub-uid-1. The old
  // resolver silently fell back to subId and awarded. Now the missing
  // authoritative owner fails closed.
  'bids/bid-ghost-owner': {
    subUserId: 'ghost-uid-9',
    subId: 'sub-uid-1',
    subContactId: 'contact-1',
    submittedByUid: 'sub-uid-1',
    status: 'received',
    totalAmount: 8000,
    trade: 'Electrical',
    projectName: 'Test Project',
    subName: 'Sub One',
  },
  'projects/proj-1/bidRequests/br-1': {
    status: 'pending',
    trade: 'Electrical',
    vendors: [
      { linkedUserId: 'sub-uid-1', email: 'sub@test.local', contactId: 'contact-1' },
      { linkedUserId: 'sub-uid-2', email: 'other@test.local', contactId: 'contact-2' },
    ],
  },
};

function setup(seedDocs: Record<string, any> = defaultSeedDocs) {
  const db = makeDb(seedDocs);
  const app = makeApp();
  registerAwardBidRoute(app as any, db as any);
  return { db, handler: app.routes.get('/api/bids/award') as Handler };
}

function awardBody(bidId: string) {
  return { bidId, projectId: 'proj-1', bidRequestId: 'br-1' };
}

beforeEach(() => {
  jest.clearAllMocks();
  getVerifyMock().mockImplementation(async (_token: string) => ({
    uid: 'gc-uid-1',
    email: 'gc@skyelinehomes.com',
  }));
});

describe('POST /api/bids/award', () => {
  test('GC awards a compliant portal bid (legitimate flow)', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    expect(out.payload.awardedSubUid).toBe('sub-uid-1');
    const bid = db.store.get('bids/bid-1');
    expect(bid.status).toBe('awarded');
    expect(bid.awardedByUserId).toBe('gc-uid-1');
    expect(bid.complianceVerifiedAt).toBe('SERVER_TIMESTAMP');
    const br = db.store.get('projects/proj-1/bidRequests/br-1');
    expect(br.status).toBe('awarded');
    expect(br.awardedBidId).toBe('bid-1');
  });

  test('GC-recorded paper bid checks the VENDOR, not the GC (SKY-003 round 4, P0-4)', async () => {
    // The recorder (GC) is fully compliant; the vendor (sub-uid-2) is
    // missing W-9 and agreement. Under the old resolution order
    // (submittedByUid first) this awarded with 200. Now it must 400
    // with the VENDOR's missing items.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-paper-bad'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining(['W-9 tax form', 'Signed Subcontractor Agreement']),
    );
    expect(db.store.get('bids/bid-paper-bad').status).toBe('pending_review');
  });

  test('GC-recorded paper bid with a compliant vendor awards (legitimate staff-recorded bid)', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-paper-good'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.awardedSubUid).toBe('sub-uid-1');
    const bid = db.store.get('bids/bid-paper-good');
    expect(bid.status).toBe('awarded');
    // The GC recorded it, the VENDOR owns it.
    expect(bid.awardedByUserId).toBe('gc-uid-1');
  });

  test('a complianceVerifiedAt stamp on the bid does not pass the gate (fabricated compliance)', async () => {
    // The bid already carries a stamp, but the vendor's user doc is
    // non-compliant. The endpoint re-checks the doc, so the stamp is inert.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-fabricated'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(expect.arrayContaining(['W-9 tax form']));
    expect(db.store.get('bids/bid-fabricated').status).toBe('received');
  });

  test('client, designer, and sub cannot award (403)', async () => {
    for (const [uid, email] of [
      ['client-uid-1', 'client@test.local'],
      ['designer-uid-1', 'designer@test.local'],
      ['sub-uid-1', 'sub@test.local'],
    ] as const) {
getVerifyMock().mockImplementation(async (_token: string) => ({ uid, email }));
      const { db, handler } = setup();
      const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
      await handler(req, res);
      expect(res._get().statusCode).toBe(403);
      expect(db.store.get('bids/bid-1').status).toBe('received');
    }
  });

  test('missing auth header -> 401', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-1'));
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(db.store.get('bids/bid-1').status).toBe('received');
  });

  test('PM award queues an approval request instead of awarding', async () => {
getVerifyMock().mockImplementation(async (_token: string) => ({
      uid: 'pm-uid-1',
      email: 'pm@test.local',
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.pendingApproval).toBe(true);
    expect(out.payload.requestId).toBe('new-req-id');
    expect(db.store.get('bids/bid-1').status).toBe('received');
    const queued = db.store.get('pendingSubAssignments/new-req-id');
    expect(queued.bidId).toBe('bid-1');
    expect(queued.status).toBe('pending');
  });

  test('bid whose owner is not a sub cannot be awarded (vendor-role guard)', async () => {
    // subUserId names a client; the contact link points at a compliant
    // sub. The authoritative owner must win: the award fails because
    // the OWNER is not a registered subcontractor.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-client-owner'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Sub portal account (the awarded vendor is not registered as a subcontractor)',
      ]),
    );
    expect(db.store.get('bids/bid-client-owner').status).toBe('received');
  });

  test('already-awarded bid -> 409', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-awarded'), 'Bearer x');
    await handler(req, res);
    expect(res._get().statusCode).toBe(409);
    expect(db.store.get('bids/bid-awarded').status).toBe('awarded');
  });

  test('unknown bid -> 404', async () => {
    const { handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-missing'), 'Bearer x');
    await handler(req, res);
    expect(res._get().statusCode).toBe(404);
  });

  test('contact-link fallback still resolves the vendor when subUserId is empty', async () => {
    // Old paper bid with no subUserId: resolution falls through to the
    // contact link → sub-uid-2, non-compliant → 400 with their gaps.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-contact-only'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(expect.arrayContaining(['W-9 tax form']));
    expect(db.store.get('bids/bid-contact-only').status).toBe('pending_review');
  });

  test('conflicting ownership fields fail closed: compliant A vs non-compliant B is NOT awarded (SKY-003 round 5, Finding 8)', async () => {
    // subUserId names compliant sub-uid-1; subId AND the contact link
    // name non-compliant sub-uid-2. The endpoint must not award using
    // whichever profile happens to be compliant — it fails with a
    // reconcile message and the bid stays unawarded.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-conflict'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid ownership conflict (the bid names different subcontractors — reconcile before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-conflict').status).toBe('received');
  });

  test('subUserId naming a missing user doc fails closed — no silent fallback to subId (SKY-003 round 5, Finding 8)', async () => {
    // subUserId is a ghost uid; subId/contact name the compliant
    // sub-uid-1. The old resolver fell back to subId and awarded. Now
    // the missing authoritative owner blocks the award.
    const { db, handler } = setup();
    const { req, res } = makeReqRes(awardBody('bid-ghost-owner'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Sub portal account (bid owner record not found — reconcile the bid before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-ghost-owner').status).toBe('received');
  });

  test('vendor not on the bid invitation cannot be awarded (SKY-003 round 5, Finding 8)', async () => {
    // The bid request's vendors array names only sub-uid-2; the bid's
    // vendor is compliant sub-uid-1. The invitation check blocks the
    // award even though the vendor is fully compliant.
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'projects/proj-1/bidRequests/br-1': {
        status: 'pending',
        trade: 'Electrical',
        vendors: [{ linkedUserId: 'sub-uid-2', email: 'other@test.local', contactId: 'contact-2' }],
      },
    });
    const { req, res } = makeReqRes(awardBody('bid-1'), 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid invitation (the awarded vendor is not on this bid invitation — check the invitation before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-1').status).toBe('received');
  });

  test('caller bidRequestId disagreeing with the bid is rejected — the bid own request is authoritative (SKY-003 round-5 follow-up)', async () => {
    // Claude's round-5 verification proof: awarding bid-1 (whose own
    // request br-1 invites only sub-uid-2) while passing bidRequestId
    // 'br-2' (which invites sub-uid-1) returned 200 and marked br-2
    // awarded. The bid's own bidRequestId is now authoritative — a
    // mismatch fails, and neither request is marked awarded.
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'bids/bid-1': {
        ...defaultSeedDocs['bids/bid-1'],
        bidRequestId: 'br-1',
      },
      'projects/proj-1/bidRequests/br-1': {
        status: 'pending',
        trade: 'Electrical',
        vendors: [{ linkedUserId: 'sub-uid-2', email: 'other@test.local', contactId: 'contact-2' }],
      },
      'projects/proj-1/bidRequests/br-2': {
        status: 'pending',
        trade: 'Electrical',
        vendors: [{ linkedUserId: 'sub-uid-1', email: 'sub@test.local', contactId: 'contact-1' }],
      },
    });
    const { req, res } = makeReqRes({ bidId: 'bid-1', projectId: 'proj-1', bidRequestId: 'br-2' }, 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.error).toMatch(/mismatch/i);
    expect(db.store.get('bids/bid-1').status).toBe('received');
    expect(db.store.get('projects/proj-1/bidRequests/br-2').status).toBe('pending');
    expect(db.store.get('projects/proj-1/bidRequests/br-1').status).toBe('pending');
  });

  test('invitation check still runs when the caller omits bidRequestId — the bid own request is used (SKY-003 round-5 follow-up)', async () => {
    // Same br-1 (the bid's vendor is not invited), but the caller
    // passes no bidRequestId at all. The old code skipped the check
    // entirely; the bid's own bidRequestId now drives it.
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'bids/bid-1': {
        ...defaultSeedDocs['bids/bid-1'],
        bidRequestId: 'br-1',
      },
      'projects/proj-1/bidRequests/br-1': {
        status: 'pending',
        trade: 'Electrical',
        vendors: [{ linkedUserId: 'sub-uid-2', email: 'other@test.local', contactId: 'contact-2' }],
      },
    });
    const { req, res } = makeReqRes({ bidId: 'bid-1', projectId: 'proj-1' }, 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(400);
    expect(out.payload.missingItems).toEqual(
      expect.arrayContaining([
        'Bid invitation (the awarded vendor is not on this bid invitation — check the invitation before awarding)',
      ]),
    );
    expect(db.store.get('bids/bid-1').status).toBe('received');
  });
});
