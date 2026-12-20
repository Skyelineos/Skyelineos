/**
 * Staff-on-project authorization regression tests (SKY-003 round 14
 * follow-up — Claude round-14 verification, SHIP WITH FIX).
 *
 * The one required fix: dispatch (bidPackageDispatchRoute.ts) and
 * delete (deleteBidRequestRoute.ts) admitted any projectManager
 * via STAFF_ROLES with no assignment check, while submit /
 * record-manual / award / send all scope PMs to assigned projects.
 * An unassigned PM could dispatch invitations (mint bearer tokens,
 * email/SMS vendors) and delete bid requests on any project.
 *
 * The follow-up sweep found three more routes in the same defect
 * class, fixed in the same commit and covered here:
 *   - bidSolicitationRoutes: NO role gate at all (global /api auth
 *     only) — any signed-in client/sub could queue solicitations,
 *     email contractors, and delete queue rows on any project.
 *   - bidCoverageRoute / bidsSummaryRoute: staff-only GETs, but
 *     any PM could read any project's coverage/summary (summary
 *     includes received bid amounts).
 *   - analyzeBidsRoute (bid-compare): authentication only — any
 *     signed-in user could have the server download an arbitrary
 *     storagePath and return extracted bid pricing. Now staff-only
 *     (no projectId in the request, so no PM assignment scoping).
 *
 * The gate is the shared staffProjectAccess helper
 * (pmAssignment.ts): admin/gc anywhere; projectManager only when
 * assignedUserIds contains their uid; designer only where a
 * designer flow legitimately uses the route (send — covered by
 * sendAuthorization.test.ts; dispatch/delete have no designer
 * caller, so designers stay refused there); everyone else 403.
 *
 * In-memory fake Firestore + fake Express app; firebase-admin,
 * resend, twilio, notification helpers, and the solicitation
 * engine are mocked. No emulator, no network, no live Firebase.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerBidPackageDispatchRoute } from '../bidPackageDispatchRoute';
import { registerDeleteBidRequestRoute } from '../deleteBidRequestRoute';
import { registerBidSolicitationRoutes } from '../bidSolicitationRoutes';
import { registerBidCoverageRoute } from '../bidCoverageRoute';
import { registerBidsSummaryRoute } from '../bidsSummaryRoute';
import { registerBidCompareRoutes } from '../analyzeBidsRoute';
import * as solicitationEngine from '../bidSolicitation';

// --- firebase-admin mock: uid switchable per test via globalThis ---
jest.mock('firebase-admin', () => {
  const verifyIdToken = jest.fn(async (_token: string) => ({
    auth_time: 1796582401,
    uid: (globalThis as any).__mockUid || 'gc-uid-1',
    email: 'caller@test.local',
    email_verified: true,
  }));
  return {
    auth: () => ({ verifyIdToken }),
    firestore: {
      FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
      Timestamp: {
        now: () => 'NOW',
        fromMillis: (ms: number) => ms,
        fromDate: (d: Date) => d,
      },
    },
  };
});

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: jest.fn(async () => ({ error: null })) },
  })),
}));

jest.mock('twilio', () => jest.fn(() => ({
  messages: { create: jest.fn(async () => ({})) },
})));

jest.mock('../../notifications/fireTrigger', () => ({
  fireTrigger: jest.fn(async () => undefined),
  loadFlowFor: jest.fn(async () => ({
    enabled: true,
    steps: [{ channels: { email: true, sms: false } }],
  })),
  renderTemplate: jest.fn((tpl: string) => tpl),
}));

jest.mock('../../notifications/sms', () => ({
  toE164: jest.fn((p: string) => p),
  isSmsOptedOut: jest.fn(async () => false),
}));

// Solicitation engine mocked: the gate must refuse BEFORE any of
// these run; controls assert they were reached.
jest.mock('../bidSolicitation', () => ({
  queueSolicitationsForProject: jest.fn(async () => ({
    created: [],
    skippedDuplicates: 0,
    tradesProcessed: 1,
  })),
  listSolicitationsForProject: jest.fn(async () => []),
  sendSolicitationEmail: jest.fn(async () => ({ sent: true })),
  sendAllQueuedForProject: jest.fn(async () => []),
  deleteSolicitation: jest.fn(async () => ({ deleted: true })),
  preloadGardanierSolicitations: jest.fn(async () => ({ created: [] })),
  TRADES: [],
}));

type Handler = (req: any, res: any, next?: any) => Promise<any>;

/** Fake Express app with middleware chaining (bid-compare uses it). */
function makeApp() {
  const routes = new Map<string, Handler[]>();
  const register = (method: string) => (path: string, ...handlers: Handler[]) => {
    routes.set(`${method} ${path}`, handlers);
  };
  return {
    routes,
    post: register('POST'),
    get: register('GET'),
    delete: register('DELETE'),
  };
}

