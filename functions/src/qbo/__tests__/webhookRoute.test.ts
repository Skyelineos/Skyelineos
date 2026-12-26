/**
 * QBO staff-route session-cutoff regression tests (SKY-003 round 7, P3).
 *
 * registerQboWebhookRoutes() is mounted BEFORE the global /api auth
 * middleware (so the public Intuit webhook can land), so its three staff
 * routes verify the Firebase ID token locally. The sixth review found
 * that local verification did NOT enforce the emergency session cutoff —
 * a pre-cutoff session could still execute the two write operations
 * (sync-customers, import-customers). The fix enforces the shared
 * isSessionAfterCutoff() helper inside the local staff guard.
 *
 * Tests mount the real module on a fake Express app with a fake
 * Firestore + mocked firebase-admin / customerSync / qboClient — no
 * emulator, no network, no live Firebase, no real QBO calls.
 *
 * What is pinned here:
 *  1. Pre-cutoff, at-cutoff, and missing-auth_time tokens CANNOT execute
 *     either write operation (sync-customers, import-customers) — 401,
 *     and the sync/import function is never called.
 *  2. A post-cutoff staff token CAN execute both (positive control).
 *  3. The read endpoint (GET /api/qbo/customers) is gated the same way.
 *  4. Non-staff post-cutoff tokens still get 403; missing tokens 401
 *     (existing behavior preserved).
 *  5. The public Intuit webhook is untouched: a bad signature still
 *     gets 401, and a correctly signed delivery still gets 200.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import * as crypto from 'crypto';
import { registerQboWebhookRoutes } from '../webhookRoute';

const POST_CUTOFF = 1796582401; // one second after the cutoff
const AT_CUTOFF = 1796582400; // exactly at the cutoff — rejected
const PRE_CUTOFF = 1700000000; // long before the cutoff

// --- firebase-admin mock ---
// verifyIdToken maps a fake bearer token to a decoded token with a
// controllable auth_time, so each test picks the session age it needs.
jest.mock('firebase-admin', () => {
  const verifyIdToken = jest.fn(async (token: string) => {
    switch (token) {
      case 'post-cutoff-token':
        return { uid: 'gc-uid-1', email: 'gc@skyelinehomes.com', auth_time: POST_CUTOFF };
      case 'pre-cutoff-token':
        return { uid: 'gc-uid-1', email: 'gc@skyelinehomes.com', auth_time: PRE_CUTOFF };
      case 'at-cutoff-token':
        return { uid: 'gc-uid-1', email: 'gc@skyelinehomes.com', auth_time: AT_CUTOFF };
      case 'no-auth-time-token':
        return { uid: 'gc-uid-1', email: 'gc@skyelinehomes.com' };
      case 'client-post-cutoff-token':
        return { uid: 'client-uid-1', email: 'client@test.local', auth_time: POST_CUTOFF };
      default:
        throw new Error('Invalid token');
    }
  });
  (globalThis as any).__mockAdmin = { verifyIdToken };
  return {
    auth: () => ({ verifyIdToken }),
    firestore: {
      FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
      Timestamp: { now: () => 'NOW', fromMillis: (ms: number) => ms },
    },
  };
});

jest.mock('../customerSync', () => ({
  syncQboCustomersToProjects: jest.fn(async () => ({ synced: 2, created: 1, updated: 1, errors: [] })),
  upsertQboCustomerAsProject: jest.fn(async () => ({ result: 'created' as const, projectId: 'proj-1' })),
  listQboCustomers: jest.fn(async () => [{ id: 'QBO-1', name: 'Test Customer', alreadyImported: false }]),
  importSelectedQboCustomers: jest.fn(async () => ({ synced: 1, created: 0, updated: 1, errors: [], requested: 1, matched: 1 })),
}));

jest.mock('../qboClient', () => ({
  qboRequest: jest.fn(async () => ({})),
}));

jest.mock('express', () => ({
  __esModule: true,
  default: {
    // The webhook route passes express.raw(...) as route middleware;
    // the fake app below keeps only the final handler, so the raw
    // parser just needs to exist and return a middleware function.
    raw: () => (_req: any, _res: any, next: any) => next(),
  },
}));

function getSyncMock(): jest.Mock {
  return (jest as any).requireMock('../customerSync').syncQboCustomersToProjects;
}
function getImportMock(): jest.Mock {
  return (jest as any).requireMock('../customerSync').importSelectedQboCustomers;
}
function getListMock(): jest.Mock {
  return (jest as any).requireMock('../customerSync').listQboCustomers;
}

type Handler = (req: any, res: any) => Promise<any>;

function makeApp() {
  const routes = new Map<string, Handler>();
  const store = (method: string, path: string, handlers: any[]) => {
    // Keep the LAST function argument: for the webhook route that is
    // the real handler (after the express.raw middleware); for the
    // staff routes there is only one handler.
    const handler = [...handlers].reverse().find((h) => typeof h === 'function');
    routes.set(`${method} ${path}`, handler);
  };
  return {
    routes,
    post: (path: string, ...handlers: any[]) => store('POST', path, handlers),
    get: (path: string, ...handlers: any[]) => store('GET', path, handlers),
  };
}

function makeReqRes(body: any = {}, authHeader?: string, extra: Record<string, any> = {}) {
  const res: any = {
    statusCode: 200,
    payload: undefined,
    headersSent: false,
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
    req: {
      body,
      headers: authHeader ? { authorization: authHeader, ...(extra.headers || {}) } : { ...(extra.headers || {}) },
      ...(extra.rawBody !== undefined ? { rawBody: extra.rawBody } : {}),
    },
    res,
  };
}

/** Minimal fake Firestore: only the users/{uid} role read callerIsStaff does. */
function makeDb() {
  const users: Record<string, any> = {
    'gc-uid-1': { role: 'gc', email: 'gc@skyelinehomes.com' },
    'client-uid-1': { role: 'client', email: 'client@test.local' },
  };
  return {
    collection: (name: string) => ({
      where: () => ({ get: async () => ({ docs: [] }) }),
      doc: (id: string) => ({
        id,
        get: async () => {
          const data = name === 'users' ? users[id] : undefined;
          return { id, exists: data !== undefined, data: () => data };
        },
      }),
    }),
  };
}

