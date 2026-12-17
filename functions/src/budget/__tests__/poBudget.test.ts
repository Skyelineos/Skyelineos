/**
 * POs tied to budget: commitment math, over-budget block at issue,
 * AP-invoice matching decrement, and vendor-pricing isolation.
 */
import { describe, test, expect, jest } from '@jest/globals';
import {
  dollarsToCents, resolveBudgetSlot, computeBudgetLines,
  evaluatePoBudget, summarizePoInvoices, registerPoBudgetRoutes,
} from '../poBudget';
import { generatePo, registerPoRoutes, bidPoDocId } from '../../bids/generatePoRoute';
import { registerApRoutes } from '../../ap/apRoutes';

jest.mock('firebase-admin', () => ({
  firestore: Object.assign(() => (globalThis as any).__fakeDb, {
    FieldValue: {
      serverTimestamp: () => 'SERVER_TIMESTAMP',
      arrayUnion: (v: any) => ({ __arrayUnion: v }),
      delete: () => ({ __delete: true }),
    },
    Timestamp: { now: () => 'NOW' },
  }),
}));
jest.mock('resend', () => ({ Resend: class { emails = { send: async () => ({}) }; } }));
jest.mock('../../ap/invoiceEmailScanner', () => ({ scanInvoices: jest.fn() }));
jest.mock('../../ap/pdfExtractor', () => ({ extractInvoiceFromStoragePath: jest.fn() }));
jest.mock('../../qbo/expenseSync', () => ({ pushDrawToQbo: jest.fn() }));

// ── Fake Firestore + Express (same pattern as apProjectId.test) ────────────