async function runHandlers(handlers: Handler[], req: any, res: any) {
  let index = 0;
  const next = async () => {
    index += 1;
    if (index < handlers.length) await handlers[index](req, res, next);
  };
  await handlers[0](req, res, next);
}

function makeReqRes(opts: { body?: any; params?: any; uid?: string } = {}) {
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
    req: {
      body: opts.body || {},
      params: opts.params || {},
      headers: { authorization: 'Bearer test-token' },
      user: opts.uid ? { uid: opts.uid } : undefined,
    },
    res,
  };
}

/** In-memory fake Firestore: path-keyed store, where/orderBy/limit, real batch deletes. */
function makeDb(seedDocs: Record<string, any> = {}) {
  const store = new Map<string, any>();
  for (const [path, data] of Object.entries(seedDocs)) store.set(path, data);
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
  const collectionRef = (path: string): any => {
    const makeQuery = (conditions: [string, unknown][]) => {
      const query: any = {
        where: (f: string, _o: string, v: unknown) => makeQuery([...conditions, [f, v]]),
        orderBy: (_f: string, _dir?: string) => query,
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
    };
    return {
      doc: (id?: string) => docRef(id ? `${path}/${id}` : `${path}/new-doc-id`),
      add: async (data: any) => {
        const id = `auto-${store.size}`;
        store.set(`${path}/${id}`, data);
        return { id };
      },
      where: (field: string, _op: string, value: unknown) => makeQuery([[field, value]]),
      orderBy: (_f: string, _dir?: string) => makeQuery([]),
      limit: (_n: number) => makeQuery([]),
      get: async () => makeQuery([]).get(),
    };
  };
  return {
    store,
    collection: (name: string) => collectionRef(name),
    runTransaction: async (fn: any) => fn({
      get: (ref: any) => ref.get(),
      set: (ref: any, data: any) => { store.set(ref.path, data); },
      delete: (ref: any) => { store.delete(ref.path); },
    }),
    batch: () => {
      const deletes: string[] = [];
      return {
        delete: (ref: any) => {
          deletes.push(ref.path);
        },
        commit: async () => {
          for (const path of deletes) store.delete(path);
        },
      };
    },
  };
}

const USERS = {
  'users/gc-uid-1': { role: 'gc', email: 'gc@skyelinehomes.com' },
  'users/pm-uid-1': { role: 'projectManager', email: 'pm@test.local' },
  'users/designer-uid-1': { role: 'designer', email: 'designer@test.local' },
  'users/client-uid-1': { role: 'client', email: 'client@test.local' },
  'users/sub-uid-1': { role: 'sub', email: 'sub@test.local' },
};

beforeEach(() => {
  jest.clearAllMocks();
  delete (globalThis as any).__mockUid;
  process.env.RESEND_API_KEY = 'test-resend-key';
});

// ────────────────────────────────────────────────────────────────────
// POST /api/bid-packages/dispatch
// ────────────────────────────────────────────────────────────────────

async function attemptDispatch(uid: string, assignedUserIds: string[]) {
  (globalThis as any).__mockUid = uid;
  const db = makeDb({
    ...USERS,
    'projects/proj-1': { name: 'Test Project', assignedUserIds },
    'projects/proj-1/bidPackages/pkg-1': { name: 'Package 1' },
    'projects/proj-1/bidRequests/br-1': {
      bidPackageId: 'pkg-1',
      trade: 'Electrical',
      vendors: [{ vendorName: 'Sub One', email: 'one@test.local' }],
    },
  });
  const app = makeApp();
  registerBidPackageDispatchRoute(app as any, db as any);
  const handlers = app.routes.get('POST /api/bid-packages/dispatch') as Handler[];
  const { req, res } = makeReqRes({ body: { projectId: 'proj-1', bidPackageId: 'pkg-1' } });
  await runHandlers(handlers, req, res);
  return { db, out: res._get() };
}

function expectDispatchRefused(db: any, out: any) {
  expect(out.statusCode).toBe(403);
  // No token minted, nothing written.
  expect([...db.store.keys()].some((k: string) => k.startsWith('bidInviteTokens/'))).toBe(false);
}

describe('POST /api/bid-packages/dispatch authorization (round 14 follow-up)', () => {
  test('a PM cannot dispatch on an unassigned project', async () => {
    const { db, out } = await attemptDispatch('pm-uid-1', ['someone-else']);
    expectDispatchRefused(db, out);
  });

  test('a client cannot dispatch', async () => {
    const { db, out } = await attemptDispatch('client-uid-1', ['client-uid-1']);
    expectDispatchRefused(db, out);
  });

  test('a subcontractor cannot dispatch', async () => {
    const { db, out } = await attemptDispatch('sub-uid-1', ['sub-uid-1']);
    expectDispatchRefused(db, out);
  });

  test('a designer cannot dispatch even when assigned (no designer flow uses dispatch)', async () => {
    const { db, out } = await attemptDispatch('designer-uid-1', ['designer-uid-1']);
    expectDispatchRefused(db, out);
  });

  test('a PM assigned to the project CAN dispatch (control)', async () => {
    const { db, out } = await attemptDispatch('pm-uid-1', ['pm-uid-1']);
    expect(out.statusCode).toBe(200);
    expect([...db.store.keys()].some((k: string) => k.startsWith('bidInviteTokens/'))).toBe(true);
  });

  test('gc can dispatch on any project (control)', async () => {
    const { out } = await attemptDispatch('gc-uid-1', []);
    expect(out.statusCode).toBe(200);
  });
});

// ────────────────────────────────────────────────────────────────────
// POST /api/bid-requests/delete
// ────────────────────────────────────────────────────────────────────

async function attemptDelete(uid: string, assignedUserIds: string[]) {
  (globalThis as any).__mockUid = uid;
  const db = makeDb({
    ...USERS,
    'projects/proj-1': { name: 'Test Project', assignedUserIds },
    'projects/proj-1/bidRequests/br-1': { trade: 'Electrical', vendors: [] },
    'bidInviteTokens/token-1': { projectId: 'proj-1', bidRequestId: 'br-1' },
  });
  const app = makeApp();
  registerDeleteBidRequestRoute(app as any, db as any);
  const handlers = app.routes.get('POST /api/bid-requests/delete') as Handler[];
  const { req, res } = makeReqRes({ body: { projectId: 'proj-1', bidRequestId: 'br-1' } });
  await runHandlers(handlers, req, res);
  return { db, out: res._get() };
}

function expectDeleteRefused(db: any, out: any) {
  expect(out.statusCode).toBe(403);
  // Request and its token untouched.
  expect(db.store.has('projects/proj-1/bidRequests/br-1')).toBe(true);
  expect(db.store.has('bidInviteTokens/token-1')).toBe(true);
}

describe('POST /api/bid-requests/delete authorization (round 14 follow-up)', () => {
  test('a PM cannot delete on an unassigned project', async () => {
    const { db, out } = await attemptDelete('pm-uid-1', ['someone-else']);
    expectDeleteRefused(db, out);
  });

  test('a client cannot delete', async () => {
    const { db, out } = await attemptDelete('client-uid-1', ['client-uid-1']);
    expectDeleteRefused(db, out);
  });

  test('a designer cannot delete even when assigned (no designer flow uses delete)', async () => {
    const { db, out } = await attemptDelete('designer-uid-1', ['designer-uid-1']);
    expectDeleteRefused(db, out);
  });

  test('a PM assigned to the project CAN delete (control)', async () => {
    const { db, out } = await attemptDelete('pm-uid-1', ['pm-uid-1']);
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    expect(db.store.has('projects/proj-1/bidRequests/br-1')).toBe(false);
    expect(db.store.has('bidInviteTokens/token-1')).toBe(false);
  });

  test('gc can delete on any project (control)', async () => {
    const { db, out } = await attemptDelete('gc-uid-1', []);
    expect(out.statusCode).toBe(200);
    expect(db.store.has('projects/proj-1/bidRequests/br-1')).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// Bid solicitation routes (sweep find: previously no role gate)
// ────────────────────────────────────────────────────────────────────

async function attemptSolicitation(
  uid: string,
  assignedUserIds: string[],
  routeKey: string,
  opts: { body?: any; params?: any } = {},
) {
  const db = makeDb({
    ...USERS,
    'projects/proj-1': { name: 'Test Project', assignedUserIds },
    'bid_solicitations/sol-1': { projectId: 'proj-1', trade: 'electrical', email: 'one@test.local' },
  });
  const app = makeApp();
  registerBidSolicitationRoutes(app as any, db as any);
  const handlers = app.routes.get(routeKey) as Handler[];
  const { req, res } = makeReqRes({ ...opts, uid });
  await runHandlers(handlers, req, res);
  return { db, out: res._get() };
}

describe('bid solicitation authorization (round 14 follow-up sweep)', () => {
  test('a client cannot queue solicitations', async () => {
    const { out } = await attemptSolicitation('client-uid-1', ['client-uid-1'],
      'POST /api/bids/solicit', { body: { projectId: 'proj-1', trades: ['electrical'] } });
    expect(out.statusCode).toBe(403);
    expect(solicitationEngine.queueSolicitationsForProject).not.toHaveBeenCalled();
  });

  test('a PM cannot queue solicitations on an unassigned project', async () => {
    const { out } = await attemptSolicitation('pm-uid-1', ['someone-else'],
      'POST /api/bids/solicit', { body: { projectId: 'proj-1', trades: ['electrical'] } });
    expect(out.statusCode).toBe(403);
    expect(solicitationEngine.queueSolicitationsForProject).not.toHaveBeenCalled();
  });

  test('a PM assigned to the project CAN queue solicitations (control)', async () => {
    const { out } = await attemptSolicitation('pm-uid-1', ['pm-uid-1'],
      'POST /api/bids/solicit', { body: { projectId: 'proj-1', trades: ['electrical'] } });
    expect(out.statusCode).toBe(200);
    expect(solicitationEngine.queueSolicitationsForProject).toHaveBeenCalled();
  });

  test('a client cannot send-all for a project', async () => {
    const { out } = await attemptSolicitation('client-uid-1', ['client-uid-1'],
      'POST /api/bids/solicit/:projectId/send-all', { params: { projectId: 'proj-1' } });
    expect(out.statusCode).toBe(403);
    expect(solicitationEngine.sendAllQueuedForProject).not.toHaveBeenCalled();
  });

  test('a client cannot list solicitations', async () => {
    const { out } = await attemptSolicitation('client-uid-1', ['client-uid-1'],
      'GET /api/bids/solicitations/:projectId', { params: { projectId: 'proj-1' } });
    expect(out.statusCode).toBe(403);
    expect(solicitationEngine.listSolicitationsForProject).not.toHaveBeenCalled();
  });

  test('a client cannot send a solicitation by id', async () => {
    const { out } = await attemptSolicitation('client-uid-1', ['client-uid-1'],
      'POST /api/bids/solicitations/:id/send', { params: { id: 'sol-1' } });
    expect(out.statusCode).toBe(403);
    expect(solicitationEngine.sendSolicitationEmail).not.toHaveBeenCalled();
  });

  test('a PM cannot send a solicitation on an unassigned project', async () => {
    const { out } = await attemptSolicitation('pm-uid-1', ['someone-else'],
      'POST /api/bids/solicitations/:id/send', { params: { id: 'sol-1' } });
    expect(out.statusCode).toBe(403);
    expect(solicitationEngine.sendSolicitationEmail).not.toHaveBeenCalled();
  });

  test('a PM assigned to the project CAN delete a solicitation (control)', async () => {
    const { out } = await attemptSolicitation('pm-uid-1', ['pm-uid-1'],
      'DELETE /api/bids/solicitations/:id', { params: { id: 'sol-1' } });
    expect(out.statusCode).toBe(200);
    expect(solicitationEngine.deleteSolicitation).toHaveBeenCalled();
  });

  test('a PM cannot run the Gardanier preload utility (admin/gc only)', async () => {
    const { out } = await attemptSolicitation('pm-uid-1', ['pm-uid-1'],
      'POST /api/bids/solicit/gardanier');
    expect(out.statusCode).toBe(403);
    expect(solicitationEngine.preloadGardanierSolicitations).not.toHaveBeenCalled();
  });

  test('gc CAN run the Gardanier preload utility (control)', async () => {
    const { out } = await attemptSolicitation('gc-uid-1', [],
      'POST /api/bids/solicit/gardanier');
    expect(out.statusCode).toBe(200);
    expect(solicitationEngine.preloadGardanierSolicitations).toHaveBeenCalled();
  });
});

// ────────────────────────────────────────────────────────────────────
// GET coverage / summary (sweep find: PM unscoped reads)
// ────────────────────────────────────────────────────────────────────

async function attemptStaffGet(
  register: (app: any, db: any) => void,
  routeKey: string,
  uid: string,
  assignedUserIds: string[],
) {
  (globalThis as any).__mockUid = uid;
  const db = makeDb({
    ...USERS,
    'projects/proj-1': { name: 'Test Project', assignedUserIds },
  });
  const app = makeApp();
  register(app as any, db as any);
  const handlers = app.routes.get(routeKey) as Handler[];
  const { req, res } = makeReqRes({ params: { id: 'proj-1' } });
  await runHandlers(handlers, req, res);
  return { db, out: res._get() };
}

describe('GET /api/projects/:id/bids/coverage authorization (round 14 follow-up sweep)', () => {
  const route = 'GET /api/projects/:id/bids/coverage';
  test('a PM cannot read coverage for an unassigned project', async () => {
    const { out } = await attemptStaffGet(registerBidCoverageRoute, route, 'pm-uid-1', ['someone-else']);
    expect(out.statusCode).toBe(403);
  });
  test('a client cannot read coverage', async () => {
    const { out } = await attemptStaffGet(registerBidCoverageRoute, route, 'client-uid-1', ['client-uid-1']);
    expect(out.statusCode).toBe(403);
  });
  test('a PM assigned to the project CAN read coverage (control)', async () => {
    const { out } = await attemptStaffGet(registerBidCoverageRoute, route, 'pm-uid-1', ['pm-uid-1']);
    expect(out.statusCode).toBe(200);
  });
});

describe('GET /api/projects/:id/bids/summary authorization (round 14 follow-up sweep)', () => {
  const route = 'GET /api/projects/:id/bids/summary';
  test('a PM cannot read the bid summary for an unassigned project', async () => {
    const { out } = await attemptStaffGet(registerBidsSummaryRoute, route, 'pm-uid-1', ['someone-else']);
    expect(out.statusCode).toBe(403);
  });
  test('a subcontractor cannot read the bid summary', async () => {
    const { out } = await attemptStaffGet(registerBidsSummaryRoute, route, 'sub-uid-1', ['sub-uid-1']);
    expect(out.statusCode).toBe(403);
  });
  test('gc CAN read the bid summary for any project (control)', async () => {
    const { out } = await attemptStaffGet(registerBidsSummaryRoute, route, 'gc-uid-1', []);
    expect(out.statusCode).toBe(200);
  });
});

// ────────────────────────────────────────────────────────────────────
// Bid-compare (sweep find: authentication only)
// ────────────────────────────────────────────────────────────────────

async function attemptBidCompare(role: string, routeKey: string) {
  const app = makeApp();
  const fakeAuth = async (req: any, _res: any, next: any) => {
    req.user = { uid: 'caller-uid-1' };
    req.userProfile = { role };
    await next();
  };
  registerBidCompareRoutes(app as any, fakeAuth);
  const handlers = app.routes.get(routeKey) as Handler[];
  const { req, res } = makeReqRes({ body: {} });
  await runHandlers(handlers, req, res);
  return res._get();
}

describe('bid-compare authorization (round 14 follow-up sweep)', () => {
  test('a client cannot extract a bid', async () => {
    const out = await attemptBidCompare('client', 'POST /api/bid-compare/extract-bid');
    expect(out.statusCode).toBe(403);
  });

  test('a subcontractor cannot analyze bids', async () => {
    const out = await attemptBidCompare('sub', 'POST /api/bid-compare/analyze');
    expect(out.statusCode).toBe(403);
  });

  test('a PM passes the staff gate (handler then rejects the empty body)', async () => {
    const out = await attemptBidCompare('projectManager', 'POST /api/bid-compare/extract-bid');
    expect(out.statusCode).toBe(400);
  });

  test('gc passes the staff gate (handler then rejects the empty body)', async () => {
    const out = await attemptBidCompare('gc', 'POST /api/bid-compare/analyze');
    expect(out.statusCode).toBe(400);
  });
});