function setup() {
  const db = makeDb();
  const app = makeApp();
  registerQboWebhookRoutes(app as any, db as any);
  return {
    db,
    syncHandler: app.routes.get('GET /api/qbo/sync-customers') as Handler,
    importHandler: app.routes.get('POST /api/qbo/import-customers') as Handler,
    customersHandler: app.routes.get('GET /api/qbo/customers') as Handler,
    webhookHandler: app.routes.get('POST /api/qbo/webhook') as Handler,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.QBO_WEBHOOK_VERIFIER_TOKEN;
});

describe('QBO staff routes: session cutoff (SKY-003 round 7, P3)', () => {
  test('pre-cutoff token cannot execute sync-customers (write operation)', async () => {
    const { syncHandler } = setup();
    const { req, res } = makeReqRes({}, 'Bearer pre-cutoff-token');
    await syncHandler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(401);
    expect(getSyncMock()).not.toHaveBeenCalled();
  });

  test('at-cutoff token cannot execute sync-customers (boundary is strictly after)', async () => {
    const { syncHandler } = setup();
    const { req, res } = makeReqRes({}, 'Bearer at-cutoff-token');
    await syncHandler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(getSyncMock()).not.toHaveBeenCalled();
  });

  test('token with no auth_time cannot execute sync-customers (fail closed)', async () => {
    const { syncHandler } = setup();
    const { req, res } = makeReqRes({}, 'Bearer no-auth-time-token');
    await syncHandler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(getSyncMock()).not.toHaveBeenCalled();
  });

  test('post-cutoff staff token CAN execute sync-customers (positive control)', async () => {
    const { syncHandler } = setup();
    const { req, res } = makeReqRes({}, 'Bearer post-cutoff-token');
    await syncHandler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.synced).toBe(2);
    expect(getSyncMock()).toHaveBeenCalledTimes(1);
  });

  test('pre-cutoff token cannot execute import-customers (write operation)', async () => {
    const { importHandler } = setup();
    const { req, res } = makeReqRes({ customerIds: ['QBO-1'] }, 'Bearer pre-cutoff-token');
    await importHandler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(getImportMock()).not.toHaveBeenCalled();
  });

  test('post-cutoff staff token CAN execute import-customers (positive control)', async () => {
    const { importHandler } = setup();
    const { req, res } = makeReqRes({ customerIds: ['QBO-1'] }, 'Bearer post-cutoff-token');
    await importHandler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.synced).toBe(1);
    expect(getImportMock()).toHaveBeenCalledTimes(1);
    expect(getImportMock()).toHaveBeenCalledWith(expect.anything(), ['QBO-1'], null); // Builder2 singleton scope (legacy)
  });

  test('pre-cutoff token cannot list QBO customers either (same guard)', async () => {
    const { customersHandler } = setup();
    const { req, res } = makeReqRes({}, 'Bearer pre-cutoff-token');
    await customersHandler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(getListMock()).not.toHaveBeenCalled();
  });

  test('non-staff post-cutoff token still gets 403 (existing behavior preserved)', async () => {
    const { syncHandler } = setup();
    const { req, res } = makeReqRes({}, 'Bearer client-post-cutoff-token');
    await syncHandler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(getSyncMock()).not.toHaveBeenCalled();
  });

  test('missing token still gets 401', async () => {
    const { syncHandler } = setup();
    const { req, res } = makeReqRes({});
    await syncHandler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(getSyncMock()).not.toHaveBeenCalled();
  });
});

describe('QBO public webhook: HMAC gating untouched (SKY-003 round 7, P3)', () => {
  test('bad signature is rejected with 401', async () => {
    process.env.QBO_WEBHOOK_VERIFIER_TOKEN = 'test-verifier';
    const { webhookHandler } = setup();
    const rawBody = Buffer.from(JSON.stringify({ eventNotifications: [] }), 'utf8');
    const { req, res } = makeReqRes(rawBody, undefined, {
      rawBody,
      headers: { 'intuit-signature': 'bad-signature' },
    });
    await webhookHandler(req, res);
    expect(res._get().statusCode).toBe(401);
  });

  test('missing verifier token is rejected with 401 (config gap, not a silent pass)', async () => {
    const { webhookHandler } = setup();
    const rawBody = Buffer.from(JSON.stringify({ eventNotifications: [] }), 'utf8');
    const { req, res } = makeReqRes(rawBody, undefined, {
      rawBody,
      headers: { 'intuit-signature': 'anything' },
    });
    await webhookHandler(req, res);
    expect(res._get().statusCode).toBe(401);
  });

  test('correctly signed delivery still gets 200 (positive control — the public route still works)', async () => {
    process.env.QBO_WEBHOOK_VERIFIER_TOKEN = 'test-verifier';
    const { webhookHandler } = setup();
    const rawBody = Buffer.from(JSON.stringify({ eventNotifications: [] }), 'utf8');
    const signature = crypto.createHmac('sha256', 'test-verifier').update(rawBody).digest('base64');
    const { req, res } = makeReqRes(rawBody, undefined, {
      rawBody,
      headers: { 'intuit-signature': signature },
    });
    await webhookHandler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
  });
});
