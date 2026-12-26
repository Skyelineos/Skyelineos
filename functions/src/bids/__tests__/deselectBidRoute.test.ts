/**
 * POST /api/bids/deselect — un-award / release pending-paperwork hold.
 * Fake Express + in-memory Firestore (awardBidRoute.test.ts pattern);
 * transactions buffer writes and apply on resolve, nothing on throw.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerDeselectBidRoute } from '../deselectBidRoute';

jest.mock('firebase-admin', () => {
  const verifyIdToken = jest.fn(async (token: string) => ({
    auth_time: 1796582401,
    uid: token.replace('tok-', ''),
    email: 'x@test.local',
  }));
  (globalThis as any).__mockAdmin = { verifyIdToken };
  return {
    auth: () => ({ verifyIdToken }),
    firestore: { FieldValue: { serverTimestamp: () => 'SERVER_TIMESTAMP' } },
  };
});
jest.mock('../../notifications/fireTrigger', () => ({ fireTrigger: jest.fn(async () => undefined) }));
jest.mock('../generatePoRoute', () => ({ generatePo: jest.fn(async () => 'po-1') }));

function makeDb(seed: Record<string, any>) {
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
      limit: () => q,
      get: async () => {
        const docs: any[] = [];
        for (const [key, data] of store.entries()) {
          if (!key.startsWith(`${path}/`) || key.slice(path.length + 1).includes('/')) continue;
          if (!filters.every(([f, v]) => data?.[f] === v)) continue;
          docs.push({ id: key.split('/').pop(), data: () => data, ref: docRef(key) });
        }
        return { docs, empty: docs.length === 0 };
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
        update: (ref: any, data: any) => writes.push(() => store.set(ref.path, { ...(store.get(ref.path) || {}), ...data })),
        set: (ref: any, data: any, opts?: any) => writes.push(() => store.set(ref.path, opts?.merge ? { ...(store.get(ref.path) || {}), ...data } : { ...data })),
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

function seed(over: Record<string, any> = {}): Record<string, any> {
  return {
    'users/gc-1': { role: 'gc' },
    'users/admin-1': { role: 'admin' },
    'users/pm-1': { role: 'projectManager' },
    'users/client-1': { role: 'client' },
    'projects/proj-1': { name: 'P', budget: { Electrical: 5000, Plumbing: 9000 } },
    'projects/proj-1/bidRequests/br-1': {
      trade: 'Electrical', status: 'awarded', awardedBidId: 'bid-1', paperworkMissingItems: [],
    },
    'bids/bid-1': {
      bidRequestId: 'br-1', projectId: 'proj-1', status: 'awarded', previousStatus: 'pending_review',
      totalAmount: 5000, trade: 'Electrical', awardedByUserId: 'gc-1', ownerDisputed: false,
    },
    'projects/proj-1/purchaseOrders/po-1': { bidId: 'bid-1', poNumber: 'PO-1', status: 'draft', amount: 5000 },
    'projects/proj-1/budgetItems/Electrical': { trade: 'Electrical', budgetedCost: 5000, source: 'bid_award', bidId: 'bid-1' },
    'estimates/est-1': {
      projectId: 'proj-1', status: 'approved',
      lineItems: [{ trade: 'Electrical', subCost: 5000, awardedBidId: 'bid-1' }, { trade: 'Plumbing', subCost: 9000, awardedBidId: 'bid-9' }],
    },
    'pendingSubAssignments/psa-1': { bidId: 'bid-1', status: 'pending' },
    ...over,
  };
}

let db: ReturnType<typeof makeDb>;
let handler: (req: any, res: any) => Promise<any>;
beforeEach(() => {
  db = makeDb(seed());
  const app: any = { post: (_p: string, h: any) => { handler = h; } };
  registerDeselectBidRoute(app, db as any);
});
async function call(body: any, uid?: string) {
  const res: any = {
    statusCode: 200, payload: undefined,
    status(c: number) { this.statusCode = c; return this; },
    json(p: any) { this.payload = p; return this; },
  };
  await handler({ body, headers: uid ? { authorization: `Bearer tok-${uid}` } : {} }, res);
  return res;
}

describe('POST /api/bids/deselect', () => {
  test('GC un-awards: bid reverts, request reopens, PO voided, budget/estimate unwound, audit stamped', async () => {
    const res = await call({ bidId: 'bid-1', projectId: 'proj-1', reason: 'sub backed out' }, 'gc-1');
    expect(res.statusCode).toBe(200);
    expect(res.payload).toMatchObject({ ok: true, fromStatus: 'awarded', revertStatus: 'pending_review', voidedPoCount: 1, deniedPendingCount: 1 });
    expect(db.store.get('bids/bid-1')).toMatchObject({
      status: 'pending_review', awardedAt: null, awardedByUserId: null,
      deselectedByUserId: 'gc-1', deselectReason: 'sub backed out',
      deselectedFromStatus: 'awarded', deselectCount: 1,
    });
    expect(db.store.get('projects/proj-1/bidRequests/br-1')).toMatchObject({
      status: 'open', awardedBidId: null, selectedBidId: null, paperworkMissingItems: [],
    });
    expect(db.store.get('projects/proj-1/purchaseOrders/po-1')).toMatchObject({
      status: 'void', voidReason: 'bid_deselected', voidedByUid: 'gc-1',
    });
    expect(db.store.get('projects/proj-1/budgetItems/Electrical')).toMatchObject({ budgetedCost: 0, source: 'bid_deselected' });
    expect(db.store.get('projects/proj-1').budget).toEqual({ Plumbing: 9000 });
    const lines = db.store.get('estimates/est-1').lineItems;
    expect(lines[0].awardedBidId).toBeNull();
    expect(lines[0].subCost).toBe(5000);
    expect(lines[1].awardedBidId).toBe('bid-9');
    expect(db.store.get('pendingSubAssignments/psa-1')).toMatchObject({ status: 'denied', denyReason: 'Bid deselected' });
  });

  test('selected-pending-paperwork: hold released, no PO needed, reverts to received', async () => {
    db = makeDb(seed({
      'bids/bid-1': {
        bidRequestId: 'br-1', projectId: 'proj-1', status: 'selected_pending_paperwork',
        previousStatus: 'received', totalAmount: 5000, paperworkMissingItems: ['W-9 tax form'],
      },
      'projects/proj-1/bidRequests/br-1': {
        trade: 'Electrical', status: 'selected_pending_paperwork', selectedBidId: 'bid-1',
        paperworkMissingItems: ['W-9 tax form'],
      },
    }));
    const app: any = { post: (_p: string, h: any) => { handler = h; } };
    registerDeselectBidRoute(app, db as any);
    const res = await call({ bidId: 'bid-1' }, 'admin-1');
    expect(res.statusCode).toBe(200);
    expect(db.store.get('bids/bid-1')).toMatchObject({ status: 'received', paperworkMissingItems: [], deselectedFromStatus: 'selected_pending_paperwork' });
    expect(db.store.get('projects/proj-1/bidRequests/br-1')).toMatchObject({ status: 'open', selectedBidId: null, paperworkMissingItems: [] });
  });

  test('PM and client cannot deselect (403); no token 401; nothing written', async () => {
    expect((await call({ bidId: 'bid-1' }, 'pm-1')).statusCode).toBe(403);
    expect((await call({ bidId: 'bid-1' }, 'client-1')).statusCode).toBe(403);
    expect((await call({ bidId: 'bid-1' })).statusCode).toBe(401);
    expect(db.store.get('bids/bid-1').status).toBe('awarded');
  });

  test('signed PO blocks with 409 and writes nothing', async () => {
    db.store.set('projects/proj-1/purchaseOrders/po-1', { bidId: 'bid-1', poNumber: 'PO-1', status: 'signed' });
    const res = await call({ bidId: 'bid-1' }, 'gc-1');
    expect(res.statusCode).toBe(409);
    expect(res.payload.error).toContain('signed');
    expect(db.store.get('bids/bid-1').status).toBe('awarded');
    expect(db.store.get('projects/proj-1/bidRequests/br-1').status).toBe('awarded');
  });

  test('invoice linked to the bid PO blocks with 409', async () => {
    db.store.set('financials/fin-1', { linkedPoId: 'po-1', amount: 1000 });
    const res = await call({ bidId: 'bid-1' }, 'gc-1');
    expect(res.statusCode).toBe(409);
    expect(res.payload.error).toContain('invoice');
    expect(db.store.get('bids/bid-1').status).toBe('awarded');
    expect(db.store.get('projects/proj-1/purchaseOrders/po-1').status).toBe('draft');
  });

  test('PO in an unknown/live status blocks with 409 (never silently voided)', async () => {
    db.store.set('projects/proj-1/purchaseOrders/po-1', { bidId: 'bid-1', poNumber: 'PO-1', status: 'paid' });
    const res = await call({ bidId: 'bid-1' }, 'gc-1');
    expect(res.statusCode).toBe(409);
    expect(db.store.get('projects/proj-1/purchaseOrders/po-1').status).toBe('paid');
    expect(db.store.get('bids/bid-1').status).toBe('awarded');
  });

  test('not-awarded bid → 409; request naming another winner → 409; project mismatch → 400', async () => {
    db.store.set('bids/bid-2', { bidRequestId: 'br-1', projectId: 'proj-1', status: 'received', totalAmount: 4000 });
    expect((await call({ bidId: 'bid-2' }, 'gc-1')).statusCode).toBe(409);
    db.store.set('projects/proj-1/bidRequests/br-1', { trade: 'Electrical', status: 'awarded', awardedBidId: 'bid-other' });
    expect((await call({ bidId: 'bid-1' }, 'gc-1')).statusCode).toBe(409);
    expect((await call({ bidId: 'bid-1', projectId: 'proj-2' }, 'gc-1')).statusCode).toBe(400);
    expect(db.store.get('bids/bid-1').status).toBe('awarded');
  });
});
