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
 *
 * The direct-Firestore write path is covered separately by the emulator
 * rules test (client/src/components/bidding/__tests__/bidsRules.test.tsx),
 * which exercises the real firestore.rules. The award route
 * (executeAward) has no regression test yet — SKY-006 follow-up.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerSubmitBidRoute } from '../submitBidRoute';

// --- firebase-admin mock ---
// The factory defines everything inline (jest.mock factories are hoisted,
// so no out-of-scope references). The verifyIdToken mock is stashed on
// globalThis so individual tests can change the authenticated identity.
jest.mock('firebase-admin', () => {
  const verifyIdToken = jest.fn(async (_token: string) => ({
    uid: 'sub-uid-1',
    email: 'sub@test.local',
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
function makeDb(seedBidRequest: any | null) {
  const store = new Map<string, any>();
  if (seedBidRequest) store.set('projects/proj-1/bidRequests/br-1', seedBidRequest);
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

const baseBid = {
  trade: 'Electrical',
  subContactId: 'contact-1',
  subId: 'sub-uid-1',
  subName: 'Test Sub',
  subEmail: 'sub@test.local',
  bidMode: 'pdfQuote',
  totalAmount: 12500,
  notes: 'Test bid',
  status: 'received',
  submittedViaPortal: true,
  visibleToClient: false,
};

function setup(seed: any | null = seedBidRequest) {
  const app = makeApp();
  const db = makeDb(seed);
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
      uid: 'sub-uid-1',
      email: 'sub@test.local',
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
    const brUpdate = db.updated.get('projects/proj-1/bidRequests/br-1');
    expect(brUpdate.vendors[0].bidStatus).toBe('submitted');
    expect(brUpdate.vendors[0].bidResponseId).toBe('new-bid-id');
  });

  test('staff submission on a sub behalf works (documented paper-trail path)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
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
});
