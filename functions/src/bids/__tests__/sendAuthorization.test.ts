/**
 * Send-authorization regression tests (SKY-003 round 14, Fix 5 —
 * ChatGPT thirteenth review gate: "send authorization").
 *
 * POST /api/bid-requests/send previously had NO role gate of its own
 * (its own comment said so), and the global /api middleware only
 * authenticates (Firebase ID token + emergency session cutoff) — so
 * ANY signed-in user, including a client or subcontractor, could
 * send bid invitations, mint bearer invite tokens, and email/SMS
 * arbitrary vendors on any project. Verified against the actual
 * code before fixing: registerBidRequestRoute checked auth, cutoff,
 * and the maintenance flag, then went straight to payload
 * validation and sending.
 *
 * The gate now mirrors the Firestore bidRequests create rule plus
 * the designer flow that legitimately uses this route
 * (client/src/components/designer/RequestBidUpdate.tsx):
 *   - admin / gc: any project;
 *   - projectManager / designer: only projects whose
 *     assignedUserIds contains their uid (the same assignment
 *     record the rules' pmAssignedTo / isOnProjectFs read);
 *   - client, sub, pending_gc, missing profile: refused (403),
 *     before any token is minted or document written.
 *
 * In-memory fake Firestore + fake Express app; firebase-admin,
 * resend, twilio, and the notification helpers are mocked. No
 * emulator, no network, no live Firebase.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerBidRequestRoute } from '../sendBidRequestRoute';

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

function makeReqRes(body: any) {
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
    req: { body, headers: { authorization: 'Bearer <redacted>' }, params: {} },
    res,
  };
}

/** In-memory fake Firestore: path-keyed store + add/set/update/where. */
function makeDb(seedDocs: Record<string, any> = {}) {
  const store = new Map<string, any>();
  for (const [path, data] of Object.entries(seedDocs)) store.set(path, data);
  const docRef = (path: string) => ({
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
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const collectionRef = (path: string) => ({
    doc: (id?: string) => docRef(id ? `${path}/${id}` : `${path}/new-doc-id`),
    add: async (data: any) => {
      const id = `auto-${store.size}`;
      store.set(`${path}/${id}`, data);
      return { id };
    },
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
    get: async () => {
      const docs: { id: string; data: () => any; ref: any }[] = [];
      for (const [key, data] of store.entries()) {
        if (!key.startsWith(`${path}/`) || key.slice(path.length + 1).includes('/')) continue;
        docs.push({ id: key.slice(path.length + 1), data: () => data, ref: docRef(key) });
      }
      return { docs, empty: docs.length === 0 };
    },
  });
  return {
    store,
    collection: (name: string) => collectionRef(name),
    batch: () => ({
      delete: (_ref: any) => undefined,
      commit: async () => undefined,
    }),
  };
}

const SEND_BODY = {
  projectId: 'proj-1',
  projectName: 'Test Project',
  type: 'general',
  trade: 'Electrical',
  stage: 'rough',
  vendors: [{ contactId: 'c1', vendorName: 'Sub One', email: 'one@test.local' }],
  skipDispatch: true,
  requesterName: 'Caller',
  dueDays: 7,
};

async function attemptSend(uid: string, seed: Record<string, any>) {
  (globalThis as any).__mockUid = uid;
  const db = makeDb(seed);
  const app = makeApp();
  registerBidRequestRoute(app as any, db as any);
  const handler = app.routes.get('/api/bid-requests/send') as Handler;
  const { req, res } = makeReqRes({ ...SEND_BODY });
  await handler(req, res);
  return { db, out: res._get() };
}

function expectRefusedWithNoWrites(db: any, out: any) {
  expect(out.statusCode).toBe(403);
  // Nothing minted, nothing persisted: no bidRequest doc, no token
  // lookup docs. (Email/SMS never attempted — skipDispatch is set,
  // and the gate sits before the send loop regardless.)
  expect([...db.store.keys()].some((k: string) => k.includes('/bidRequests/'))).toBe(false);
  expect([...db.store.keys()].some((k: string) => k.startsWith('bidInviteTokens/'))).toBe(false);
}

beforeEach(() => {
  jest.clearAllMocks();
  delete (globalThis as any).__mockUid;
});

describe('POST /api/bid-requests/send authorization (SKY-003 round 14, Fix 5)', () => {
  test('a client cannot send invitations', async () => {
    const { db, out } = await attemptSend('client-uid-1', {
      'users/client-uid-1': { role: 'client', email: 'client@test.local' },
      'projects/proj-1': { assignedUserIds: ['client-uid-1'] },
    });
    expectRefusedWithNoWrites(db, out);
  });

  test('a subcontractor cannot send invitations', async () => {
    const { db, out } = await attemptSend('sub-uid-1', {
      'users/sub-uid-1': { role: 'sub', email: 'sub@test.local' },
      'projects/proj-1': { assignedUserIds: ['sub-uid-1'] },
    });
    expectRefusedWithNoWrites(db, out);
  });

  test('a PM cannot send on an unassigned project', async () => {
    const { db, out } = await attemptSend('pm-uid-1', {
      'users/pm-uid-1': { role: 'projectManager', email: 'pm@test.local' },
      'projects/proj-1': { assignedUserIds: ['someone-else'] },
    });
    expectRefusedWithNoWrites(db, out);
  });

  test('a designer cannot send on an unassigned project', async () => {
    const { db, out } = await attemptSend('designer-uid-1', {
      'users/designer-uid-1': { role: 'designer', email: 'designer@test.local' },
      'projects/proj-1': { assignedUserIds: [] },
    });
    expectRefusedWithNoWrites(db, out);
  });

  test('a caller with no user profile cannot send', async () => {
    const { db, out } = await attemptSend('ghost-uid-1', {
      'projects/proj-1': { assignedUserIds: ['ghost-uid-1'] },
    });
    expectRefusedWithNoWrites(db, out);
  });

  test('a PM assigned to the project CAN send (control)', async () => {
    const { db, out } = await attemptSend('pm-uid-1', {
      'users/pm-uid-1': { role: 'projectManager', email: 'pm@test.local' },
      'projects/proj-1': { assignedUserIds: ['pm-uid-1'] },
    });
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
    expect([...db.store.keys()].some((k: string) => k.startsWith('bidInviteTokens/'))).toBe(true);
  });

  test('a designer assigned to the project CAN send (RequestBidUpdate flow — control)', async () => {
    const { out } = await attemptSend('designer-uid-1', {
      'users/designer-uid-1': { role: 'designer', email: 'designer@test.local' },
      'projects/proj-1': { assignedUserIds: ['designer-uid-1'] },
    });
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
  });

  test('gc can send on any project (control)', async () => {
    const { out } = await attemptSend('gc-uid-1', {
      'users/gc-uid-1': { role: 'gc', email: 'gc@skyelinehomes.com' },
    });
    expect(out.statusCode).toBe(200);
    expect(out.payload.ok).toBe(true);
  });
});
