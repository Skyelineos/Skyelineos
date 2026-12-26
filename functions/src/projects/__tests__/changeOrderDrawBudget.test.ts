/**
 * Round 8 — change orders tied to budget + draws.
 *
 * Approved CO → contractAmount (existing) + budgetItems/{trade}
 * .changeOrderAmount + billed in the next OPEN draw period
 * (totalChangeOrders). Void reverses all three exactly once; voiding a
 * CO already billed in a submitted draw fails closed. Credit COs
 * subtract. Client GET is an allowlist DTO.
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import { registerChangeOrderRoutes, signedChangeOrderDelta, budgetTradeFor } from '../changeOrderRoutes';
import { registerDrawRoutes, periodInfoForDate, buildTradeLineItems, assignChangeOrderToDrawPeriod } from '../../expenses/drawRoutes';

jest.mock('firebase-admin', () => {
  const firestoreFn: any = () => (globalThis as any).__fakeDb;
  firestoreFn.FieldValue = { serverTimestamp: () => 'SERVER_TIMESTAMP' };
  firestoreFn.FieldPath = { documentId: () => '__name__' };
  return {
    firestore: firestoreFn, auth: () => ({}),
    storage: () => { throw new Error('no storage'); },
    messaging: () => ({ send: async () => 'noop' }),
  };
});
jest.mock('../../qbo/expenseSync', () => ({ pushDrawToQbo: async () => undefined }));
const invoiceCalls: any[] = [];
jest.mock('../../payments/clientInvoice', () => ({
  dollarsToCents: (n: number) => Math.round(n * 100),
  ensureClientInvoiceForDraw: async (_db: any, args: any) => {
    invoiceCalls.push(args);
    return { invoice: { id: 'inv-1' }, invoiceId: 'inv-1', created: true, amountConflict: false };
  },
  markClientInvoiceSent: async () => ({ ok: true, invoice: { id: 'inv-1' } }),
  recordInvoicePayment: async () => ({ ok: true, invoice: { id: 'inv-1' } }),
}));

// --- In-memory fake Firestore (serialized transactions, cf. p0Round5) ------
function makeFakeDb(seed: Record<string, any>) {
  const store = new Map<string, any>(Object.entries(seed));
  let autoId = 0;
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
    create: async (data: any) => {
      if (store.has(path)) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 });
      store.set(path, { ...data });
    },
    update: async (data: any) => {
      if (!store.has(path)) throw new Error(`fake db: update on missing doc ${path}`);
      store.set(path, { ...store.get(path), ...data });
    },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const matches = (data: any, f: { field: string; op: string; value: any }) => {
    const v = data?.[f.field];
    if (f.op === '==') return v === f.value;
    if (f.op === 'array-contains') return Array.isArray(v) && v.includes(f.value);
    if (f.op === 'in') return Array.isArray(f.value) && f.value.includes(v);
    throw new Error(`fake db: unsupported op ${f.op}`);
  };
  const queryRef = (path: string, filters: Array<{ field: string; op: string; value: any }>): any => {
    const q: any = {
      where: (field: string, op: string, value: any) => queryRef(path, [...filters, { field, op, value }]),
      orderBy: () => q,
      limit: () => q,
      get: async () => {
        const docs: any[] = [];
        for (const [key, data] of store.entries()) {
          if (!key.startsWith(`${path}/`) || key.slice(path.length + 1).includes('/')) continue;
          if (!filters.every((f) => matches(data, f))) continue;
          docs.push({ id: key.split('/').pop() as string, exists: true, data: () => data, ref: docRef(key) });
        }
        return { docs, empty: docs.length === 0, size: docs.length, forEach: (cb: any) => docs.forEach(cb) };
      },
    };
    return q;
  };
  const collectionRef = (path: string): any => ({
    ...queryRef(path, []),
    doc: (id: string) => docRef(`${path}/${id}`),
    add: async (data: any) => {
      const id = `auto-${++autoId}`;
      store.set(`${path}/${id}`, { ...data });
      return docRef(`${path}/${id}`);
    },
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
          if (store.has(ref.path)) throw Object.assign(new Error('ALREADY_EXISTS'), { code: 6 });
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
  return {
    store,
    collection: (name: string) => collectionRef(name),
    doc: (path: string) => docRef(path),
    runTransaction,
  };
}

// --- Fake Express app -------------------------------------------------------
type Handler = (req: any, res: any, next: any) => any;
function makeApp() {
  const routes = new Map<string, Handler[]>();
  const reg = (m: string) => (path: string, ...handlers: Handler[]) => { routes.set(`${m} ${path}`, handlers); };
  return { routes, get: reg('GET'), post: reg('POST'), put: reg('PUT'), patch: reg('PATCH'), delete: reg('DELETE') };
}
async function call(app: ReturnType<typeof makeApp>, key: string, req: any) {
  const handlers = app.routes.get(key);
  if (!handlers) throw new Error(`route not registered: ${key}`);
  let status = 200;
  let body: any;
  const res: any = {
    status(code: number) { status = code; return res; },
    json(b: any) { body = b; return res; },
    send(b: any) { body = b; return res; },
  };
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

const GC = { uid: 'u-gc', role: 'gc' };
const CLIENT = { uid: 'u-client', role: 'client' };
function req(who: typeof GC, opts: { body?: any; params?: any } = {}): any {
  return {
    params: { ...(opts.params || {}) },
    body: opts.body ?? {},
    query: {},
    headers: {},
    user: { uid: who.uid, email: `${who.uid}@test.local`, email_verified: true },
    userProfile: { role: who.role, name: `Name ${who.uid}`, email: `${who.uid}@test.local` },
  };
}

let db: ReturnType<typeof makeFakeDb>;
let app: ReturnType<typeof makeApp>;

function todayYmd(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
const currentPeriodId = () => periodInfoForDate('projA', todayYmd()).periodId;
const periodPath = (id: string) => `projects/projA/drawPeriods/${id}`;

function seedBase(): Record<string, any> {
  return {
    'users/u-gc': { role: 'gc', name: 'GC' },
    'users/u-client': { role: 'client', name: 'Client', linkedContactId: 'contact-client' },
    'contacts/contact-client': { name: 'Homeowner', role: 'client', linkedUserId: 'u-client' },
    'projects/projA': {
      name: 'Alpha', contractAmount: 100000, assignedUserIds: [],
      clientIds: ['contact-client'],
    },
    // Awarded Framing line: CO money must not overwrite source/budgetedCost.
    'projects/projA/budgetItems/Framing': {
      trade: 'Framing', budgetedCost: 40000, source: 'bid_award', bidId: 'bid-1',
    },
  };
}

beforeEach(() => {
  invoiceCalls.length = 0;
  db = makeFakeDb(seedBase());
  (globalThis as any).__fakeDb = db;
  app = makeApp();
  registerChangeOrderRoutes(app as any, db as any);
  registerDrawRoutes(app as any, db as any);
});

const decide = (who: typeof GC, coId: string, decision: string) =>
  call(app, 'PATCH /api/projects/:projectId/change-orders/:coId/decision',
    req(who, { params: { projectId: 'projA', coId }, body: { decision } }));

describe('signed delta + budget trade helpers', () => {
  test('credit subtracts, addition/selection keep sign, slash trade falls back', () => {
    expect(signedChangeOrderDelta({ type: 'credit', amount: 5000 })).toBe(-5000);
    expect(signedChangeOrderDelta({ type: 'credit', amount: -5000 })).toBe(-5000);
    expect(signedChangeOrderDelta({ type: 'addition', amount: 5000 })).toBe(5000);
    expect(signedChangeOrderDelta({ amount: 2000 })).toBe(2000);
    expect(budgetTradeFor({ tradeCategory: ' Framing ' })).toBe('Framing');
    expect(budgetTradeFor({ tradeCategory: 'A/B' })).toBe('Change Orders');
    expect(budgetTradeFor({})).toBe('Change Orders');
  });
});

describe('approval links contract + budget + draw', () => {
  test('approve with trade moves all three exactly once; replay is a no-op', async () => {
    db.store.set('changeOrders/co1', {
      projectId: 'projA', title: 'Extra framing', amount: 7000, type: 'addition',
      tradeCategory: 'Framing', status: 'pending', origin: 'gc',
      contractAmountApplied: false, budgetApplied: false,
    });
    const first = await decide(GC, 'co1', 'approved');
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      budgetApplied: true, budgetTrade: 'Framing', drawPeriodId: currentPeriodId(),
    });
    expect(db.store.get('projects/projA').contractAmount).toBe(107000);
    expect(db.store.get('projects/projA/budgetItems/Framing')).toMatchObject({
      budgetedCost: 40000, source: 'bid_award', changeOrderAmount: 7000,
    });
    const period = db.store.get(periodPath(currentPeriodId()));
    expect(period).toMatchObject({
      status: 'open', changeOrderIds: ['co1'], totalChangeOrders: 7000, totalDraw: 7000,
    });
    expect(db.store.get('changeOrders/co1')).toMatchObject({
      status: 'approved', contractDeltaApplied: 7000, budgetDeltaApplied: 7000,
      drawBilledAmount: 7000, drawPeriodId: currentPeriodId(),
    });

    const replay = await decide(GC, 'co1', 'approved');
    expect(replay.status).toBe(200);
    expect(replay.body.alreadyDecided).toBe(true);
    expect(db.store.get('projects/projA').contractAmount).toBe(107000);
    expect(db.store.get('projects/projA/budgetItems/Framing').changeOrderAmount).toBe(7000);
    expect(db.store.get(periodPath(currentPeriodId())).totalDraw).toBe(7000);
  });

  test('approve without trade creates the Change Orders budget line', async () => {
    db.store.set('changeOrders/co2', {
      projectId: 'projA', title: 'Selection overage', amount: 2000,
      status: 'pending', origin: 'server', contractAmountApplied: false,
    });
    expect((await decide(CLIENT, 'co2', 'approved')).status).toBe(200);
    expect(db.store.get('projects/projA/budgetItems/Change Orders')).toMatchObject({
      trade: 'Change Orders', budgetedCost: 0, changeOrderAmount: 2000, source: 'change_order',
    });
    expect(db.store.get(periodPath(currentPeriodId())).totalChangeOrders).toBe(2000);
  });

  test('closed current period rolls the CO into the next open period', async () => {
    const info = periodInfoForDate('projA', todayYmd());
    db.store.set(periodPath(info.periodId), {
      projectId: 'projA', status: 'submitted', periodStart: info.periodStart,
      periodEnd: info.periodEnd, expenseIds: [], invoiceIds: [], changeOrderIds: [],
      totalExpenses: 0, totalInvoices: 0, totalChangeOrders: 0, totalDraw: 0,
    });
    db.store.set('changeOrders/co3', {
      projectId: 'projA', title: 'Late CO', amount: 3000, status: 'pending',
      origin: 'gc', contractAmountApplied: false, budgetApplied: false,
    });
    const out = await decide(GC, 'co3', 'approved');
    expect(out.status).toBe(200);
    expect(out.body.drawPeriodId).not.toBe(info.periodId);
    expect(db.store.get(periodPath(info.periodId)).totalDraw).toBe(0); // sent draw untouched
    expect(db.store.get(periodPath(out.body.drawPeriodId))).toMatchObject({
      status: 'open', changeOrderIds: ['co3'], totalChangeOrders: 3000, totalDraw: 3000,
    });
  });

  test('credit CO subtracts from contract, budget, and draw', async () => {
    db.store.set('changeOrders/coCredit', {
      projectId: 'projA', title: 'Scope removed', amount: 5000, type: 'credit',
      tradeCategory: 'Framing', status: 'pending', origin: 'gc',
      contractAmountApplied: false, budgetApplied: false,
    });
    expect((await decide(GC, 'coCredit', 'approved')).status).toBe(200);
    expect(db.store.get('projects/projA').contractAmount).toBe(95000);
    expect(db.store.get('projects/projA/budgetItems/Framing').changeOrderAmount).toBe(-5000);
    expect(db.store.get(periodPath(currentPeriodId())).totalDraw).toBe(-5000);
  });

  test('$0 CO approves with markers but bills nothing; decline moves nothing', async () => {
    db.store.set('changeOrders/coZero', {
      projectId: 'projA', title: 'No-cost', amount: 0, status: 'pending',
      origin: 'gc', contractAmountApplied: false, budgetApplied: false,
    });
    const out = await decide(GC, 'coZero', 'approved');
    expect(out.status).toBe(200);
    expect(out.body.drawPeriodId).toBeNull();
    expect(db.store.has(periodPath(currentPeriodId()))).toBe(false);
    expect(db.store.get('projects/projA').contractAmount).toBe(100000);

    db.store.set('changeOrders/coDecline', {
      projectId: 'projA', title: 'Nope', amount: 9000, tradeCategory: 'Framing',
      status: 'pending', origin: 'gc', contractAmountApplied: false, budgetApplied: false,
    });
    expect((await decide(CLIENT, 'coDecline', 'declined')).status).toBe(200);
    expect(db.store.get('projects/projA').contractAmount).toBe(100000);
    expect(db.store.get('projects/projA/budgetItems/Framing').changeOrderAmount).toBeUndefined();
  });
});

describe('void reverses exactly once', () => {
  test('void of an open-draw CO reverses contract, budget, and draw; replay no-op', async () => {
    db.store.set('changeOrders/co1', {
      projectId: 'projA', title: 'Extra framing', amount: 7000, type: 'addition',
      tradeCategory: 'Framing', status: 'pending', origin: 'gc',
      contractAmountApplied: false, budgetApplied: false,
    });
    await decide(GC, 'co1', 'approved');
    const out = await decide(GC, 'co1', 'voided');
    expect(out.status).toBe(200);
    expect(db.store.get('projects/projA').contractAmount).toBe(100000);
    expect(db.store.get('projects/projA/budgetItems/Framing').changeOrderAmount).toBe(0);
    expect(db.store.get(periodPath(currentPeriodId()))).toMatchObject({
      changeOrderIds: [], totalChangeOrders: 0, totalDraw: 0,
    });
    expect(db.store.get('changeOrders/co1')).toMatchObject({
      status: 'voided', contractAmountApplied: false, budgetApplied: false, drawPeriodId: null,
    });

    expect((await decide(GC, 'co1', 'voided')).status).toBe(200);
    expect(db.store.get('projects/projA').contractAmount).toBe(100000);
    expect(db.store.get('projects/projA/budgetItems/Framing').changeOrderAmount).toBe(0);
  });

  test('void of a CO billed in a submitted draw fails closed with no writes', async () => {
    db.store.set('changeOrders/co1', {
      projectId: 'projA', title: 'Billed CO', amount: 7000, type: 'addition',
      tradeCategory: 'Framing', status: 'pending', origin: 'gc',
      contractAmountApplied: false, budgetApplied: false,
    });
    await decide(GC, 'co1', 'approved');
    const pid = currentPeriodId();
    db.store.set(periodPath(pid), { ...db.store.get(periodPath(pid)), status: 'submitted' });

    const out = await decide(GC, 'co1', 'voided');
    expect(out.status).toBe(409);
    expect(out.body.error).toMatch(/credit change order/);
    expect(db.store.get('changeOrders/co1').status).toBe('approved');
    expect(db.store.get('projects/projA').contractAmount).toBe(107000);
    expect(db.store.get('projects/projA/budgetItems/Framing').changeOrderAmount).toBe(7000);
    expect(db.store.get(periodPath(pid)).totalDraw).toBe(7000);
  });

  test('legacy approved credit void reverses its original raw bump, budget untouched', async () => {
    // Pre-round-8: credit amount 5000 bumped contract UP by 5000.
    db.store.set('projects/projA', { ...db.store.get('projects/projA'), contractAmount: 105000 });
    db.store.set('changeOrders/coLegacy', {
      projectId: 'projA', title: 'Old credit', amount: 5000, type: 'credit',
      status: 'approved', origin: 'gc', contractAmountApplied: true,
    });
    expect((await decide(GC, 'coLegacy', 'voided')).status).toBe(200);
    expect(db.store.get('projects/projA').contractAmount).toBe(100000);
    expect(db.store.get('projects/projA/budgetItems/Framing').changeOrderAmount).toBeUndefined();
  });
});

describe('create + client-safe view', () => {
  test('create strips spoofed link fields and validates trade', async () => {
    const bad = await call(app, 'POST /api/projects/:projectId/change-orders',
      req(GC, { params: { projectId: 'projA' }, body: { title: 'X', amount: 100, tradeCategory: 'A/B' } }));
    expect(bad.status).toBe(400);

    const ok = await call(app, 'POST /api/projects/:projectId/change-orders',
      req(GC, {
        params: { projectId: 'projA' },
        body: {
          title: 'New CO', amount: 100, tradeCategory: ' Plumbing ',
          budgetApplied: true, budgetTrade: 'Framing', drawPeriodId: 'fake',
          contractDeltaApplied: 999,
        },
      }));
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({
      tradeCategory: 'Plumbing', budgetApplied: false, drawPeriodId: null, origin: 'gc',
    });
    expect(ok.body.budgetTrade).toBeUndefined();
    expect(ok.body.contractDeltaApplied).toBeUndefined();
  });

  test('client GET is an allowlist DTO; staff GET keeps full doc', async () => {
    db.store.set('changeOrders/co1', {
      projectId: 'projA', title: 'Extra framing', description: 'desc', amount: 7000,
      type: 'addition', status: 'approved', origin: 'gc', createdBy: 'u-gc',
      decidedBy: 'u-client', contractAmountApplied: true, budgetApplied: true,
      budgetTrade: 'Framing', contractDeltaApplied: 7000, drawBilledAmount: 7000,
      drawPeriodId: 'p1', drawPeriodLabel: 'December 16–31, 2026',
    });
    const clientOut = await call(app, 'GET /api/projects/:projectId/change-orders',
      req(CLIENT, { params: { projectId: 'projA' } }));
    expect(clientOut.status).toBe(200);
    expect(clientOut.body).toHaveLength(1);
    expect(clientOut.body[0]).toMatchObject({
      title: 'Extra framing', amount: 7000, status: 'approved',
      tradeCategory: 'Framing', drawPeriodLabel: 'December 16–31, 2026',
    });
    for (const k of ['origin', 'createdBy', 'decidedBy', 'contractAmountApplied',
      'budgetApplied', 'contractDeltaApplied', 'drawBilledAmount', 'drawPeriodId']) {
      expect(clientOut.body[0][k]).toBeUndefined();
    }
    const staffOut = await call(app, 'GET /api/projects/:projectId/change-orders',
      req(GC, { params: { projectId: 'projA' } }));
    expect(staffOut.body[0]).toMatchObject({ budgetApplied: true, drawPeriodId: 'p1' });
  });
});

describe('draw submit + trade lines include COs', () => {
  test('submit bills expense + approved CO, invoice gets the combined total', async () => {
    db.store.set('changeOrders/co1', {
      projectId: 'projA', title: 'Extra framing', amount: 7000, type: 'addition',
      tradeCategory: 'Framing', status: 'pending', origin: 'gc',
      contractAmountApplied: false, budgetApplied: false,
    });
    await decide(GC, 'co1', 'approved');
    const pid = currentPeriodId();
    // Add an expense to the same open period.
    db.store.set('projects/projA/expenses/e1', {
      vendor: 'Lumber Co', amount: 1000, date: todayYmd(), category: 'Materials',
      tradeCategory: 'Framing', status: 'pending',
    });
    const period = db.store.get(periodPath(pid));
    db.store.set(periodPath(pid), {
      ...period, expenseIds: ['e1'], totalExpenses: 1000, totalDraw: 8000,
    });

    const out = await call(app, 'POST /api/projects/:projectId/draw-periods/:periodId/submit',
      req(GC, { params: { projectId: 'projA', periodId: pid }, body: {} }));
    expect(out.status).toBe(200);
    expect(out.body.changeOrderCount).toBe(1);
    const submitted = db.store.get(periodPath(pid));
    expect(submitted).toMatchObject({
      status: 'submitted', totalExpenses: 1000, totalChangeOrders: 7000, totalDraw: 8000,
      changeOrderIds: ['co1'],
    });
    // Trade line: contract = awarded 40000 + CO 7000; this draw = 1000 + 7000.
    expect(submitted.tradeLineItems).toContainEqual(expect.objectContaining({
      trade: 'Framing', contractAmount: 47000, thisDrawAmount: 8000, balance: 39000,
    }));
    expect(invoiceCalls).toHaveLength(1);
    expect(invoiceCalls[0].totalDrawDollars).toBe(8000);
  });

  test('buildTradeLineItems excludes voided COs', async () => {
    const coDoc = (id: string, data: any) => ({ id, exists: true, data: () => data } as any);
    const items = await buildTradeLineItems(db as any, 'projA', 'periodX', [], [
      coDoc('co1', { status: 'approved', budgetTrade: 'Framing', drawBilledAmount: 7000 }),
      coDoc('co2', { status: 'voided', budgetTrade: 'Framing', drawBilledAmount: 9999 }),
    ]);
    expect(items).toEqual([
      expect.objectContaining({ trade: 'Framing', contractAmount: 40000, thisDrawAmount: 7000 }),
    ]);
  });
});

describe('legacy + submitted-draw guards', () => {
  test('re-approving a legacy approved CO does not surprise-bill it', async () => {
    db.store.set('changeOrders/coLegacy', {
      projectId: 'projA', title: 'Old CO', amount: 4000, status: 'approved',
      origin: 'gc', contractAmountApplied: true,
    });
    const out = await decide(GC, 'coLegacy', 'approved');
    expect(out.status).toBe(200);
    expect(out.body.alreadyDecided).toBe(true);
    expect(out.body.drawPeriodId).toBeNull();
    expect(db.store.has(periodPath(currentPeriodId()))).toBe(false);
  });

  test('current-period read returns COs and never mutates a submitted period', async () => {
    db.store.set('changeOrders/co1', {
      projectId: 'projA', title: 'Extra framing', amount: 7000, type: 'addition',
      tradeCategory: 'Framing', status: 'pending', origin: 'gc',
      contractAmountApplied: false, budgetApplied: false,
    });
    await decide(GC, 'co1', 'approved');
    const pid = currentPeriodId();

    const open = await call(app, 'GET /api/projects/:projectId/draw-periods/current',
      req(GC, { params: { projectId: 'projA' } }));
    expect(open.status).toBe(200);
    expect(open.body.changeOrders).toEqual([
      expect.objectContaining({ id: 'co1', title: 'Extra framing', amount: 7000, tradeCategory: 'Framing' }),
    ]);
    expect(open.body.totalDraw).toBe(7000);

    // Submitted with a stale total: the read must not "fix" a sent draw.
    db.store.set(periodPath(pid), {
      ...db.store.get(periodPath(pid)), status: 'submitted', totalChangeOrders: 1, totalDraw: 1,
    });
    const submitted = await call(app, 'GET /api/projects/:projectId/draw-periods/current',
      req(GC, { params: { projectId: 'projA' } }));
    expect(submitted.status).toBe(200);
    expect(db.store.get(periodPath(pid))).toMatchObject({ totalChangeOrders: 1, totalDraw: 1 });
  });
});

describe('Claude-check blockers', () => {
  test('B1: approval replay after the period submitted does not double-bill', async () => {
    db.store.set('changeOrders/co1', {
      projectId: 'projA', title: 'Extra framing', amount: 7000, type: 'addition',
      tradeCategory: 'Framing', status: 'pending', origin: 'gc',
      contractAmountApplied: false, budgetApplied: false,
    });
    await decide(GC, 'co1', 'approved');
    const pid = currentPeriodId();
    db.store.set(periodPath(pid), { ...db.store.get(periodPath(pid)), status: 'submitted' });

    const replay = await decide(GC, 'co1', 'approved');
    expect(replay.status).toBe(200);
    expect(replay.body.drawPeriodId).toBe(pid); // found, not re-assigned
    const periodsWithCo = [...db.store.entries()]
      .filter(([k, v]) => k.includes('/drawPeriods/') && (v.changeOrderIds || []).includes('co1'));
    expect(periodsWithCo).toHaveLength(1);
    expect(db.store.get(periodPath(pid)).totalDraw).toBe(7000);
  });

test('B1b: assigning in a later period finds the submitted period instead', async () => {
    db.store.set('changeOrders/co1', {
      projectId: 'projA', title: 'Extra framing', amount: 7000, type: 'addition',
      tradeCategory: 'Framing', status: 'pending', origin: 'gc',
      contractAmountApplied: false, budgetApplied: false,
    });
    await decide(GC, 'co1', 'approved');
    const pid = currentPeriodId();
    db.store.set(periodPath(pid), { ...db.store.get(periodPath(pid)), status: 'submitted' });

    // Replay a month later: candidate period is a fresh open one.
    const later = new Date();
    later.setMonth(later.getMonth() + 1);
    const pad = (n: number) => String(n).padStart(2, '0');
    const laterYmd = `${later.getFullYear()}-${pad(later.getMonth() + 1)}-${pad(later.getDate())}`;
    const out = await assignChangeOrderToDrawPeriod(db as any, 'projA', 'co1', laterYmd, 7000);
    expect(out).toMatchObject({ periodId: pid, alreadyAssigned: true });
    const periodsWithCo = [...db.store.entries()]
      .filter(([k, v]) => k.includes('/drawPeriods/') && (v.changeOrderIds || []).includes('co1'));
    expect(periodsWithCo).toHaveLength(1);
  });

  test('B3: credit CO with missing draw stamp still subtracts on submit', async () => {
    // Crash window: assigned to the period, drawBilledAmount never stamped.
    const pid = currentPeriodId();
    const info = periodInfoForDate('projA', todayYmd());
    db.store.set('changeOrders/coCredit', {
      projectId: 'projA', title: 'Scope removed', amount: 5000, type: 'credit',
      status: 'approved', origin: 'gc', contractAmountApplied: true,
      budgetApplied: true, budgetTrade: 'Framing',
    });
    db.store.set(periodPath(pid), {
      projectId: 'projA', projectName: 'Alpha', drawNumber: 1, status: 'open',
      periodLabel: info.periodLabel, periodStart: info.periodStart,
      periodEnd: info.periodEnd, processDate: info.processDate,
      expenseIds: [], invoiceIds: [], changeOrderIds: ['coCredit'],
      totalExpenses: 0, totalInvoices: 0, totalChangeOrders: -5000, totalDraw: -5000,
      tradeLineItems: [], notes: '',
    });
    const out = await call(app, 'POST /api/projects/:projectId/draw-periods/:periodId/submit',
      req(GC, { params: { projectId: 'projA', periodId: pid }, body: {} }));
    expect(out.status).toBe(200);
    expect(db.store.get(periodPath(pid))).toMatchObject({
      status: 'submitted', totalChangeOrders: -5000, totalDraw: -5000,
    });
  });
});
