/**
 * Purchase authorization route: server guards missing vendor / unknown
 * price / changed-since-approval; staff only; identity from auth.
 * RUN: ./node_modules/.bin/jest --config functions/jest.config.cjs \
 *        functions/src/projects/__tests__/selectionPurchaseRoute.test.ts --runInBand
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import {
  registerSelectionPurchaseRoute,
  purchaseAuthorizationBlockers,
  knownSelectionPrice,
} from '../selectionPurchaseRoute';

jest.mock('firebase-admin', () => {
  const firestoreFn: any = () => (globalThis as any).__fakeDb;
  firestoreFn.FieldValue = {
    serverTimestamp: () => 'SERVER_TIMESTAMP',
    delete: () => '__DELETE__',
  };
  firestoreFn.FieldPath = { documentId: () => '__name__' };
  return { firestore: firestoreFn, auth: () => ({}), messaging: () => ({ send: async () => 'noop' }) };
});

// --- Fake Firestore ---------------------------------------------------------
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


const UID = { gc: 'u-gc', pm: 'u-pm', designer: 'u-designer', client: 'u-client' } as const;
type Who = keyof typeof UID;
const ROLE: Record<Who, string> = { gc: 'gc', pm: 'projectManager', designer: 'designer', client: 'client' };

function approved(extra: Record<string, any> = {}) {
  return {
    itemName: 'Tile', room: 'Kitchen', category: 'Tile', vendor: 'TileCo',
    sku: 'T-1', manufacturer: 'Acme', unitPrice: 100, quantity: 10,
    selectedAmount: 1000, leadTimeDays: 14,
    pipelineStatus: 'approved', clientApprovalStatus: 'Approved', status: 'approved',
    locked: false, purchaseAuthorization: 'not_authorized', ...extra,
  };
}
function seed() {
  const s: Record<string, any> = {};
  for (const who of Object.keys(UID) as Who[]) s[`users/${UID[who]}`] = { role: ROLE[who], name: `Name ${who}` };
  s['users/u-client'].linkedContactId = 'contact-client';
  s['projects/projA'] = { name: 'Gardanier', assignedUserIds: [UID.pm, UID.designer], assignedDesignerId: UID.designer, clientIds: ['contact-client'] };
  s['contacts/contact-client'] = { linkedUserId: UID.client };
  s['projects/projA/selections/ok'] = approved();
  s['projects/projA/selections/noVendor'] = approved({ vendor: null });
  s['projects/projA/selections/noPrice'] = approved({ selectedAmount: null, unitPrice: null, pricingState: 'unknown' });
  s['projects/projA/selections/zeroUnknown'] = approved({ selectedAmount: 0, unitPrice: 0 });
  s['projects/projA/selections/zeroConfirmed'] = approved({ selectedAmount: 0, unitPrice: null, pricingComplete: true });
  s['projects/projA/selections/proposed'] = approved({ pipelineStatus: 'proposed', clientApprovalStatus: 'Checking w/ Client', status: 'pending_approval' });
  s['projects/projA/selections/changed'] = approved({ vendor: 'OtherCo' });
  s['projects/projA/selections/changed/internal/data'] = {
    approvalHistory: [{ version: 1, approvedBy: 'u-client', snapshot: {
      itemName: 'Tile', room: 'Kitchen', category: 'Tile', vendor: 'TileCo', sku: 'T-1',
      manufacturer: 'Acme', unitPrice: 100, quantity: 10, selectedAmount: 1000, leadTimeDays: 14 } }],
  };
  s['projects/projA/selections/already'] = approved({ purchaseAuthorization: 'authorized' });
  return s;
}
let db: ReturnType<typeof makeFakeDb>;
beforeEach(() => { db = makeFakeDb(seed()); (globalThis as any).__fakeDb = db; });

type Handler = (req: any, res: any, next: any) => any;
function makeApp() {
  const routes = new Map<string, Handler[]>();
  const app: any = { routes, post: (path: string, ...h: Handler[]) => routes.set(`POST ${path}`, h) };
  registerSelectionPurchaseRoute(app, db as any);
  return app;
}
async function call(app: any, who: Who | 'anon', selectionId: string, body: any = {}) {
  const handlers = app.routes.get('POST /api/projects/:projectId/selections/:selectionId/authorize-purchase');
  const req: any = { params: { projectId: 'projA', selectionId }, body, query: {}, headers: {} };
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
const sel = (id: string) => db.store.get(`projects/projA/selections/${id}`);

describe('authorize-purchase', () => {
  test('gc/pm authorize approved+vendor+price; identity from auth, audit internal', async () => {
    const app = makeApp();
    const out = await call(app, 'gc', 'ok', { purchaseAuthorizedBy: 'forged', vendor: 'Forged' });
    expect(out.status).toBe(200);
    expect(sel('ok').purchaseAuthorization).toBe('authorized');
    expect(sel('ok').purchaseAuthorizedBy).toBe('u-gc');
    expect(db.store.get('projects/projA/selections/ok/internal/data').purchaseAuthorizationAudit.vendor).toBe('TileCo');
    expect((await call(app, 'pm', 'zeroConfirmed')).status).toBe(200);
  });
  test('designer/client/anon cannot authorize', async () => {
    const app = makeApp();
    expect((await call(app, 'designer', 'ok')).status).toBe(403);
    expect((await call(app, 'client', 'ok')).status).toBe(403);
    expect((await call(app, 'anon', 'ok')).status).toBe(401);
    expect(sel('ok').purchaseAuthorization).toBe('not_authorized');
  });
  test('missing vendor / unknown price / unconfirmed zero block 409, nothing stamped', async () => {
    const app = makeApp();
    const a = await call(app, 'gc', 'noVendor');
    expect(a.status).toBe(409); expect(a.body.code).toBe('MISSING_VENDOR');
    const b = await call(app, 'gc', 'noPrice');
    expect(b.status).toBe(409); expect(b.body.code).toBe('UNKNOWN_PRICE');
    const c = await call(app, 'gc', 'zeroUnknown');
    expect(c.status).toBe(409); expect(c.body.code).toBe('UNKNOWN_PRICE');
    for (const id of ['noVendor', 'noPrice', 'zeroUnknown'])
      expect(sel(id).purchaseAuthorization).toBe('not_authorized');
  });
  test('proposed / changed-since-approval / already-authorized block', async () => {
    const app = makeApp();
    expect((await call(app, 'gc', 'proposed')).body.code).toBe('NOT_APPROVED');
    const changed = await call(app, 'gc', 'changed');
    expect(changed.status).toBe(409); expect(changed.body.code).toBe('CHANGED_SINCE_APPROVAL');
    expect((await call(app, 'gc', 'already')).body.code).toBe('ALREADY_AUTHORIZED');
    expect((await call(app, 'gc', 'missing')).status).toBe(404);
  });
  test('pure blockers: option vendor/price and items vendor/price', () => {
    expect(knownSelectionPrice({ pricingState: 'unknown', selectedAmount: 500 })).toBeNull();
    expect(purchaseAuthorizationBlockers(approved({
      vendor: null, selectedAmount: null, unitPrice: null,
      selectedOptionId: 'o1', options: [{ id: 'o1', vendor: 'OptCo', totalCost: 250 }],
    }))).toEqual([]);
    expect(purchaseAuthorizationBlockers(approved({
      vendor: null, selectedAmount: null, unitPrice: null,
      items: [{ status: 'approved', vendor: 'ItemCo', totalCost: 10 }, { status: 'approved', totalCost: 0 }],
    })).map((b) => b.code)).toContain('UNKNOWN_PRICE');
  });
});
