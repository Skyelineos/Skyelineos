/**
 * Mood board item review route (wave26): approvalStatus-only server
 * path replacing the direct client items-array write (rules cannot diff
 * inside the array, so wave25's same-size carve-out let a client
 * rewrite title/price/image/vendor while "reviewing"). Owning client or
 * assigned staff/designer; stored item content preserved; reviewer
 * stamped from auth; SSOT-promoted boards frozen.
 * RUN: ./node_modules/.bin/jest --config functions/jest.config.cjs \
 *        functions/src/projects/__tests__/moodBoardItemReviewRoute.test.ts --runInBand
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import {
  registerMoodBoardItemReviewRoute,
  applyMoodBoardItemReview,
  isMoodBoardItemReviewStatus,
  isValidMoodBoardPathId,
} from '../moodBoardItemReviewRoute';

jest.mock('firebase-admin', () => {
  const firestoreFn: any = () => (globalThis as any).__fakeDb;
  firestoreFn.FieldValue = {
    serverTimestamp: () => 'SERVER_TIMESTAMP',
    delete: () => '__DELETE__',
  };
  firestoreFn.FieldPath = { documentId: () => '__name__' };
  return { firestore: firestoreFn, auth: () => ({}), messaging: () => ({ send: async () => 'noop' }) };
});

// --- Fake Firestore (same shape as selectionPurchaseRoute.test.ts) ----------
function makeFakeDb(seed: Record<string, any>) {
  const store = new Map<string, any>(Object.entries(seed));
  const docRef = (path: string): any => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return { id: path.split('/').pop() as string, exists: data !== undefined, data: () => data, ref: docRef(path) };
    },
    set: async (data: any, opts?: any) => {
      store.set(path, opts?.merge ? { ...(store.get(path) || {}), ...data } : { ...data });
    },
    update: async (data: any) => {
      if (!store.has(path)) throw new Error(`fake db: update on missing doc ${path}`);
      store.set(path, { ...store.get(path), ...data });
    },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const queryRef = (path: string, filters: Array<{ field: string; value: any }>): any => {
    const q: any = {
      where: (field: string, _op: string, value: any) => queryRef(path, [...filters, { field, value }]),
      orderBy: () => q,
      limit: () => q,
      get: async () => {
        const docs: any[] = [];
        for (const [key, data] of store.entries()) {
          if (!key.startsWith(`${path}/`) || key.slice(path.length + 1).includes('/')) continue;
          if (!filters.every((f) => data?.[f.field] === f.value)) continue;
          docs.push({ id: key.split('/').pop() as string, data: () => data, ref: docRef(key) });
        }
        return { docs, empty: docs.length === 0, size: docs.length, forEach: (cb: any) => docs.forEach(cb) };
      },
    };
    return q;
  };
  const collectionRef = (path: string): any => ({
    ...queryRef(path, []),
    doc: (id: string) => docRef(`${path}/${id}`),
  });
  let lock: Promise<unknown> = Promise.resolve();
  const runTransaction = (fn: (tx: any) => Promise<any>) => {
    const run = lock.then(async () => {
      const writes: Array<() => void> = [];
      const tx = {
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => {
          writes.push(() => store.set(ref.path, opts?.merge ? { ...(store.get(ref.path) || {}), ...data } : { ...data }));
        },
        update: (ref: any, data: any) => {
          if (!store.has(ref.path)) throw new Error(`fake db: tx.update on missing doc ${ref.path}`);
          writes.push(() => store.set(ref.path, { ...store.get(ref.path), ...data }));
        },
        create: (ref: any, data: any) => {
          if (store.has(ref.path)) throw new Error('ALREADY_EXISTS');
          writes.push(() => store.set(ref.path, { ...data }));
        },
      };
      const out = await fn(tx);
      writes.forEach((w) => w());
      return out;
    });
    lock = run.catch(() => undefined);
    return run;
  };
  return { store, collection: (name: string) => collectionRef(name), doc: (path: string) => docRef(path), runTransaction };
}

const UID = {
  gc: 'u-gc', pm: 'u-pm', pmOther: 'u-pm-other',
  designer: 'u-designer', designerOther: 'u-designer-other',
  client: 'u-client', clientOther: 'u-client-other', sub: 'u-sub',
} as const;
type Who = keyof typeof UID;
const ROLE: Record<Who, string> = {
  gc: 'gc', pm: 'projectManager', pmOther: 'projectManager',
  designer: 'designer', designerOther: 'designer',
  client: 'client', clientOther: 'client', sub: 'sub',
};

const item1 = () => ({
  id: 'i1', category: 'Tile', title: 'Tile A', imageUrl: 'https://img/a.jpg',
  productUrl: 'https://shop/a', vendor: 'TileCo', manufacturer: 'Acme',
  sku: 'T-1', price: 100, notes: 'matte', approvalStatus: 'pending',
});
const item2 = () => ({
  id: 'i2', category: 'Paint', title: 'Paint B', vendor: 'PaintCo',
  price: 50, approvalStatus: 'approved',
});
const board = (extra: Record<string, any> = {}) => ({
  projectId: 'projA', roomId: 'kitchen', title: 'Kitchen Board',
  status: 'Client Review', items: [item1(), item2()],
  createdBy: UID.designer, orgId: 'org1', ...extra,
});

function seed() {
  const s: Record<string, any> = {};
  for (const who of Object.keys(UID) as Who[]) s[`users/${UID[who]}`] = { role: ROLE[who], name: `Name ${who}` };
  s[`users/${UID.client}`].linkedContactId = 'contact-client';
  s[`users/${UID.clientOther}`].linkedContactId = 'contact-other';
  s['projects/projA'] = {
    name: 'Gardanier', orgId: 'org1',
    assignedUserIds: [UID.pm, UID.designer, UID.sub],
    assignedDesignerId: UID.designer, clientIds: ['contact-client'],
  };
  s['contacts/contact-client'] = { linkedUserId: UID.client };
  s['contacts/contact-other'] = { linkedUserId: UID.clientOther };
  for (const who of ['gc', 'pm', 'designer'] as Who[]) {
    s[`orgMemberships/org1_${UID[who]}`] = { orgId: 'org1', userId: UID[who], role: ROLE[who], status: 'active' };
  }
  s['organizations/org1'] = { status: 'active' };
  s['projects/projA/moodBoards/b1'] = board();
  s['projects/projA/moodBoards/bSsot'] = board({ status: 'Approved', inSsot: true });
  s['projects/projA/moodBoards/bDup'] = board({ items: [item1(), { ...item1(), title: 'Tile A copy' }] });
  s['projects/projA/moodBoards/bNoItems'] = board({ items: undefined });
  return s;
}
let db: ReturnType<typeof makeFakeDb>;
beforeEach(() => { db = makeFakeDb(seed()); (globalThis as any).__fakeDb = db; });

type Handler = (req: any, res: any, next: any) => any;
function makeApp() {
  const routes = new Map<string, Handler[]>();
  const app: any = { routes, post: (path: string, ...h: Handler[]) => routes.set(`POST ${path}`, h) };
  registerMoodBoardItemReviewRoute(app, db as any);
  return app;
}
async function call(
  app: any,
  who: Who | 'anon',
  params: Record<string, string> = {},
  body: any = { approvalStatus: 'approved' },
) {
  const handlers = app.routes.get('POST /api/projects/:projectId/mood-boards/:boardId/items/:itemId/review');
  const req: any = {
    params: { projectId: 'projA', boardId: 'b1', itemId: 'i1', ...params },
    body, query: {}, headers: {},
  };
  if (who !== 'anon') {
    req.user = { uid: UID[who], email: `${who}@test.local` };
    req.userProfile = { role: ROLE[who], name: `Name ${who}`, email: `${who}@test.local` };
  }
  let status = 200; let out: any;
  const res: any = { status(c: number) { status = c; return res; }, json(b: any) { out = b; return res; } };
  const pending: Promise<unknown>[] = [];
  let i = 0;
  const next = (): Promise<void> => {
    const h = handlers[i++]; if (!h) return Promise.resolve();
    const p = Promise.resolve(h(req, res, next)); pending.push(p);
    return p.then(() => undefined);
  };
  next();
  for (let n = 0; n < pending.length; n++) await pending[n];
  return { status, body: out };
}
const storedBoard = (id = 'b1') => db.store.get(`projects/projA/moodBoards/${id}`);

describe('mood board item review', () => {
  test('owning client approves: only approvalStatus + review stamp change, forged body ignored', async () => {
    const app = makeApp();
    const out = await call(app, 'client', {}, {
      approvalStatus: 'approved',
      title: 'Hacked', price: 1, vendor: 'EvilCo', imageUrl: 'https://evil/x.jpg',
      reviewedBy: 'u-gc', items: [],
    });
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, boardId: 'b1', itemId: 'i1', approvalStatus: 'approved', reviewedBy: UID.client, reviewedByRole: 'client' });
    const b = storedBoard();
    expect(b.items[0]).toEqual({
      ...item1(), approvalStatus: 'approved',
      reviewedBy: UID.client, reviewedByName: 'Name client',
      reviewedByRole: 'client', reviewedAt: out.body.reviewedAt,
    });
    expect(typeof b.items[0].reviewedAt).toBe('string');
    expect(b.items[1]).toEqual(item2()); // sibling untouched
    expect(b.title).toBe('Kitchen Board');
    expect(b.orgId).toBe('org1');
    expect(b.updatedBy).toBe(UID.client);
  });

  test('all four review statuses land, including reset to pending', async () => {
    const app = makeApp();
    for (const approvalStatus of ['needsRevision', 'rejected', 'pending', 'approved']) {
      const out = await call(app, 'client', {}, { approvalStatus });
      expect(out.status).toBe(200);
      expect(storedBoard().items[0].approvalStatus).toBe(approvalStatus);
      expect(storedBoard().items[0].title).toBe('Tile A');
    }
  });

  test('non-owning client, sub, anon, unassigned PM/designer are denied, nothing written', async () => {
    const app = makeApp();
    expect((await call(app, 'clientOther')).status).toBe(403);
    expect((await call(app, 'sub')).status).toBe(403);
    expect((await call(app, 'pmOther')).status).toBe(403);
    expect((await call(app, 'designerOther')).status).toBe(403);
    expect((await call(app, 'anon')).status).toBe(401);
    expect(storedBoard().items[0]).toEqual(item1());
  });

  test('assigned designer/PM and GC may review through the same endpoint', async () => {
    const app = makeApp();
    expect((await call(app, 'designer', {}, { approvalStatus: 'needsRevision' })).status).toBe(200);
    expect(storedBoard().items[0].reviewedBy).toBe(UID.designer);
    expect((await call(app, 'pm', {}, { approvalStatus: 'approved' })).status).toBe(200);
    expect(storedBoard().items[0].reviewedByRole).toBe('projectManager');
    expect((await call(app, 'gc', { itemId: 'i2' }, { approvalStatus: 'rejected' })).status).toBe(200);
    expect(storedBoard().items[1].approvalStatus).toBe('rejected');
    expect(storedBoard().items[1].price).toBe(50);
  });

  test('invalid status and malformed ids are 400, nothing written', async () => {
    const app = makeApp();
    for (const body of [{}, { approvalStatus: 'Approved' }, { approvalStatus: 'maybe' }, { approvalStatus: 1 }, null]) {
      const out = await call(app, 'client', {}, body);
      expect(out.status).toBe(400);
      expect(out.body.code).toBe('INVALID_APPROVAL_STATUS');
    }
    for (const params of [{ boardId: 'a/b' }, { itemId: '..' }, { itemId: '' }, { boardId: ' b1' }]) {
      const out = await call(app, 'client', params);
      expect(out.status).toBe(400);
      expect(out.body.code).toBe('INVALID_ID');
    }
    expect(storedBoard().items[0]).toEqual(item1());
  });

  test('missing project/board/item are 404; duplicate item ids fail closed 409', async () => {
    const app = makeApp();
    expect((await call(app, 'client', { projectId: 'nope' })).status).toBe(404);
    const noBoard = await call(app, 'client', { boardId: 'nope' });
    expect(noBoard.status).toBe(404); expect(noBoard.body.code).toBe('BOARD_NOT_FOUND');
    const noItem = await call(app, 'client', { itemId: 'nope' });
    expect(noItem.status).toBe(404); expect(noItem.body.code).toBe('ITEM_NOT_FOUND');
    expect((await call(app, 'client', { boardId: 'bNoItems' })).status).toBe(404);
    const dup = await call(app, 'client', { boardId: 'bDup' });
    expect(dup.status).toBe(409); expect(dup.body.code).toBe('DUPLICATE_ITEM_ID');
    expect(storedBoard('bDup').items[0].approvalStatus).toBe('pending');
  });

  test('SSOT-promoted board is frozen for client and staff alike', async () => {
    const app = makeApp();
    for (const who of ['client', 'gc', 'designer'] as Who[]) {
      const out = await call(app, who, { boardId: 'bSsot' });
      expect(out.status).toBe(409);
      expect(out.body.code).toBe('BOARD_IN_SSOT');
    }
    expect(storedBoard('bSsot').items[0]).toEqual(item1());
  });

  test('pure helpers validate status/ids and preserve unknown item fields', () => {
    expect(isMoodBoardItemReviewStatus('approved')).toBe(true);
    expect(isMoodBoardItemReviewStatus('Approved')).toBe(false);
    expect(isValidMoodBoardPathId('b1')).toBe(true);
    expect(isValidMoodBoardPathId('a/b')).toBe(false);
    expect(isValidMoodBoardPathId('')).toBe(false);
    const legacy = { items: [{ id: 'x', approvalStatus: 'pending', futureField: { nested: [1, 2] } }] };
    const { item } = applyMoodBoardItemReview(
      legacy, 'x', 'approved', { uid: 'u1', name: null, role: 'client' }, '2026-12-20T00:00:00.000Z',
    );
    expect(item.futureField).toEqual({ nested: [1, 2] });
    expect(item.reviewedByName).toBeNull();
  });
});
