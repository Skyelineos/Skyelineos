/**
 * POST /api/projects/:projectId/selections/:selectionId/deselect
 * GC/admin reset of an approved selection; pending overage CO voided
 * in the same transaction, approved CO blocks. Fake pattern mirrors
 * p0Round5Routes.test.ts.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerSelectionApproveRoute } from '../selectionApproveRoute';

jest.mock('firebase-admin/firestore', () => ({
  FieldValue: {
    serverTimestamp: () => 'SERVER_TIMESTAMP',
    delete: () => ({ __delete: true }),
  },
}));

jest.mock('firebase-admin', () => {
  const firestoreFn: any = () => (globalThis as any).__fakeDb;
  firestoreFn.FieldValue = {
    serverTimestamp: () => 'SERVER_TIMESTAMP',
    delete: () => ({ __delete: true }),
  };
  return { firestore: firestoreFn, auth: () => ({}) };
});

function makeFakeDb(seed: Record<string, any>) {
  const store = new Map<string, any>(Object.entries(seed));
  const docRef = (path: string): any => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return { id: path.split('/').pop(), exists: data !== undefined, data: () => data, ref: docRef(path) };
    },
    set: async (data: any, opts?: any) => store.set(path, opts?.merge ? { ...(store.get(path) || {}), ...data } : { ...data }),
    update: async (data: any) => store.set(path, { ...(store.get(path) || {}), ...data }),
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const queryRef = (path: string, filters: Array<[string, any]>): any => {
    const q: any = {
      where: (f: string, _op: string, v: any) => queryRef(path, [...filters, [f, v]]),
      orderBy: () => q,
      limit: () => q,
      get: async () => {
        const docs: any[] = [];
        for (const [key, data] of store.entries()) {
          if (!key.startsWith(`${path}/`) || key.slice(path.length + 1).includes('/')) continue;
          if (!filters.every(([f, v]) => data?.[f] === v)) continue;
          docs.push({ id: key.split('/').pop(), data: () => data, ref: docRef(key) });
        }
        return { docs, empty: docs.length === 0, size: docs.length };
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
      const apply = (path: string, data: any, merge: boolean) => {
        const next = merge ? { ...(store.get(path) || {}) } : {};
        for (const [k, v] of Object.entries(data)) {
          if ((v as any)?.__delete) delete next[k];
          else next[k] = v;
        }
        store.set(path, next);
      };
      const tx = {
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any, opts?: any) => writes.push(() => apply(ref.path, data, !!opts?.merge)),
        update: (ref: any, data: any) => writes.push(() => apply(ref.path, data, true)),
      };
      const out = await fn(tx);
      writes.forEach((w) => w());
      return out;
    });
    lock = run.catch(() => undefined);
    return run;
  };
  return { store, collection: (n: string) => collectionRef(n), runTransaction };
}

type Handler = (req: any, res: any, next: any) => any;
function makeApp() {
  const routes = new Map<string, Handler[]>();
  const reg = (m: string) => (path: string, ...handlers: Handler[]) => { routes.set(`${m} ${path}`, handlers); };
  return { routes, get: reg('GET'), post: reg('POST'), patch: reg('PATCH') };
}
async function call(app: ReturnType<typeof makeApp>, key: string, req: any) {
  const handlers = app.routes.get(key);
  if (!handlers) throw new Error(`route not registered: ${key}`);
  let status = 200; let body: any;
  const res: any = {
    status(c: number) { status = c; return res; },
    json(b: any) { body = b; return res; },
  };
  // Middleware may call next() without returning its promise
  // (requireProjectAccess) — track every handler promise like
  // p0Round5Routes.test.ts does.
  const pending: Promise<unknown>[] = [];
  let i = 0;
  const next = (): Promise<void> => {
    const h = handlers[i++];
    if (!h) return Promise.resolve();
    const p = Promise.resolve(h(req, res, next));
    pending.push(p);
    return p.then(() => undefined);
  };
  next();
  for (let settled = 0; settled < pending.length; settled++) await pending[settled];
  return { status, body };
}
const reqAs = (uid: string, role: string, body: any = {}) => ({
  params: { projectId: 'projA', selectionId: 'sel1' },
  body, headers: {}, query: {},
  user: { uid, email: `${uid}@test.local`, email_verified: true },
  userProfile: { role, name: `Name ${uid}`, email: `${uid}@test.local` },
});

const KEY = 'POST /api/projects/:projectId/selections/:selectionId/deselect';
let db: ReturnType<typeof makeFakeDb>;
let app: ReturnType<typeof makeApp>;
function seed(over: Record<string, any> = {}) {
  return {
    'users/u-gc': { role: 'gc', name: 'GC' },
    'users/u-client': { role: 'client', name: 'Client' },
    'projects/projA': { name: 'Alpha', assignedUserIds: [], clientIds: [] },
    'projects/projA/selections/sel1': {
      room: 'Kitchen', category: 'Tile', allowanceAmount: 1000, locked: false,
      status: 'pending_change_order', clientApprovalStatus: 'Approved',
      selectedOptionId: 'opt1', changeOrderId: 'co1', approvedOverage: 2000,
      approvedBy: 'u-client', items: [{ id: 'i1', status: 'approved', totalCost: 3000 }],
    },
    'changeOrders/co1': {
      projectId: 'projA', amount: 2000, status: 'pending', origin: 'server',
      contractAmountApplied: false, sourceSelectionId: 'sel1',
    },
    ...over,
  };
}
beforeEach(() => {
  db = makeFakeDb(seed());
  (globalThis as any).__fakeDb = db;
  app = makeApp();
  registerSelectionApproveRoute(app as any, db as any);
});

describe('selection deselect', () => {
  test('GC deselects: selection back to builder review, pending CO voided, audit stamped', async () => {
    const out = await call(app, KEY, reqAs('u-gc', 'gc', { reason: 'client changed mind' }));
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ deselected: true, alreadyDeselected: false, voidedChangeOrderId: 'co1' });
    expect(db.store.get('projects/projA/selections/sel1')).toMatchObject({
      status: 'pending_approval', clientApprovalStatus: 'Checking w/ Builder',
      selectedOptionId: null, previousSelectedOptionId: 'opt1', changeOrderId: null,
      approvedOverage: 0, approvedBy: null, deselectedBy: 'u-gc', deselectReason: 'client changed mind',
    });
    expect(db.store.get('projects/projA/selections/sel1').items[0].status).toBe('proposed');
    expect(db.store.get('changeOrders/co1')).toMatchObject({ status: 'voided', decidedBy: 'u-gc', contractAmountApplied: false });
  });

  test('replay after deselect is idempotent 200', async () => {
    await call(app, KEY, reqAs('u-gc', 'gc'));
    const out = await call(app, KEY, reqAs('u-gc', 'gc'));
    expect(out.status).toBe(200);
    expect(out.body.alreadyDeselected).toBe(true);
    expect(db.store.get('projects/projA/selections/sel1').deselectCount).toBe(1);
  });

  test('client cannot deselect (403), selection untouched', async () => {
    const out = await call(app, KEY, reqAs('u-client', 'client'));
    expect(out.status).toBe(403);
    expect(db.store.get('projects/projA/selections/sel1').clientApprovalStatus).toBe('Approved');
    expect(db.store.get('changeOrders/co1').status).toBe('pending');
  });

  test('approved CO blocks with 409 (void CO first), nothing written', async () => {
    db.store.set('changeOrders/co1', { ...db.store.get('changeOrders/co1'), status: 'approved', contractAmountApplied: true });
    const out = await call(app, KEY, reqAs('u-gc', 'gc'));
    expect(out.status).toBe(409);
    expect(out.body.error).toContain('void that change order first');
    expect(db.store.get('projects/projA/selections/sel1').status).toBe('pending_change_order');
  });

  test('CO in an unknown/live status blocks with 409 (never orphaned)', async () => {
    db.store.set('changeOrders/co1', { ...db.store.get('changeOrders/co1'), status: 'submitted' });
    const out = await call(app, KEY, reqAs('u-gc', 'gc'));
    expect(out.status).toBe(409);
    expect(db.store.get('projects/projA/selections/sel1').changeOrderId).toBe('co1');
  });

  test('locked approved selection → 403; never-approved → 409', async () => {
    db.store.set('projects/projA/selections/sel1', { ...db.store.get('projects/projA/selections/sel1'), locked: true });
    expect((await call(app, KEY, reqAs('u-gc', 'gc'))).status).toBe(403);
    db.store.set('projects/projA/selections/sel1', {
      room: 'Kitchen', locked: false, status: 'pending_approval', clientApprovalStatus: 'Checking w/ Client',
    });
    expect((await call(app, KEY, reqAs('u-gc', 'gc'))).status).toBe(409);
  });
});

const APPROVE_KEY = 'POST /api/projects/:projectId/selections/:selectionId/approve';

describe('fulfillment guard (ordered/delivered/installed) + internal history', () => {
  const orderedSel = (over: Record<string, any> = {}) => ({
    ...db.store.get('projects/projA/selections/sel1'),
    pipelineStatus: 'ordered',
    purchaseAuthorization: 'authorized',
    ...over,
  });

  test.each(['ordered', 'delivered', 'installed'])(
    'deselect/reopen of %s selection → 409, nothing written',
    async (pipelineStatus) => {
      db.store.set('projects/projA/selections/sel1', orderedSel({ pipelineStatus }));
      const out = await call(app, KEY, reqAs('u-gc', 'gc'));
      expect(out.status).toBe(409);
      expect(out.body.error).toContain(pipelineStatus);
      expect(db.store.get('projects/projA/selections/sel1').pipelineStatus).toBe(pipelineStatus);
      expect(db.store.get('changeOrders/co1').status).toBe('pending');
    },
  );

  test('legacy designStatus ordered (no pipelineStatus) also blocks reopen', async () => {
    const sel = orderedSel({ designStatus: 'ordered' });
    delete sel.pipelineStatus;
    db.store.set('projects/projA/selections/sel1', sel);
    expect((await call(app, KEY, reqAs('u-gc', 'gc'))).status).toBe(409);
  });

  test('explicit staffOverride reopens an ordered selection and stamps the override', async () => {
    db.store.set('projects/projA/selections/sel1', orderedSel());
    const out = await call(app, KEY, reqAs('u-gc', 'gc', { staffOverride: true }));
    expect(out.status).toBe(200);
    const sel = db.store.get('projects/projA/selections/sel1');
    expect(sel.pipelineStatus).toBe('proposed');
    expect(sel.deselectPipelineOverride.fromPipelineStatus).toBe('ordered');
    expect(sel.deselectPipelineOverride.byUid).toBe('u-gc');
  });

  test('approve of ordered selection → 409 even for GC without override; client cannot override', async () => {
    db.store.set('projects/projA', {
      name: 'Alpha', assignedUserIds: [], clientIds: [], clientUid: 'u-client',
    });
    db.store.set('projects/projA/selections/sel1', orderedSel());
    expect((await call(app, APPROVE_KEY, reqAs('u-gc', 'gc'))).status).toBe(409);
    expect(
      (await call(app, APPROVE_KEY, reqAs('u-client', 'client', { staffOverride: true }))).status,
    ).toBe(409);
    expect(db.store.get('projects/projA/selections/sel1').pipelineStatus).toBe('ordered');
  });

  test('approve writes approvalHistory to internal/data only, folds legacy main history', async () => {
    db.store.set('projects/projA', {
      name: 'Alpha', assignedUserIds: [], clientIds: [], clientUid: 'u-client',
    });
    db.store.set('projects/projA/selections/sel1', {
      room: 'Kitchen', category: 'Tile', itemName: 'Leona', vendor: 'TileCo',
      sku: 'T-1', manufacturer: 'Acme', unitPrice: 12.5, quantity: 200,
      allowanceAmount: 5000, locked: false, pipelineStatus: 'proposed',
      status: 'pending_approval', clientApprovalStatus: 'Checking w/ Client',
      approvalVersion: 1,
      // Legacy history still on the client-readable main doc.
      approvalHistory: [{
        version: 1, approvedBy: 'u-client', approvedByName: 'Client',
        approvedAt: '2026-12-01T00:00:00.000Z', snapshot: { sku: 'OLD' },
      }],
      items: [{ id: 'i1', status: 'proposed', totalCost: 4000 }],
    });
    const out = await call(app, APPROVE_KEY, reqAs('u-client', 'client'));
    expect(out.status).toBe(200);
    // Client response carries no history / authorization stamps.
    expect(out.body).not.toHaveProperty('approvalHistory');
    expect(out.body).not.toHaveProperty('purchaseAuthorizedBy');
    const main = db.store.get('projects/projA/selections/sel1');
    expect(main).not.toHaveProperty('approvalHistory');
    expect(main.approvalVersion).toBe(2);
    expect(main.pipelineStatus).toBe('approved');
    const internal = db.store.get('projects/projA/selections/sel1/internal/data');
    expect(internal.approvalHistory).toHaveLength(2);
    expect(internal.approvalHistory[0].snapshot.sku).toBe('OLD');
    expect(internal.approvalHistory[1].version).toBe(2);
    expect(internal.approvalHistory[1].snapshot).toMatchObject({
      vendor: 'TileCo', sku: 'T-1', manufacturer: 'Acme', unitPrice: 12.5,
    });
    expect(internal.approvedByEmail).toBe('u-client@test.local');
  });
});
