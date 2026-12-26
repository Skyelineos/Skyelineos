/**
 * Production write-suspension tests (SKY-003 round 13, Fix 4 —
 * ChatGPT twelfth review, gate: "finalize enforceable production
 * write suspension").
 *
 * The suspension flag (system/maintenance bidsWriteSuspended) must
 * block EVERY writer class of bids/bidRequests while on, and must
 * not block normal traffic while off:
 *
 *   1. Helper: missing doc → not suspended; field false → not
 *      suspended; field true → suspended; read error → SUSPENDED
 *      (fail closed, with a warning — round 14, Fix 2: a flag-read
 *      error during the migration window must not silently re-open
 *      every API writer).
 *   2. Every POST writer route returns 503 while suspended:
 *      submit, record-manual, send, award, dispatch, delete.
 *   3. The queued-approval path is covered too: approving a
 *      pending award while suspended returns 503 from inside
 *      executeAward (the approve handler calls it directly).
 *   4. While NOT suspended, every route proceeds past the check
 *      (each returns its normal validation error for an empty body
 *      — 400 — proving the flag is not blocking normal traffic).
 *
 * The token endpoint's viewed-flip skip is covered separately in
 * bidTokenEndpoint.test.ts (it needs the full invitation seed).
 * The Firestore rules layer (maintenanceOn()) cannot run here —
 * no Java, no emulator — so it is proven only by CI (see the
 * round-13 report).
 *
 * In-memory fake Firestore + fake Express app; no emulator, no
 * network, no live Firebase.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerSubmitBidRoute } from '../submitBidRoute';
import { registerRecordManualBidRoute } from '../recordManualBidRoute';
import { registerBidRequestRoute } from '../sendBidRequestRoute';
import { registerAwardBidRoute } from '../awardBidRoute';
import { registerBidPackageDispatchRoute } from '../bidPackageDispatchRoute';
import { registerDeleteBidRequestRoute } from '../deleteBidRequestRoute';
import { isBidsWriteSuspended, BIDS_SUSPENDED_MESSAGE } from '../../lib/maintenance';

// --- firebase-admin mock ---
jest.mock('firebase-admin', () => {
  const verifyIdToken = jest.fn(async (_token: string) => ({
    auth_time: 1796582401,
    uid: 'gc-uid-1',
    email: 'gc@skyelinehomes.com',
    email_verified: true,
  }));
  const getUser = jest.fn(async (uid: string) => ({
    uid,
    email: `${uid}@test.local`,
    emailVerified: true,
  }));
  (globalThis as any).__mockAdmin = { verifyIdToken, getUser };
  return {
    auth: () => ({ verifyIdToken, getUser }),
    firestore: {
      FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
      Timestamp: { now: () => 'NOW', fromMillis: (ms: number) => ms, fromDate: (d: Date) => d },
    },
  };
});

jest.mock('../../notifications/fireTrigger', () => ({
  fireTrigger: jest.fn(async () => undefined),
  loadFlowFor: jest.fn(async () => ({ enabled: true, steps: [{ channels: { email: true, sms: false } }] })),
  renderTemplate: jest.fn((tpl: string) => tpl),
}));

jest.mock('../generatePoRoute', () => {
  const generatePo = jest.fn(async () => ({ ok: true }));
  (globalThis as any).__mockGeneratePo = generatePo;
  return { generatePo };
});

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: jest.fn(async () => ({ error: null })) },
  })),
}));

jest.mock('twilio', () => jest.fn(() => ({
  messages: { create: jest.fn(async () => ({})) },
})));

jest.mock('../../notifications/sms', () => ({
  toE164: jest.fn((p: string) => p),
  isSmsOptedOut: jest.fn(async () => false),
}));

type Handler = (req: any, res: any) => Promise<any>;

function makeApp() {
  const routes = new Map<string, Handler>();
  return {
    routes,
    post: (path: string, handler: Handler) => {
      routes.set(path, handler);
    },
    get: (path: string, handler: Handler) => {
      routes.set(path, handler);
    },
  };
}

function makeReqRes(body: any, params: any = {}, authHeader = 'Bearer test-token') {
  let statusCode = 200;
  let payload: any = undefined;
  const res: any = {
    status: (code: number) => {
      statusCode = code;
      return res;
    },
    json: (obj: any) => {
      payload = obj;
      return res;
    },
    _get: () => ({ statusCode, payload }),
  };
  const req: any = {
    headers: { authorization: authHeader },
    body,
    params,
  };
  return { req, res };
}

/** In-memory fake Firestore: path-keyed store. */
function makeDb(seedDocs: Record<string, any> = {}) {
  const store = new Map<string, any>();
  for (const [path, data] of Object.entries(seedDocs)) store.set(path, data);
  const docRef = (path: string) => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return { exists: data !== undefined, data: () => data };
    },
    set: async (data: any) => {
      store.set(path, data);
    },
    update: async (data: any) => {
      store.set(path, { ...(store.get(path) || {}), ...data });
    },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const collectionRef = (path: string) => ({
    doc: (id?: string) => docRef(id ? `${path}/${id}` : `${path}/new-id`),
    where: (_field: string, _op: string, _value: unknown) => ({
      get: async () => ({ docs: [], empty: true }),
    }),
  });
  return {
    store,
    collection: (name: string) => collectionRef(name),
    runTransaction: async (fn: (tx: any) => Promise<any>) => {
      const tx = {
        get: async (ref: any) => ref.get(),
        set: async (ref: any, data: any) => {
          store.set(ref.path, { ...(store.get(ref.path) || {}), ...data });
        },
        update: async (ref: any, data: any) => {
          store.set(ref.path, { ...(store.get(ref.path) || {}), ...data });
        },
      };
      return fn(tx);
    },
    batch: () => ({
      set: () => undefined,
      update: () => undefined,
      delete: () => undefined,
      commit: async () => undefined,
    }),
  };
}

