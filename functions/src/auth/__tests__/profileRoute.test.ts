/**
 * Profile-endpoint security regression tests (SKY-003 round 6, Priority 1).
 *
 * Tests POST /api/auth/profile (functions/src/auth/profileRoute.ts) with a
 * fake Express app and an in-memory fake Firestore — no emulator, no
 * network, no live Firebase. firebase-admin is mocked; the verifyIdToken
 * mock is stashed on globalThis so individual tests can change the
 * authenticated identity.
 *
 * What is pinned here (each test fails if the guard regresses):
 *  1. A fresh account requesting role 'admin' in the body is created as a
 *     PLAIN CLIENT with permissions ['read'] — the role from the body is
 *     ignored, never written. (ChatGPT fifth review, CRITICAL finding:
 *     the old handler wrote `role: role || 'client'` with the Admin SDK,
 *     bypassing every Firestore rule, so a fresh account could mint
 *     itself admin with permissions ['all'].)
 *  2. The same for 'gc', 'sub', and 'designer' — no privileged role is
 *     obtainable through this endpoint.
 *  3. A fresh account with no role in the body is still a plain client,
 *     and the display name from the body is stored.
 *  4. An EXISTING profile is never modified here: a POST carrying
 *     role 'admin' against a stored 'sub' doc leaves the doc untouched.
 *  5. Missing auth header -> 401, nothing written.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerProfileRoute } from '../profileRoute';

// --- firebase-admin mock ---
jest.mock('firebase-admin', () => {
const verifyIdToken = jest.fn(async (_token: string) => ({
    auth_time: 1796582401,
    uid: 'fresh-uid-1',
    email: 'fresh@test.local',
    email_verified: false,
  }));
  (globalThis as any).__mockAdmin = { verifyIdToken };
  return {
    auth: () => ({ verifyIdToken }),
    firestore: {
      FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' },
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

/** In-memory fake Firestore: path-keyed store, doc get/set only. */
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
    set: async (data: any, _opts?: any) => {
      store.set(path, { ...(store.get(path) || {}), ...data });
    },
  });
  return {
    store,
    collection: (name: string) => ({
      doc: (id: string) => docRef(`${name}/${id}`),
    }),
  };
}

function setup(seedDocs: Record<string, any> = {}) {
  const app = makeApp();
  const db = makeDb(seedDocs);
  registerProfileRoute(app as any, db as any);
  const handler = app.routes.get('/api/auth/profile') as Handler;
  return { db, handler };
}

beforeEach(() => {
  getVerifyMock().mockReset();
  getVerifyMock().mockImplementation(async (_token: string) => ({
    auth_time: 1796582401,
    uid: 'fresh-uid-1',
    email: 'fresh@test.local',
    email_verified: false,
  }));
});

describe('POST /api/auth/profile', () => {
  test("fresh account requesting role 'admin' is created as a plain client (SKY-003 round 6, P1)", async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ name: 'Fresh User', role: 'admin' }, 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.user.role).toBe('client');
    expect(out.payload.user.permissions).toEqual(['read']);
    const stored = db.store.get('users/fresh-uid-1');
    expect(stored.role).toBe('client');
    expect(stored.permissions).toEqual(['read']);
    expect(stored.name).toBe('Fresh User');
  });

  test("fresh account requesting 'gc', 'sub', or 'designer' is created as a plain client", async () => {
    for (const role of ['gc', 'sub', 'designer'] as const) {
      const { db, handler } = setup();
      const { req, res } = makeReqRes({ name: 'Fresh User', role }, 'Bearer x');
      await handler(req, res);
      const out = res._get();
      expect(out.statusCode).toBe(200);
      expect(out.payload.user.role).toBe('client');
      const stored = db.store.get('users/fresh-uid-1');
      expect(stored.role).toBe('client');
      expect(stored.permissions).toEqual(['read']);
    }
  });

  test('fresh account with no role in the body is a plain client with the given name', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ name: 'No Role User' }, 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.user.role).toBe('client');
    expect(db.store.get('users/fresh-uid-1').name).toBe('No Role User');
  });

  test('existing profile is never modified here — a POST with role admin leaves a stored sub doc untouched', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-1',
      email: 'sub@test.local',
      email_verified: true,
    }));
    const { db, handler } = setup({
      'users/sub-uid-1': { role: 'sub', email: 'sub@test.local', permissions: ['read'], name: 'Sub One' },
    });
    const { req, res } = makeReqRes({ name: 'Hacker', role: 'admin' }, 'Bearer x');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.user.role).toBe('sub');
    const stored = db.store.get('users/sub-uid-1');
    expect(stored.role).toBe('sub');
    expect(stored.name).toBe('Sub One');
  });

  test('missing auth header -> 401, nothing written', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ name: 'Nobody', role: 'admin' });
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(db.store.size).toBe(0);
  });

  // SKY-003 round 9 (Issue 2): the handler verifies its own token and
  // must enforce the emergency session cutoff itself — a session from
  // before the cutoff is rejected with 401 before any profile write,
  // even though the token is otherwise valid. A post-cutoff session is
  // accepted (every other test in this file).
  test('pre-cutoff session is rejected (401, nothing written)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1700000000,
      uid: 'fresh-uid-1',
      email: 'fresh@test.local',
      email_verified: false,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ name: 'Nobody', role: 'admin' }, 'Bearer tok');
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
    expect(db.store.size).toBe(0);
  });
});
