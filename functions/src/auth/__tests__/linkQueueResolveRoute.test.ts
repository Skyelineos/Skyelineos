/**
 * Link-queue resolve security regression tests (SKY-003 round 6, P2d).
 *
 * Tests POST /api/sub/link-queue/:id/resolve
 * (functions/src/auth/linkQueueResolveRoute.ts) with a fake Express app
 * and an in-memory fake Firestore — no emulator, no network, no live
 * Firebase. firebase-admin is mocked; the verifyIdToken mock is stashed
 * on globalThis so individual tests can change the reviewer identity.
 *
 * What is pinned here (each test fails if the guard regresses):
 *  1. 'link' with a sub contact upgrades a 'client' user to 'sub'
 *     (role in the user doc + in the response), with the contact
 *     stamped linkedVia 'staff_approved'.
 *  2. 'link' with a designer contact upgrades a 'client' user to
 *     'designer'.
 *  3. 'link' does NOT change a user who is already 'sub' — and does
 *     NOT touch a 'gc' user (the upgrade applies ONLY from 'client').
 *  4. 'new_contact' upgrades a 'client' user to 'sub' (seed role).
 *  5. 'new_contact' with newContactData.role 'designer' upgrades a
 *     'client' user to 'designer'.
 *  6. 'no_match' does NOT change the role (stays 'client').
 *  7. A non-staff caller gets 403 (existing guard preserved).
 *  8. An already-resolved queue entry gets 409 (existing guard).
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerLinkQueueResolveRoute } from '../linkQueueResolveRoute';

// --- firebase-admin mock ---
jest.mock('firebase-admin', () => {
const verifyIdToken = jest.fn(async (_token: string) => ({
    auth_time: 1796582401,
    uid: 'gc-uid-1',
    email: 'gc@test.local',
    email_verified: true,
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

function makeReqRes(body: any, authHeader: string | undefined, queueId: string) {
  const req: any = { headers: {}, body, params: { id: queueId } };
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

/** In-memory fake Firestore: path-keyed store, doc get/set, collection add. */
function makeDb(seedDocs: Record<string, any> = {}) {
  const store = new Map<string, any>();
  for (const [path, data] of Object.entries(seedDocs)) store.set(path, data);
  let addCounter = 0;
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
    runTransaction: async (fn: (tx: any) => Promise<any>) => fn({
      get: async (ref: any) => ref.get(),
      set: async (ref: any, data: any, opts?: any) => ref.set(data, opts),
      update: async (ref: any, data: any) => ref.set(data),
    }),
    collection: (name: string) => ({
      doc: (id: string) => docRef(`${name}/${id}`),
      where: (field: string, _op: string, value: any) => ({
        get: async () => ({
          docs: [...store.entries()]
            .filter(([path, data]) => path.startsWith(`${name}/`) && data?.[field] === value)
            .map(([path, data]) => ({ id: path.split('/').pop(), data: () => data })),
        }),
      }),
      add: async (data: any) => {
        addCounter += 1;
        const id = `new-contact-${addCounter}`;
        store.set(`${name}/${id}`, data);
        return { id };
      },
    }),
  };
}

const defaultSeedDocs: Record<string, any> = {
  'users/gc-uid-1': { role: 'gc', email: 'gc@test.local' },
  'users/sub-uid-1': { role: 'client', email: 'sub@test.local' },
  'users/sub-uid-2': { role: 'client', email: 'designer@test.local' },
  'users/sub-uid-3': { role: 'sub', email: 'alreadysub@test.local' },
  'users/gc-user-1': { role: 'gc', email: 'othergc@test.local' },
  'contacts/contact-1': { name: 'Sub One', email: 'sub@test.local', role: 'subcontractor' },
  'contacts/contact-designer': { name: 'Designer One', email: 'designer@test.local', role: 'designer' },
  'linkReviewQueue/queue-1': {
    userId: 'sub-uid-1',
    userVendorName: 'Sub One',
    userEmail: 'sub@test.local',
    status: 'pending',
  },
  'linkReviewQueue/queue-2': {
    userId: 'sub-uid-2',
    userVendorName: 'Designer One',
    userEmail: 'designer@test.local',
    status: 'pending',
  },
  'linkReviewQueue/queue-3': {
    userId: 'sub-uid-3',
    userVendorName: 'Already Sub',
    userEmail: 'alreadysub@test.local',
    status: 'pending',
  },
  'linkReviewQueue/queue-gc': {
    userId: 'gc-user-1',
    userVendorName: 'Other GC',
    userEmail: 'othergc@test.local',
    status: 'pending',
  },
  'linkReviewQueue/queue-resolved': {
    userId: 'sub-uid-1',
    userVendorName: 'Sub One',
    userEmail: 'sub@test.local',
    status: 'resolved',
  },
};

function setup(seedDocs: Record<string, any> = defaultSeedDocs) {
  const app = makeApp();
  const db = makeDb(seedDocs);
  registerLinkQueueResolveRoute(app as any, db as any);
  const handler = app.routes.get('/api/sub/link-queue/:id/resolve') as Handler;
  return { db, handler };
}

beforeEach(() => {
  getVerifyMock().mockReset();
  getVerifyMock().mockImplementation(async (_token: string) => ({
    auth_time: 1796582401,
    uid: 'gc-uid-1',
    email: 'gc@test.local',
    email_verified: true,
  }));
});