function makeDb(seed: Record<string, any> = {}) {
  const store = new Map<string, any>(Object.entries(seed));
  let autoId = 0;
  const docRef = (path: string): any => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return {
        id: path.split('/').pop(), exists: data !== undefined,
        data: () => data, ref: docRef(path),
      };
    },
    set: async (data: any) => { store.set(path, { ...data }); },
    create: async (data: any) => {
      if (store.has(path)) {
        const e: any = new Error('Document already exists'); e.code = 6; throw e;
      }
      store.set(path, { ...data });
    },
    update: async (data: any) => {
      store.set(path, { ...(store.get(path) || {}), ...data });
    },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const collectionRef = (path: string): any => {
    const query = (filters: Array<[string, any]>, limitN: number | null): any => ({
      where: (field: string, _op: string, value: any) =>
        query([...filters, [field, value]], limitN),
      limit: (n: number) => query(filters, n),
      orderBy: () => query(filters, limitN),
      get: async () => {
        let docs = Array.from(store.entries())
          .filter(([p]) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'))
          .filter(([, data]) => filters.every(([f, v]) =>
            Array.isArray(v) ? v.includes(data?.[f]) : data?.[f] === v))
          .map(([p, data]) => ({
            id: p.split('/').pop() as string, exists: true,
            data: () => data, ref: docRef(p),
          }));
        if (limitN != null) docs = docs.slice(0, limitN);
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    });
    return {
      doc: (id: string) => docRef(`${path}/${id}`),
      add: async (data: any) => {
        const id = `auto-${++autoId}`;
        store.set(`${path}/${id}`, { ...data });
        return docRef(`${path}/${id}`);
      },
      where: (field: string, _op: string, value: any) =>
        query([[field, value]], null),
      orderBy: () => query([], null),
      get: () => query([], null).get(),
    };
  };
  return {
    store,
    collection: (name: string) => collectionRef(name),
    runTransaction: async (fn: (tx: any) => Promise<any>) => fn({
      get: async (ref: any) => ref.get(),
      update: async (ref: any, data: any) => ref.update(data),
      set: async (ref: any, data: any) => ref.set(data),
    }),
  };
}

type Handler = (req: any, res: any, next: () => void) => any;

function makeApp() {
  const routes = new Map<string, Handler[]>();
  const register = (method: string) => (path: string, ...h: Handler[]) => {
    routes.set(`${method} ${path}`, h);
  };
  const app = {
    get: register('GET'), post: register('POST'), patch: register('PATCH'),
  };
  const invoke = async (
    method: string, path: string, req: Record<string, any>,
  ) => {
    const handlers = routes.get(`${method} ${path}`)!;
    let statusCode = 200; let payload: any;
    const res: any = {
      status: (c: number) => { statusCode = c; return res; },
      json: (d: any) => { payload = d; return res; },
    };
    const fullReq: any = {
      user: { uid: 'tyler-1', email: 'tyler@test.local', email_verified: true },
      userProfile: { role: 'gc', name: 'Tyler' },
      params: {}, body: {}, query: {}, headers: {},
      ...req,
    };
    for (const handler of handlers) {
      let advanced = false;
      await handler(fullReq, res, () => { advanced = true; });
      if (!advanced) break;
    }
    return { statusCode, payload };
  };
  return { app, invoke };
}

const SLOT = {
  id: 'slot-framing', trade: 'Framing', costCode: null,
  baselineCents: 10000000, status: 'placeholder', awardedCents: null,
}; // $100,000 baseline

describe('pure commitment math', () => {
  test('dollarsToCents converts, rejects corrupt money', () => {
    expect(dollarsToCents(1250.5)).toBe(125050);
    expect(dollarsToCents(0)).toBe(0);
    expect(dollarsToCents(-5)).toBeNull();
    expect(dollarsToCents('100')).toBeNull();
    expect(dollarsToCents(NaN)).toBeNull();
    expect(dollarsToCents(undefined)).toBeNull();
  });

  test('resolveBudgetSlot: exact, ambiguous, missing, cost-code mismatch', () => {
    const slots = [
      { id: 'a', trade: 'Framing', costCode: '06-100' },
      { id: 'b', trade: 'Framing', costCode: '06-200' },
      { id: 'c', trade: 'Roofing', costCode: null },
    ];
    expect(resolveBudgetSlot(slots, 'framing', '06-200').slot?.id).toBe('b');
    expect(resolveBudgetSlot(slots, 'Framing').reason).toBe('ambiguous_budget_line');
    expect(resolveBudgetSlot(slots, 'Framing', '99-999').reason).toBe('no_budget_line');
    expect(resolveBudgetSlot(slots, 'Plumbing').reason).toBe('no_budget_line');
    expect(resolveBudgetSlot(slots, 'Roofing').slot?.id).toBe('c');
  });

  test('computeBudgetLines: committed/pending/actual/remaining, no double count', () => {
    const pos = [
      { id: 'po1', trade: 'Framing', status: 'signed', amount: 60000 },
      { id: 'po2', trade: 'Framing', status: 'sent', amount: 20000 },
      { id: 'po3', trade: 'Framing', status: 'draft', amount: 50000 },
      { id: 'po4', trade: 'Framing', status: 'void', amount: 99999 },
      { id: 'po5', trade: 'Plumbing', status: 'signed', amount: 7000 },
    ];
    const invoices = [
      // Matched to po1: decrements commitment, counts once as actual.
      { id: 'i1', matchedPoId: 'po1', trade: 'Framing', amount: 25000, status: 'approved', paymentStatus: 'paid', paidAmount: 25000 },
      // Unmatched framing invoice: actual against the line.
      { id: 'i2', trade: 'framing', amount: 5000, status: 'approved', paymentStatus: 'unpaid' },
      // Rejected never counts.
      { id: 'i3', matchedPoId: 'po1', trade: 'Framing', amount: 40000, status: 'rejected', paymentStatus: 'unpaid' },
    ];
    const { lines, unassignedPos } = computeBudgetLines([SLOT], pos, invoices);
    const line = lines[0];
    expect(line.budgetCents).toBe(10000000);
    expect(line.budgetSource).toBe('baseline');
    expect(line.committedCents).toBe(6000000);
    expect(line.pendingCents).toBe(2000000);
    expect(line.actualCents).toBe(3000000); // 25k matched + 5k unmatched
    expect(line.paidCents).toBe(2500000);
    // Exposure: max(60k,25k) + 20k pending + 5k unmatched = 85k.
    expect(line.exposureCents).toBe(8500000);
    expect(line.remainingCents).toBe(1500000);
    expect(line.overBudget).toBe(false);
    expect(unassignedPos.map((p) => p.id)).toEqual(['po5']);
    const po1 = line.pos.find((p) => p.id === 'po1');
    expect(po1.remainingCommitmentCents).toBe(3500000);
  });

  test('over-invoiced PO exposes invoiced amount; awarded slot budget wins', () => {
    const slot = { ...SLOT, status: 'awarded', awardedCents: 5000000 };
    const pos = [{ id: 'po1', trade: 'Framing', status: 'signed', amount: 50000 }];
    const invoices = [
      { id: 'i1', matchedPoId: 'po1', amount: 58000, status: 'approved', paymentStatus: 'partial', paidAmount: 10000 },
    ];
    const { lines } = computeBudgetLines([slot], pos, invoices);
    expect(lines[0].budgetCents).toBe(5000000);
    expect(lines[0].budgetSource).toBe('awarded');
    expect(lines[0].exposureCents).toBe(5800000);
    expect(lines[0].remainingCents).toBe(-800000);
    expect(lines[0].overBudget).toBe(true);
    expect(lines[0].paidCents).toBe(1000000);
    expect(lines[0].pos[0].overInvoicedCents).toBe(800000);
  });

  test('evaluatePoBudget: within / over / no line (unknown, not zero)', () => {
    const pos = [{ id: 'po1', trade: 'Framing', status: 'signed', amount: 80000 }];
    const within = evaluatePoBudget([SLOT], pos, [],
      { id: 'po2', trade: 'Framing', amount: 15000, status: 'draft' });
    expect(within.status).toBe('within');
    expect(within.remainingAfterCents).toBe(500000);
    const over = evaluatePoBudget([SLOT], pos, [],
      { id: 'po2', trade: 'Framing', amount: 25000, status: 'draft' });
    expect(over.status).toBe('over');
    expect(over.overByCents).toBe(500000);
    const none = evaluatePoBudget([SLOT], pos, [],
      { id: 'po9', trade: 'Plumbing', amount: 25000, status: 'draft' });
    expect(none.status).toBe('no_budget_line');
    expect(none.budgetCents).toBeNull();
  });

  test('invoices matched to draft/void POs still count as actual', () => {
    const pos = [
      { id: 'po1', trade: 'Framing', status: 'draft', amount: 60000 },
      { id: 'po2', trade: 'Framing', status: 'void', amount: 60000 },
    ];
    const invoices = [
      { id: 'i1', matchedPoId: 'po1', trade: 'Framing', amount: 10000, status: 'approved', paymentStatus: 'paid' },
      { id: 'i2', matchedPoId: 'po2', trade: 'Framing', amount: 5000, status: 'approved', paymentStatus: 'unpaid' },
    ];
    const { lines } = computeBudgetLines([SLOT], pos, invoices);
    expect(lines[0].committedCents).toBe(0);
    expect(lines[0].actualCents).toBe(1500000);
    expect(lines[0].exposureCents).toBe(1500000);
    expect(lines[0].remainingCents).toBe(8500000);
  });

  test('unknown PO status counts as pending; orphan matched invoice is actual', () => {
    const pos = [{ id: 'po1', trade: 'Framing', status: 'acknowledged', amount: 30000 }];
    const invoices = [
      { id: 'i1', matchedPoId: 'po-deleted', trade: 'Framing', amount: 7000, status: 'approved', paymentStatus: 'unpaid' },
    ];
    const { lines } = computeBudgetLines([SLOT], pos, invoices);
    expect(lines[0].pendingCents).toBe(3000000);
    expect(lines[0].actualCents).toBe(700000);
    expect(lines[0].exposureCents).toBe(3700000);
  });

  test('summarizePoInvoices excludes rejected, partial paid subset', () => {
    const c = summarizePoInvoices({ amount: 10000 }, [
      { id: 'a', amount: 4000, status: 'approved', paymentStatus: 'paid' },
      { id: 'b', amount: 3000, status: 'approved', paymentStatus: 'partial', paidAmount: 1000 },
      { id: 'c', amount: 9000, status: 'rejected', paymentStatus: 'paid' },
    ]);
    expect(c.invoicedCents).toBe(700000);
    expect(c.paidCents).toBe(500000);
    expect(c.remainingCommitmentCents).toBe(300000);
    expect(c.matchedInvoiceIds).toEqual(['a', 'b']);
  });
});

function seedProject(extra: Record<string, any> = {}) {
  return makeDb({
    'projects/p1': { name: 'Gardanier Residence', assignedUserIds: ['pm-1', 'sub-1', 'client-1'] },
    'projects/p1/tradeBudgets/slot-framing': { ...SLOT, projectId: 'p1' },
    ...extra,
  });
}

describe('generatePo budget stamp', () => {
  test('stamps amountCents, slot, and over-budget snapshot', async () => {
    const db = seedProject({
      'projects/p1/purchaseOrders/po-old': {
        trade: 'Framing', status: 'signed', amount: 90000, vendorName: 'Old',
      },
    });
    (globalThis as any).__fakeDb = db;
    const result = await generatePo(db as any, {
      projectId: 'p1', bidId: 'bid-1', awardedSubUid: 'sub-1', awardedByUid: 'gc-1',
      bid: { trade: 'Framing', totalAmount: 20000, subName: 'Acme', subEmail: 'a@test.local' },
    });
    expect(result.existing).toBe(false);
    expect(result.budgetStatus).toBe('over');
    expect(result.budgetSlotId).toBe('slot-framing');
    const po = db.store.get(`projects/p1/purchaseOrders/${result.poId}`);
    expect(po.poNumber).toBe(result.poNumber);
    // Audit stamps: PO exists because this bid was awarded, by gc-1.
    expect(po.source).toBe('bid_award');
    expect(po.createdByUid).toBe('gc-1');
    expect(po.awardedSubUid).toBe('sub-1');
    expect(po.bidId).toBe('bid-1');
    expect(po.amountCents).toBe(2000000);
    expect(po.budgetSlotId).toBe('slot-framing');
    expect(po.budgetCheck.status).toBe('over'); // 90k committed + 20k > 100k
    expect(po.budgetCheck.overByCents).toBe(1000000);
    expect(po.remainingCommitmentCents).toBe(2000000);
    expect(po.invoicedCents).toBe(0);
  });

  test('idempotent per bid: second generatePo reuses the live PO, no duplicate', async () => {
    const db = seedProject();
    (globalThis as any).__fakeDb = db;
    const input = {
      projectId: 'p1', bidId: 'bid-9', awardedSubUid: 'sub-1', awardedByUid: 'gc-1',
      bid: { trade: 'Framing', totalAmount: 50000, subName: 'Acme', subEmail: 'a@test.local' },
    };
    const first = await generatePo(db as any, input);
    const second = await generatePo(db as any, input);
    expect(second.existing).toBe(true);
    expect(second.poId).toBe(first.poId);
    expect(second.poNumber).toBe(first.poNumber);
    const pos = [...db.store.keys()].filter((k) => k.startsWith('projects/p1/purchaseOrders/'));
    expect(pos).toHaveLength(1);
  });

  test('voided PO (deselect) does not block a fresh PO on re-award', async () => {
    const db = seedProject({
      'projects/p1/purchaseOrders/po-void': {
        trade: 'Framing', status: 'void', amount: 50000, bidId: 'bid-9', poNumber: 'PO-OLD',
      },
    });
    (globalThis as any).__fakeDb = db;
    const result = await generatePo(db as any, {
      projectId: 'p1', bidId: 'bid-9', awardedSubUid: 'sub-1', awardedByUid: 'gc-1',
      bid: { trade: 'Framing', totalAmount: 50000, subName: 'Acme', subEmail: 'a@test.local' },
    });
    expect(result.existing).toBe(false);
    expect(result.poId).not.toBe('po-void');
    expect(result.budgetStatus).toBe('within');
  });

  test('deterministic doc id; voided deterministic PO → next revision on re-award', async () => {
    expect(bidPoDocId('bid/9 x')).toBe('bid-bid_9_x');
    expect(bidPoDocId('bid-9', 2)).toBe('bid-bid-9-r2');
    const db = seedProject({
      'projects/p1/purchaseOrders/bid-bid-9': {
        trade: 'Framing', status: 'void', amount: 50000, bidId: 'bid-9', poNumber: 'PO-OLD',
      },
      'projects/p1/purchaseOrders/bid-bid-9-r2': {
        trade: 'Framing', status: 'cancelled', amount: 50000, bidId: 'bid-9', poNumber: 'PO-OLD2',
      },
    });
    (globalThis as any).__fakeDb = db;
    const result = await generatePo(db as any, {
      projectId: 'p1', bidId: 'bid-9', awardedSubUid: 'sub-1', awardedByUid: 'gc-1',
      bid: { trade: 'Framing', totalAmount: 50000, subName: 'Acme', subEmail: 'a@test.local' },
    });
    expect(result.existing).toBe(false);
    expect(result.poId).toBe('bid-bid-9-r3');
    // Void docs are untouched audit history, never resurrected/overwritten.
    expect(db.store.get('projects/p1/purchaseOrders/bid-bid-9').poNumber).toBe('PO-OLD');
    expect(db.store.get('projects/p1/purchaseOrders/bid-bid-9-r3').status).toBe('draft');
  });

  test('concurrent generatePo for one bid creates exactly one PO (transactional)', async () => {
    const db: any = seedProject();
    // Model Firestore transaction contention: transactions serialize
    // (the loser retries and re-runs its query against committed state).
    let lock: Promise<unknown> = Promise.resolve();
    const rawTx = db.runTransaction;
    db.runTransaction = (fn: any) => {
      const run = lock.then(() => rawTx(fn));
      lock = run.catch(() => undefined);
      return run;
    };
    (globalThis as any).__fakeDb = db;
    const input = {
      projectId: 'p1', bidId: 'bid-race', awardedSubUid: 'sub-1', awardedByUid: 'gc-1',
      bid: { trade: 'Framing', totalAmount: 50000, subName: 'Acme', subEmail: 'a@test.local' },
    };
    const [a, b] = await Promise.all([
      generatePo(db as any, input),
      generatePo(db as any, input),
    ]);
    expect(a.poId).toBe('bid-bid-race');
    expect(b.poId).toBe(a.poId);
    expect([a.existing, b.existing].sort()).toEqual([false, true]);
    const pos = [...db.store.keys()].filter((k: string) =>
      k.startsWith('projects/p1/purchaseOrders/'));
    expect(pos).toHaveLength(1);
  });

  test('no budget line: budgetStatus is no_budget_line, never within/$0', async () => {
    const db = seedProject();
    (globalThis as any).__fakeDb = db;
    const result = await generatePo(db as any, {
      projectId: 'p1', bidId: 'bid-10', awardedSubUid: 'sub-1',
      bid: { trade: 'Landscaping', totalAmount: 12000, subName: 'Acme', subEmail: 'a@test.local' },
    });
    expect(result.budgetStatus).toBe('no_budget_line');
    expect(result.budgetSlotId).toBeNull();
  });
});

describe('PO list isolation (vendor pricing)', () => {
  function setup() {
    const db = seedProject({
      'projects/p1/purchaseOrders/po1': {
        trade: 'Framing', status: 'signed', amount: 60000,
        vendorId: 'sub-1', vendorName: 'Acme',
        budgetSlotId: 'slot-framing',
        budgetCheck: { status: 'over', budgetCents: 10000000, overByCents: 5 },
        budgetOverride: { reason: 'internal note' },
      },
      'projects/p1/purchaseOrders/po2': {
        trade: 'Roofing', status: 'signed', amount: 30000,
        vendorId: 'sub-2', vendorName: 'Other',
      },
    });
    (globalThis as any).__fakeDb = db;
    const { app, invoke } = makeApp();
    registerPoRoutes(app as any, db as any);
    return { invoke };
  }
  const list = (invoke: any, uid: string, role: string) => invoke(
    'GET', '/api/projects/:projectId/purchase-orders',
    { user: { uid, email: 'x@test.local' }, userProfile: { role }, params: { projectId: 'p1' } },
  );

  test('client and designer get 403, never amounts', async () => {
    const { invoke } = setup();
    expect((await list(invoke, 'client-1', 'client')).statusCode).toBe(403);
    expect((await list(invoke, 'd-1', 'designer')).statusCode).toBe(403);
  });

  test('sub sees only own PO, budget fields stripped; gc sees all', async () => {
    const { invoke } = setup();
    const sub = await list(invoke, 'sub-1', 'sub');
    expect(sub.statusCode).toBe(200);
    expect(sub.payload.map((p: any) => p.id)).toEqual(['po1']);
    // Internal baseline never reaches the vendor.
    expect(sub.payload[0].budgetCheck).toBeUndefined();
    expect(sub.payload[0].budgetOverride).toBeUndefined();
    expect(sub.payload[0].budgetSlotId).toBeUndefined();
    const gc = await list(invoke, 'tyler-1', 'gc');
    expect(gc.payload).toHaveLength(2);
  });
});

describe('PO send over-budget block', () => {
  function setup(poAmount: number, trade = 'Framing') {
    const db = seedProject({
      'projects/p1/purchaseOrders/po-old': {
        trade: 'Framing', status: 'signed', amount: 90000, vendorName: 'Old',
      },
      'projects/p1/purchaseOrders/po-new': {
        poNumber: 'PO-NEW', projectName: 'Gardanier Residence', trade,
        status: 'draft', amount: poAmount, amountCents: poAmount * 100,
        vendorName: 'Acme', vendorEmail: 'acme@test.local', description: 'work',
        budgetSlotId: trade === 'Framing' ? 'slot-framing' : null,
      },
    });
    (globalThis as any).__fakeDb = db;
    const { app, invoke } = makeApp();
    registerPoRoutes(app as any, db as any);
    const send = (uid: string, role: string, body: any = {}) => invoke(
      'POST', '/api/projects/:projectId/purchase-orders/:poId/send',
      {
        user: { uid, email: 'x@test.local' }, userProfile: { role },
        params: { projectId: 'p1', poId: 'po-new' }, body,
      },
    );
    return { db, send };
  }

  test('over budget: GC without reason 422, PM with reason still 422, PO stays draft', async () => {
    const { db, send } = setup(20000);
    const gc = await send('tyler-1', 'gc');
    expect(gc.statusCode).toBe(422);
    expect(gc.payload.code).toBe('PO_OVER_BUDGET');
    expect(gc.payload.budgetCheck.overByCents).toBe(1000000);
    const pm = await send('pm-1', 'projectManager', { overrideReason: 'client approved' });
    expect(pm.statusCode).toBe(422);
    expect(db.store.get('projects/p1/purchaseOrders/po-new').status).toBe('draft');
  });

  test('over budget: GC override with reason issues and stamps it', async () => {
    const { db, send } = setup(20000);
    const r = await send('tyler-1', 'gc', { overrideReason: 'Change order CO-3 approved by client' });
    expect(r.statusCode).toBe(200);
    const po = db.store.get('projects/p1/purchaseOrders/po-new');
    expect(po.status).toBe('sent');
    expect(po.budgetOverride.reason).toContain('CO-3');
    expect(po.budgetOverride.byUid).toBe('tyler-1');
    expect(po.budgetOverride.overByCents).toBe(1000000);
  });

  test('within budget PM sends; no budget line: PM blocked, GC ack stamped', async () => {
    const a = setup(5000);
    expect((await a.send('pm-1', 'projectManager')).statusCode).toBe(200);
    const b = setup(500000, 'Plumbing');
    const pm = await b.send('pm-1', 'projectManager');
    expect(pm.statusCode).toBe(422);
    expect(pm.payload.code).toBe('PO_NO_BUDGET_LINE');
    const r = await b.send('tyler-1', 'gc');
    expect(r.statusCode).toBe(200);
    expect(r.payload.budgetCheck.status).toBe('no_budget_line');
    expect(r.payload.budgetCheck.budgetCents).toBeNull();
    expect(b.db.store.get('projects/p1/purchaseOrders/po-new').budgetAck.byUid)
      .toBe('tyler-1');
  });

  test('unpriced PO cannot be issued by anyone', async () => {
    const { db, send } = setup(0);
    const r = await send('tyler-1', 'gc', { overrideReason: 'whatever' });
    expect(r.statusCode).toBe(422);
    expect(r.payload.code).toBe('PO_UNPRICED');
    expect(db.store.get('projects/p1/purchaseOrders/po-new').status).toBe('draft');
  });
});

describe('AP invoice PO matching', () => {
  function setup(invoice: Record<string, any> = {}) {
    const db = seedProject({
      'projects/p1/purchaseOrders/po1': {
        poNumber: 'PO-1', trade: 'Framing', status: 'signed',
        amount: 60000, amountCents: 6000000, vendorName: 'Acme',
      },
      'projects/p1/purchaseOrders/po-void': {
        poNumber: 'PO-V', trade: 'Framing', status: 'void', amount: 1000,
      },
      'ap_invoices/inv-1': {
        vendor: 'Acme Framing', amount: 25000, jobName: 'Gardanier Residence',
        projectId: 'p1', trade: 'Framing', status: 'approved',
        paymentStatus: 'unpaid', lienWaiverReceived: true,
        invoiceDate: '2026-12-10', attachmentPaths: [], ...invoice,
      },
    });
    (globalThis as any).__fakeDb = db;
    const { app, invoke } = makeApp();
    registerApRoutes(app as any, db as any);
    const patch = (body: any) => invoke('PATCH', '/api/ap/invoices/:id',
      { params: { id: 'inv-1' }, body });
    return { db, patch };
  }

  test('match decrements commitment; unmatch reverses', async () => {
    const { db, patch } = setup();
    const r = await patch({ poId: 'po1' });
    expect(r.statusCode).toBe(200);
    expect(r.payload.poMatch.remainingCommitmentCents).toBe(3500000);
    let po = db.store.get('projects/p1/purchaseOrders/po1');
    expect(po.invoicedCents).toBe(2500000);
    expect(po.matchedInvoiceIds).toEqual(['inv-1']);
    expect(db.store.get('ap_invoices/inv-1').matchedPoId).toBe('po1');

    const un = await patch({ poId: null });
    expect(un.statusCode).toBe(200);
    po = db.store.get('projects/p1/purchaseOrders/po1');
    expect(po.invoicedCents).toBe(0);
    expect(po.remainingCommitmentCents).toBe(6000000);
  });

  test('paying a matched invoice stamps paidCents; rejecting reverses decrement', async () => {
    const { db, patch } = setup();
    await patch({ poId: 'po1' });
    await patch({ paymentStatus: 'paid', paidDate: '2026-12-17' });
    let po = db.store.get('projects/p1/purchaseOrders/po1');
    expect(po.paidCents).toBe(2500000);
    expect(po.invoicedCents).toBe(2500000);
    await patch({ status: 'rejected' });
    po = db.store.get('projects/p1/purchaseOrders/po1');
    expect(po.invoicedCents).toBe(0);
    expect(po.paidCents).toBe(0);
  });

  test('over-invoicing allowed but flagged with warning', async () => {
    const { db, patch } = setup({ amount: 70000 });
    const r = await patch({ poId: 'po1' });
    expect(r.statusCode).toBe(200);
    expect(r.payload.poMatch.overInvoicedCents).toBe(1000000);
    expect(r.payload.poWarning).toContain('exceed');
    expect(db.store.get('projects/p1/purchaseOrders/po1').remainingCommitmentCents)
      .toBe(-1000000);
  });

  test('guards: no job 400, PO on other job 400, void PO 409, matched reassign 409', async () => {
    const noJob = setup({ projectId: null, jobName: null });
    expect((await noJob.patch({ poId: 'po1' })).statusCode).toBe(400);

    const { db, patch } = setup();
    db.store.set('projects/p1/purchaseOrders/po-draft', {
      poNumber: 'PO-D', trade: 'Framing', status: 'draft', amount: 1000,
    });
    expect((await patch({ poId: 'po-draft' })).payload.code).toBe('PO_MATCH_DRAFT');
    expect((await patch({ poId: 'po-elsewhere' })).payload.code).toBe('PO_MATCH_NOT_FOUND');
    expect((await patch({ poId: 'po-void' })).statusCode).toBe(409);
    await patch({ poId: 'po1' });
    const move = await patch({ projectId: null });
    expect(move.statusCode).toBe(409);
    expect(move.payload.code).toBe('PO_MATCHED_REASSIGN');
  });
});

describe('budget-commitments route', () => {
  test('client blocked at role gate; gc gets lines + totals', async () => {
    const db = seedProject({
      'projects/p1/purchaseOrders/po1': {
        trade: 'Framing', status: 'signed', amount: 60000, vendorName: 'Acme',
      },
      'ap_invoices/inv-1': {
        projectId: 'p1', matchedPoId: 'po1', matchedProjectId: 'p1',
        trade: 'Framing', amount: 25000, status: 'approved',
        paymentStatus: 'paid', paidAmount: 25000,
      },
    });
    (globalThis as any).__fakeDb = db;
    const { app, invoke } = makeApp();
    registerPoBudgetRoutes(app as any, db as any);
    const client = await invoke('GET', '/api/projects/:projectId/budget-commitments', {
      user: { uid: 'client-1' }, userProfile: { role: 'client' },
      params: { projectId: 'p1' },
    });
    expect(client.statusCode).toBe(403);
    const gc = await invoke('GET', '/api/projects/:projectId/budget-commitments', {
      params: { projectId: 'p1' },
    });
    expect(gc.statusCode).toBe(200);
    expect(gc.payload.lines[0].committedCents).toBe(6000000);
    expect(gc.payload.lines[0].actualCents).toBe(2500000);
    expect(gc.payload.lines[0].remainingCents).toBe(4000000);
    expect(gc.payload.totals.remainingCents).toBe(4000000);
  });
});
