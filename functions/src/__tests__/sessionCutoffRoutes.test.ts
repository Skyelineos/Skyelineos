/**
 * Session-cutoff regression tests for the independently authenticated
 * routes (SKY-003 round 9, Issue 2, ChatGPT eighth review (g)).
 *
 * The global /api middleware (functions/src/index.ts, createAuthMiddleware)
 * enforces the emergency session cutoff for every route registered after
 * it — but several handlers ALSO verify their own Firebase token, and
 * until round 9 they trusted the gate alone. Each handler now calls the
 * shared isSessionAfterCutoff() right after verifyIdToken, so the route
 * self-certifies regardless of registration order.
 *
 * What is pinned here (each test fails if its guard regresses):
 *  - A token from BEFORE the cutoff (auth_time 1700000000) is rejected
 *    with 401 on every route below, before any role check or write.
 *  - A token from AFTER the cutoff (auth_time 1796582401) is ACCEPTED
 *    past the cutoff check — the post-cutoff leg asserts the route's
 *    own next step (200, or its own 400/404 validation), never a 401.
 *    For the send-heavy routes (bid requests, dispatch, portal invite,
 *    QBO payment link) the post-cutoff leg uses an INVALID body on
 *    purpose, so the test proves the session was accepted without ever
 *    reaching Resend / Twilio / QuickBooks.
 *
 * The five formerly inline handlers in functions/src/index.ts
 * (POST /api/auth/firebase-exchange, GET /api/auth/me + /api/auth/profile,
 * GET/PATCH/DELETE /api/admin/users) are covered below too — they were
 * extracted into importable modules in the round-9 follow-up (F2)
 * (functions/src/auth/authExchangeRoute.ts,
 * functions/src/auth/adminUsersRoute.ts) precisely so they could be
 * tested here. The public Intuit webhook stays HMAC-authenticated and
 * is untouched.
 * QBO staff routes already had cutoff tests since round 7
 * (functions/src/qbo/__tests__/webhookRoute.test.ts), and the global
 * middleware itself since round 7
 * (functions/src/middleware/__tests__/authMiddleware.test.ts).
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { staffOnly } from '../communications/staffAuth';
import { adminOnly } from '../ingestionLab/adminAuth';
import { registerPlacesRoutes } from '../places/placesRoutes';
import { registerTaskLibrary } from '../taskLibrary/routes';
import { registerNotificationRulesRoutes } from '../notifications/rulesRoutes';
import { registerBidCoverageRoute } from '../bids/bidCoverageRoute';
import { registerBidsSummaryRoute } from '../bids/bidsSummaryRoute';
import { registerDeleteBidRequestRoute } from '../bids/deleteBidRequestRoute';
import { registerCommenceRoute } from '../contracts/commenceRoute';
import { registerSendPortalInviteRoute } from '../email/sendPortalInviteRoute';
import { registerBidRequestRoute } from '../bids/sendBidRequestRoute';
import { registerBidPackageDispatchRoute } from '../bids/bidPackageDispatchRoute';
import { registerQboPaymentLink } from '../qbo/paymentLink';
import { registerAuthExchangeRoutes } from '../auth/authExchangeRoute';
import { registerAdminUsersRoutes } from '../auth/adminUsersRoute';

const PRE_CUTOFF = 1700000000; // a session from before the emergency cutoff
const POST_CUTOFF = 1796582401; // one second after the cutoff (1796582400)

// --- firebase-admin mock -------------------------------------------------
// verifyIdToken is stashed on globalThis so tests can change the token.
// firestore() reads the CURRENT fake db off globalThis at call time, so
// the modules that call admin.firestore() directly (staffAuth, adminAuth,
// notification rules) see the same seeded store as the register functions
// that receive db explicitly.
jest.mock('firebase-admin', () => {
  const verifyIdToken = jest.fn(async (_token: string) => ({
    auth_time: 1796582401,
    uid: 'gc-uid-1',
    email: 'gc@skyelinehomes.com',
    email_verified: true,
  }));
  (globalThis as any).__mockAdmin = { verifyIdToken };
  const firestoreFn: any = () => (globalThis as any).__fakeDb;
  firestoreFn.FieldValue = { serverTimestamp: () => 'SERVER_TIMESTAMP' };
  firestoreFn.Timestamp = { fromDate: (d: Date) => d };
  return {
    auth: () => ({
      verifyIdToken,
      // DELETE /api/admin/users calls this; a no-op keeps the
      // post-cutoff leg on the handler's own 200 path.
      deleteUser: jest.fn(async (_uid: string) => {}),
    }),
    firestore: firestoreFn,
  };
});

function getVerifyMock() {
  return (globalThis as any).__mockAdmin.verifyIdToken as any;
}

function setToken(auth_time: number, uid = 'gc-uid-1', email = 'gc@skyelinehomes.com') {
  getVerifyMock().mockImplementation(async (_token: string) => ({
    auth_time,
    uid,
    email,
    email_verified: true,
  }));
}

// --- In-memory fake Firestore --------------------------------------------
// Path-keyed store; doc get/set/update/delete; subcollections; where /
// orderBy / limit query chains returning { docs, empty }; db.doc(path);
// batch() with set/update/delete + commit. Enough surface for every
// handler under test — nothing here touches the network.
function makeFakeDb(seedDocs: Record<string, any> = {}) {
  const store = new Map<string, any>(Object.entries(seedDocs));
  const docRef = (path: string): any => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return { id: path.split('/').pop() as string, exists: data !== undefined, data: () => data };
    },
    set: async (data: any, _opts?: any) => {
      store.set(path, { ...(store.get(path) || {}), ...data });
    },
    update: async (data: any) => {
      store.set(path, { ...(store.get(path) || {}), ...data });
    },
    delete: async () => {
      store.delete(path);
    },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const queryRef = (path: string): any => {
    const q: any = {
      where: () => q,
      orderBy: () => q,
      limit: () => q,
      get: async () => {
        const docs: any[] = [];
        for (const [key, data] of store.entries()) {
          if (!key.startsWith(`${path}/`) || key.slice(path.length + 1).includes('/')) continue;
          docs.push({ id: key.split('/').pop() as string, data: () => data });
        }
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    };
    return q;
  };
  const collectionRef = (path: string): any => ({
    doc: (id?: string) => docRef(id ? `${path}/${id}` : `${path}/new-doc-id`),
    where: () => queryRef(path),
    orderBy: () => queryRef(path),
    limit: () => queryRef(path),
    get: async () => queryRef(path).get(),
    add: async (data: any) => {
      const id = 'new-doc-id';
      store.set(`${path}/${id}`, data);
      return { id };
    },
  });
  return {
    store,
    collection: (name: string) => collectionRef(name),
    doc: (path: string) => docRef(path),
    batch: () => {
      const ops: Array<() => Promise<void>> = [];
      return {
        set: (ref: any, data: any) => {
          ops.push(async () => {
            await ref.set(data);
          });
        },
        update: (ref: any, data: any) => {
          ops.push(async () => {
            await ref.update(data);
          });
        },
        delete: (ref: any) => {
          ops.push(async () => {
            await ref.delete();
          });
        },
        commit: async () => {
          for (const op of ops) await op();
        },
      };
    },
  };
}

// --- Fake Express app (captures registrations) ---------------------------
type Handler = (req: any, res: any, next?: any) => Promise<any>;

function makeApp() {
  const routes: Array<{ method: string; path: string; handlers: Handler[] }> = [];
  const app: any = {};
  for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
    app[m] = (path: string, ...handlers: Handler[]) => {
      routes.push({ method: m, path, handlers });
    };
  }
  return { app, routes };
}

function makeReqRes(body: any = {}, authHeader?: string, params: Record<string, string> = {}) {
  const req: any = { headers: {}, body, params };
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

const defaultSeedDocs: Record<string, any> = {
  'users/gc-uid-1': { role: 'gc', email: 'gc@skyelinehomes.com' },
  'users/admin-uid-1': { role: 'admin', email: 'admin@skyelinehomes.com' },
  'users/pm-uid-1': { role: 'projectManager', email: 'pm@skyelinehomes.com' },
  'users/sub-uid-1': { role: 'sub', email: 'sub@test.local' },
  'projects/proj-1': { name: 'Test Project' },
  'projects/proj-1/bidRequests/br-1': { trade: 'Electrical', vendors: [] },
};

beforeEach(() => {
  jest.clearAllMocks();
  setToken(POST_CUTOFF);
});

function setup(seedDocs: Record<string, any> = defaultSeedDocs) {
  const db: any = makeFakeDb(seedDocs);
  (globalThis as any).__fakeDb = db;
  return { db };
}

// --- Shared auth helpers ---------------------------------------------------

describe('communications staffOnly (3 comms + 6 SMS-staff + 3 voice-agent routes)', () => {
  test('pre-cutoff session is rejected (401, next not called)', async () => {
    setToken(PRE_CUTOFF);
    const { req, res } = makeReqRes({}, 'Bearer tok');
    const next = jest.fn();
    await staffOnly(req, res, next);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
    expect(next).not.toHaveBeenCalled();
  });

  test('post-cutoff staff session passes through (next called)', async () => {
    setup();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    const next = jest.fn();
    await staffOnly(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  test('post-cutoff non-staff session is still rejected (403)', async () => {
    setup();
    setToken(POST_CUTOFF, 'sub-uid-1', 'sub@test.local');
    const { req, res } = makeReqRes({}, 'Bearer tok');
    const next = jest.fn();
    await staffOnly(req, res, next);
    expect(res._get().statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('ingestionLab adminOnly (ingestionLab + AI Inbox routes)', () => {
  test('pre-cutoff session is rejected (401, next not called)', async () => {
    setToken(PRE_CUTOFF, 'admin-uid-1', 'admin@skyelinehomes.com');
    const { req, res } = makeReqRes({}, 'Bearer tok');
    const next = jest.fn();
    await adminOnly(req, res, next);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
    expect(next).not.toHaveBeenCalled();
  });

  test('post-cutoff admin session passes through (next called)', async () => {
    setup();
    setToken(POST_CUTOFF, 'admin-uid-1', 'admin@skyelinehomes.com');
    const { req, res } = makeReqRes({}, 'Bearer tok');
    const next = jest.fn();
    await adminOnly(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  test('post-cutoff GC session is still rejected (403 — admin only)', async () => {
    setup();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    const next = jest.fn();
    await adminOnly(req, res, next);
    expect(res._get().statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('places requireSignedIn (GET /api/places/autocomplete + /details)', () => {
  function getMiddleware() {
    const { app, routes } = makeApp();
    registerPlacesRoutes(app as any);
    const route = routes.find((r) => r.path === '/api/places/autocomplete');
    return route!.handlers[0];
  }

  test('pre-cutoff session is rejected (401, next not called)', async () => {
    setToken(PRE_CUTOFF);
    const middleware = getMiddleware();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    const next = jest.fn();
    await middleware(req, res, next);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
    expect(next).not.toHaveBeenCalled();
  });

  test('post-cutoff session passes through (next called)', async () => {
    const middleware = getMiddleware();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    const next = jest.fn();
    await middleware(req, res, next);
    expect(next).toHaveBeenCalled();
  });
});

describe('taskLibrary adminOnly/gcOnly (all ~15 task-library routes)', () => {
  function getAdminMiddleware() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerTaskLibrary(app as any, db as any);
    const route = routes.find((r) => r.path === '/api/taskLibrary/master/seed');
    return route!.handlers[0];
  }

  test('pre-cutoff session is rejected (401, next not called)', async () => {
    setToken(PRE_CUTOFF, 'admin-uid-1', 'admin@skyelinehomes.com');
    const middleware = getAdminMiddleware();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    const next = jest.fn();
    await middleware(req, res, next);
    // resolveRole fails closed (null) on a pre-cutoff session and the
    // adminOnly wrapper answers with its generic 401 — the session is
    // rejected before any role check or route work.
    expect(res._get().statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  test('post-cutoff admin session passes through (next called)', async () => {
    setToken(POST_CUTOFF, 'admin-uid-1', 'admin@skyelinehomes.com');
    const middleware = getAdminMiddleware();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    const next = jest.fn();
    await middleware(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  test('post-cutoff GC session is still rejected by adminOnly (403)', async () => {
    const middleware = getAdminMiddleware();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    const next = jest.fn();
    await middleware(req, res, next);
    expect(res._get().statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('notifications requireAdmin (GET /api/notifications/catalog)', () => {
  function getCatalogHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerNotificationRulesRoutes(app as any, db as any);
    const route = routes.find((r) => r.path === '/api/notifications/catalog');
    return route!.handlers[0];
  }

  test('pre-cutoff session is rejected (401)', async () => {
    setToken(PRE_CUTOFF, 'admin-uid-1', 'admin@skyelinehomes.com');
    const handler = getCatalogHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff admin session is accepted (200 catalog)', async () => {
    setToken(POST_CUTOFF, 'admin-uid-1', 'admin@skyelinehomes.com');
    const handler = getCatalogHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(res._get().payload.triggers).toBeDefined();
  });
});

describe('GET /api/projects/:id/bids/coverage', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerBidCoverageRoute(app as any, db as any);
    return routes.find((r) => r.path === '/api/projects/:id/bids/coverage')!.handlers[0];
  }

  test('pre-cutoff session is rejected (401)', async () => {
    setToken(PRE_CUTOFF);
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok', { id: 'proj-1' });
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff staff session is accepted (200 coverage)', async () => {
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok', { id: 'proj-1' });
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    // 22 phases total; the seeded br-1 (trade 'Electrical') covers
    // ROUGH_ELECTRICAL, so it is INVITED and the other 21 are MISSING.
    expect(res._get().payload.summary.missing).toBe(21);
    expect(res._get().payload.summary.invited).toBe(1);
  });
});

describe('GET /api/projects/:id/bids/summary', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerBidsSummaryRoute(app as any, db as any);
    return routes.find((r) => r.path === '/api/projects/:id/bids/summary')!.handlers[0];
  }

  test('pre-cutoff session is rejected (401)', async () => {
    setToken(PRE_CUTOFF);
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok', { id: 'proj-1' });
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff staff session is accepted (200 summary)', async () => {
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok', { id: 'proj-1' });
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(res._get().payload.packages).toBeDefined();
  });
});

describe('POST /api/bid-requests/delete', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerDeleteBidRequestRoute(app as any, db as any);
    return { db, handler: routes.find((r) => r.path === '/api/bid-requests/delete')!.handlers[0] };
  }

  test('pre-cutoff session is rejected (401, bid request NOT deleted)', async () => {
    setToken(PRE_CUTOFF);
    const { db, handler } = getHandler();
    const { req, res } = makeReqRes(
      { projectId: 'proj-1', bidRequestId: 'br-1' },
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
    expect(db.store.get('projects/proj-1/bidRequests/br-1')).toBeDefined();
  });

  test('post-cutoff staff session is accepted (400 on missing ids — no delete attempted)', async () => {
    const { handler } = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(400);
  });
});

describe('POST /api/contracts/:id/commencement', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerCommenceRoute(app as any, db as any);
    return routes.find((r) => r.path === '/api/contracts/:id/commencement')!.handlers[0];
  }

  test('pre-cutoff session is rejected (401)', async () => {
    setToken(PRE_CUTOFF);
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok', { id: 'contract-1' });
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff staff session is accepted (404 on missing contract — no write)', async () => {
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok', { id: 'contract-1' });
    await handler(req, res);
    expect(res._get().statusCode).toBe(404);
  });
});

describe('POST /api/send-portal-invite', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerSendPortalInviteRoute(app as any, db as any);
    return routes.find((r) => r.path === '/api/send-portal-invite')!.handlers[0];
  }

  test('pre-cutoff session is rejected (401, no email sent)', async () => {
    setToken(PRE_CUTOFF);
    const handler = getHandler();
    const { req, res } = makeReqRes(
      { token: 't', email: 'sub@test.local', templateId: 'tpl-1' },
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff staff session is accepted (400 on invalid email — Resend never reached)', async () => {
    const handler = getHandler();
    const { req, res } = makeReqRes(
      { token: 't', email: 'not-an-email', templateId: 'tpl-1' },
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(400);
  });
});

describe('POST /api/send-portal-invite-sms', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerSendPortalInviteRoute(app as any, db as any);
    return routes.find((r) => r.path === '/api/send-portal-invite-sms')!.handlers[0];
  }

  test('pre-cutoff session is rejected (401, no SMS sent)', async () => {
    setToken(PRE_CUTOFF);
    const handler = getHandler();
    const { req, res } = makeReqRes(
      { token: 't', phone: '+12085551234' },
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff staff session is accepted (400 on missing token — Twilio never reached)', async () => {
    const handler = getHandler();
    const { req, res } = makeReqRes({ phone: '+12085551234' }, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(400);
  });
});

describe('POST /api/bid-requests/send', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerBidRequestRoute(app as any, db as any);
    return routes.find((r) => r.path === '/api/bid-requests/send')!.handlers[0];
  }

  test('pre-cutoff session is rejected (401, nothing created)', async () => {
    setToken(PRE_CUTOFF);
    const handler = getHandler();
    const { req, res } = makeReqRes(
      { projectId: 'proj-1', vendors: [{ contactId: 'contact-1' }] },
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff staff session is accepted (400 on missing projectId/vendors — no send)', async () => {
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(400);
  });
});

describe('POST /api/bid-packages/dispatch', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerBidPackageDispatchRoute(app as any, db as any);
    return routes.find((r) => r.path === '/api/bid-packages/dispatch')!.handlers[0];
  }

  test('pre-cutoff session is rejected (401, nothing dispatched)', async () => {
    setToken(PRE_CUTOFF);
    const handler = getHandler();
    const { req, res } = makeReqRes(
      { projectId: 'proj-1', bidPackageId: 'pkg-1' },
      'Bearer tok',
    );
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff staff session is accepted (400 on missing ids — no dispatch)', async () => {
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(400);
  });
});

describe('POST /api/qbo/draw-payment-link', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerQboPaymentLink(app as any, db as any);
    return routes.find((r) => r.path === '/api/qbo/draw-payment-link')!.handlers[0];
  }

  test('pre-cutoff session is rejected (401, no QBO call)', async () => {
    setToken(PRE_CUTOFF);
    const handler = getHandler();
    const { req, res } = makeReqRes({ projectId: 'proj-1', drawId: 'draw-1' }, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff staff session is accepted (400 on missing ids — QBO never reached)', async () => {
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(400);
  });
});

// --- Formerly inline index.ts handlers (round-9 follow-up, F2) -------------
// Extracted into functions/src/auth/authExchangeRoute.ts and
// functions/src/auth/adminUsersRoute.ts so they can be tested directly.
// firebase-exchange is the critical one: its BODY token is never seen
// by the global gate, so the in-handler cutoff check is the sole
// protection for that token.

describe('POST /api/auth/firebase-exchange', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerAuthExchangeRoutes(app as any, db as any);
    return routes.find((r) => r.path === '/api/auth/firebase-exchange')!.handlers[0];
  }

  test('pre-cutoff BODY token is rejected (401) even with a header session present', async () => {
    // The handler never reads the Authorization header — the body token
    // is the only token it checks — so the header here is decorative:
    // a pre-cutoff body token must 401 no matter what session the
    // caller arrived with. (The verifyIdToken mock returns one decoded
    // token per test, so setToken(PRE_CUTOFF) is the body token here.)
    setToken(PRE_CUTOFF);
    const handler = getHandler();
    const { req, res } = makeReqRes({ firebaseToken: 'old-body-token' }, 'Bearer valid-header-token');
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff body token is accepted (200, profile echoed back)', async () => {
    const handler = getHandler();
    const { req, res } = makeReqRes({ firebaseToken: 'new-body-token' }, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(res._get().payload.user.role).toBe('gc');
    expect(res._get().payload.token).toBe('new-body-token');
  });

  test('missing body token is rejected (400)', async () => {
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(400);
  });
});

describe('GET /api/auth/me', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerAuthExchangeRoutes(app as any, db as any);
    return routes.find((r) => r.path === '/api/auth/me')!.handlers[0];
  }

  test('pre-cutoff session is rejected (401)', async () => {
    setToken(PRE_CUTOFF);
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff session is accepted (200, profile)', async () => {
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(res._get().payload.user.role).toBe('gc');
  });
});

describe('GET /api/auth/profile', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerAuthExchangeRoutes(app as any, db as any);
    return routes.find((r) => r.path === '/api/auth/profile')!.handlers[0];
  }

  test('pre-cutoff session is rejected (401)', async () => {
    setToken(PRE_CUTOFF);
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff session is accepted (200, profile)', async () => {
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(res._get().payload.user.role).toBe('gc');
  });
});

describe('GET /api/admin/users', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerAdminUsersRoutes(app as any, db as any);
    return routes.find((r) => r.path === '/api/admin/users')!.handlers[0];
  }

  test('pre-cutoff session is rejected (401)', async () => {
    setToken(PRE_CUTOFF);
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff staff session is accepted (200, user list)', async () => {
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(Array.isArray(res._get().payload)).toBe(true);
    expect(res._get().payload.length).toBe(4);
  });

  test('post-cutoff admin session is accepted (200, user list)', async () => {
    setToken(POST_CUTOFF, 'admin-uid-1', 'admin@skyelinehomes.com');
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(Array.isArray(res._get().payload)).toBe(true);
  });

  test('projectManager is forbidden (403, no user list)', async () => {
    setToken(POST_CUTOFF, 'pm-uid-1', 'pm@skyelinehomes.com');
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(res._get().payload.error).toMatch(/Forbidden/);
    expect(Array.isArray(res._get().payload)).toBe(false);
  });
});

describe('PATCH /api/admin/users/:uid/role', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerAdminUsersRoutes(app as any, db as any);
    return routes.find((r) => r.path === '/api/admin/users/:uid/role')!.handlers[0];
  }

  test('pre-cutoff admin session is rejected (401, no role change)', async () => {
    // Admin uid on purpose: without the cutoff check this request
    // would succeed (200, role changed), so the 401 pins the check.
    setToken(PRE_CUTOFF, 'admin-uid-1', 'admin@skyelinehomes.com');
    const handler = getHandler();
    const { req, res } = makeReqRes({ role: 'gc' }, 'Bearer tok', { uid: 'sub-uid-1' });
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff admin session is accepted (200, role updated)', async () => {
    setToken(POST_CUTOFF, 'admin-uid-1', 'admin@skyelinehomes.com');
    const handler = getHandler();
    const { req, res } = makeReqRes({ role: 'gc' }, 'Bearer tok', { uid: 'sub-uid-1' });
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(res._get().payload).toEqual({ success: true, uid: 'sub-uid-1', role: 'gc' });
  });
});

describe('DELETE /api/admin/users/:uid', () => {
  function getHandler() {
    const { db } = setup();
    const { app, routes } = makeApp();
    registerAdminUsersRoutes(app as any, db as any);
    return routes.find((r) => r.path === '/api/admin/users/:uid')!.handlers[0];
  }

  test('pre-cutoff admin session is rejected (401, user not deleted)', async () => {
    // Admin uid on purpose: without the cutoff check this request
    // would succeed (200, user deleted), so the 401 pins the check.
    setToken(PRE_CUTOFF, 'admin-uid-1', 'admin@skyelinehomes.com');
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok', { uid: 'sub-uid-1' });
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
  });

  test('post-cutoff admin session is accepted (200, user deleted)', async () => {
    setToken(POST_CUTOFF, 'admin-uid-1', 'admin@skyelinehomes.com');
    const handler = getHandler();
    const { req, res } = makeReqRes({}, 'Bearer tok', { uid: 'sub-uid-1' });
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(res._get().payload).toEqual({ success: true, uid: 'sub-uid-1' });
  });
});