describe('POST /api/sub/link-queue/:id/resolve', () => {
  test("'link' with a sub contact upgrades a client user to sub (SKY-003 round 6, P2d)", async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ action: 'link', contactId: 'contact-1' }, 'Bearer x', 'queue-1');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    expect(out.payload.resolvedContactId).toBe('contact-1');
    expect(out.payload.role).toBe('sub');
    const user = db.store.get('users/sub-uid-1');
    expect(user.role).toBe('sub');
    expect(user.linkedContactId).toBe('contact-1');
    const contact = db.store.get('contacts/contact-1');
    expect(contact.linkedUserId).toBe('sub-uid-1');
    expect(contact.linkedVia).toBe('staff_approved');
    expect(db.store.get('linkReviewQueue/queue-1').status).toBe('resolved');
  });

  test("'link' with a designer contact upgrades a client user to designer", async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { action: 'link', contactId: 'contact-designer' },
      'Bearer x',
      'queue-2',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.role).toBe('designer');
    expect(db.store.get('users/sub-uid-2').role).toBe('designer');
    expect(db.store.get('users/sub-uid-2').linkedContactId).toBe('contact-designer');
  });

  test("'link' does NOT change a user who is already sub", async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ action: 'link', contactId: 'contact-1' }, 'Bearer x', 'queue-3');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.role).toBe('sub');
    const user = db.store.get('users/sub-uid-3');
    expect(user.role).toBe('sub');
    expect(user.linkedContactId).toBe('contact-1');
  });

  test("'link' does NOT touch a gc user's role", async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ action: 'link', contactId: 'contact-1' }, 'Bearer x', 'queue-gc');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.role).toBe('gc');
    expect(db.store.get('users/gc-user-1').role).toBe('gc');
  });

  test("'new_contact' upgrades a client user to sub", async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ action: 'new_contact' }, 'Bearer x', 'queue-1');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.role).toBe('sub');
    expect(out.payload.resolvedContactId).toBe('new-contact-1');
    expect(db.store.get('users/sub-uid-1').role).toBe('sub');
    const contact = db.store.get('contacts/new-contact-1');
    expect(contact.linkedUserId).toBe('sub-uid-1');
    expect(contact.linkedVia).toBe('staff_approved');
    expect(contact.role).toBe('sub');
  });

  test("'new_contact' with a designer role override upgrades a client user to designer", async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes(
      { action: 'new_contact', newContactData: { role: 'designer' } },
      'Bearer x',
      'queue-2',
    );
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.role).toBe('designer');
    expect(db.store.get('users/sub-uid-2').role).toBe('designer');
  });

  test("'no_match' does NOT change the role", async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ action: 'no_match' }, 'Bearer x', 'queue-1');
    await handler(req, res);
    const out = res._get();
    expect(out.statusCode).toBe(200);
    expect(out.payload.role).toBe('client');
    expect(db.store.get('users/sub-uid-1').role).toBe('client');
    expect(db.store.get('users/sub-uid-1').linkedContactId).toBeUndefined();
    expect(db.store.get('linkReviewQueue/queue-1').status).toBe('resolved');
  });

  test('non-staff caller gets 403', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1796582401,
      uid: 'sub-uid-1',
      email: 'sub@test.local',
      email_verified: true,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ action: 'link', contactId: 'contact-1' }, 'Bearer x', 'queue-1');
    await handler(req, res);
    expect(res._get().statusCode).toBe(403);
    expect(db.store.get('users/sub-uid-1').role).toBe('client');
  });

  test('already-resolved queue entry gets 409', async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ action: 'link', contactId: 'contact-1' }, 'Bearer x', 'queue-resolved');
    await handler(req, res);
    expect(res._get().statusCode).toBe(409);
    expect(db.store.get('users/sub-uid-1').role).toBe('client');
  });

  // Builder2: a reviewer with an active org membership stamps the new
  // contact with that org — unstamped, it would fall into the legacy
  // org under dual-read and escape the builder's own org-scoped lists
  // and blacklist gate. A legacy reviewer (no membership) leaves the
  // contact unstamped, exactly as before.
  test("'new_contact' stamps reviewer orgId when reviewer has a membership", async () => {
    const { db, handler } = setup({
      ...defaultSeedDocs,
      'orgMemberships/orgB_gc-uid-1': {
        orgId: 'orgB', userId: 'gc-uid-1', role: 'gc', status: 'active',
      },
    });
    const { req, res } = makeReqRes({ action: 'new_contact' }, 'Bearer x', 'queue-1');
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(db.store.get('contacts/new-contact-1').orgId).toBe('orgB');
  });

  test("'new_contact' leaves legacy reviewer contact unstamped", async () => {
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ action: 'new_contact' }, 'Bearer x', 'queue-1');
    await handler(req, res);
    expect(res._get().statusCode).toBe(200);
    expect(db.store.get('contacts/new-contact-1')).not.toHaveProperty('orgId');
  });

  // SKY-003 round 9 (Issue 2): the handler verifies its own token and
  // must enforce the emergency session cutoff itself — a session from
  // before the cutoff is rejected with 401 before any link is resolved,
  // even though the token is otherwise valid. A post-cutoff session is
  // accepted (every other test in this file).
  test('pre-cutoff session is rejected (401, queue entry untouched)', async () => {
    getVerifyMock().mockImplementation(async (_token: string) => ({
      auth_time: 1700000000,
      uid: 'gc-uid-1',
      email: 'gc@test.local',
      email_verified: true,
    }));
    const { db, handler } = setup();
    const { req, res } = makeReqRes({ action: 'link', contactId: 'contact-1' }, 'Bearer x', 'queue-1');
    await handler(req, res);
    expect(res._get().statusCode).toBe(401);
    expect(res._get().payload.error).toMatch(/Session expired/);
    expect(db.store.get('linkReviewQueue/queue-1').status).toBe('pending');
    expect(db.store.get('users/sub-uid-1').role).toBe('client');
  });
});