const SEED_USERS: Record<string, any> = {
  'users/gc-uid-1': { role: 'gc' },
  'users/sub-uid-1': { role: 'sub' },
  'users/admin-uid-1': { role: 'admin' },
};

function setIdentity(uid: string, email: string) {
  (globalThis as any).__mockAdmin.verifyIdToken.mockImplementation(async () => ({
    auth_time: 1796582401,
    uid,
    email,
    email_verified: true,
  }));
}

function setup(flagOn: boolean) {
  const seed: Record<string, any> = { ...SEED_USERS };
  if (flagOn) seed['system/maintenance'] = { bidsWriteSuspended: true };
  const app = makeApp();
  const db = makeDb(seed);
  registerSubmitBidRoute(app as any, db as any);
  registerRecordManualBidRoute(app as any, db as any);
  registerBidRequestRoute(app as any, db as any);
  registerAwardBidRoute(app as any, db as any);
  registerBidPackageDispatchRoute(app as any, db as any);
  registerDeleteBidRequestRoute(app as any, db as any);
  return { app, db };
}

beforeEach(() => {
  setIdentity('gc-uid-1', 'gc@skyelinehomes.com');
});

describe('isBidsWriteSuspended helper', () => {
  test('missing doc means NOT suspended', async () => {
    const db = makeDb({});
    expect(await isBidsWriteSuspended(db as any)).toBe(false);
  });

  test('field false means NOT suspended', async () => {
    const db = makeDb({ 'system/maintenance': { bidsWriteSuspended: false } });
    expect(await isBidsWriteSuspended(db as any)).toBe(false);
  });

  test('field true means suspended', async () => {
    const db = makeDb({ 'system/maintenance': { bidsWriteSuspended: true } });
    expect(await isBidsWriteSuspended(db as any)).toBe(true);
  });

  test('a non-boolean field value is NOT suspended (fail-closed shape)', async () => {
    const db = makeDb({ 'system/maintenance': { bidsWriteSuspended: 'yes' } });
    expect(await isBidsWriteSuspended(db as any)).toBe(false);
  });

  test('a read error fails CLOSED with a warning (SKY-003 round 14, Fix 2)', async () => {
    const warns: string[] = [];
    const spy = jest.spyOn(console, 'warn').mockImplementation((...args: any[]) => {
      warns.push(args.map(String).join(' '));
    });
    try {
      const throwingDb = {
        collection: () => ({
          doc: () => ({
            get: async () => {
              throw new Error('Firestore unavailable');
            },
          }),
        }),
      };
      expect(await isBidsWriteSuspended(throwingDb as any)).toBe(true);
      expect(warns.some((w) => w.includes('[maintenance]'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('writer routes while suspended', () => {
  // Each route's suspension check sits after its role gate, so the
  // caller must pass the gate first (sub for submit, staff for the
  // rest) — then the 503 fires before any validation or write.
  const cases: Array<{ path: string; uid: string; email: string }> = [
    { path: '/api/bids/submit', uid: 'sub-uid-1', email: 'sub@test.local' },
    { path: '/api/bids/record-manual', uid: 'gc-uid-1', email: 'gc@skyelinehomes.com' },
    { path: '/api/bid-requests/send', uid: 'gc-uid-1', email: 'gc@skyelinehomes.com' },
    { path: '/api/bids/award', uid: 'gc-uid-1', email: 'gc@skyelinehomes.com' },
    { path: '/api/bid-packages/dispatch', uid: 'gc-uid-1', email: 'gc@skyelinehomes.com' },
    { path: '/api/bid-requests/delete', uid: 'gc-uid-1', email: 'gc@skyelinehomes.com' },
  ];

  for (const c of cases) {
    test(`${c.path} returns 503 while suspended`, async () => {
      setIdentity(c.uid, c.email);
      const { app } = setup(true);
      const handler = app.routes.get(c.path) as Handler;
      const { req, res } = makeReqRes({});
      await handler(req, res);
      const out = res._get();
      expect(out.statusCode).toBe(503);
      expect(out.payload.error).toBe(BIDS_SUSPENDED_MESSAGE);
    });

    test(`${c.path} proceeds past the check while NOT suspended`, async () => {
      setIdentity(c.uid, c.email);
      const { app } = setup(false);
      const handler = app.routes.get(c.path) as Handler;
      // Empty body: each route's own validation rejects it (400) —
      // that proves the request got PAST the suspension check.
      const { req, res } = makeReqRes({});
      await handler(req, res);
      expect(res._get().statusCode).toBe(400);
    });
  }

  test('approving a queued award returns 503 while suspended (executeAward check)', async () => {
    setIdentity('admin-uid-1', 'admin@skyelinehomes.com');
    const { app, db } = setup(true);
    db.store.set('pendingSubAssignments/req-1', {
      status: 'pending',
      bidId: 'bid-1',
      projectId: 'proj-1',
    });
    const handler = app.routes.get('/api/pending-sub-assignments/:id/approve') as Handler;
    const { req, res } = makeReqRes({}, { id: 'req-1' });
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(503);
    expect(out.payload.error).toBe(BIDS_SUSPENDED_MESSAGE);
    // The request stays pending — the approval did not execute.
    expect((db.store.get('pendingSubAssignments/req-1') as any).status).toBe('pending');
  });

  test('approving a queued award proceeds past the check while NOT suspended', async () => {
    setIdentity('admin-uid-1', 'admin@skyelinehomes.com');
    const { app, db } = setup(false);
    db.store.set('pendingSubAssignments/req-1', {
      status: 'pending',
      bidId: 'bid-1',
      projectId: 'proj-1',
    });
    const handler = app.routes.get('/api/pending-sub-assignments/:id/approve') as Handler;
    const { req, res } = makeReqRes({}, { id: 'req-1' });
    await handler(req, res);
    // No bid exists, so executeAward 404s — that proves the request
    // got PAST the suspension check (not a 503).
    expect(res._get().statusCode).toBe(404);
  });
});
