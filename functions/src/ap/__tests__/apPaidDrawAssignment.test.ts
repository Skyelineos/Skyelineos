/**
 * AP-paid → draw assignment (Dec 17, 2026 overnight build).
 *
 * Before this, marking an AP invoice paid created a project expense that
 * no draw period ever billed (assignExpenseToDrawPeriod was only called
 * from expense capture). These tests drive the real PATCH route + real
 * draw assignment against an in-memory fake Firestore:
 *  1. Mark paid → expense created at deterministic id, draw period total
 *     includes it, expense stamped with drawPeriodId.
 *  2. Mark paid twice → one expense, total counted once.
 *  3. Legacy expense (random id + apInvoiceId) → reused, draw-assigned,
 *     not duplicated (self-healing backfill).
 *  4. Paid date inside a submitted period → submitted draw untouched,
 *     expense rolls into the next open period.
 *  5. Marking paid without paidAmount does not wipe a recorded one.
 */
import { describe, test, expect, jest } from '@jest/globals';
import { registerApRoutes } from '../apRoutes';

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
jest.mock('firebase-admin/firestore', () => ({
  FieldValue: {
    serverTimestamp: () => 'SERVER_TIMESTAMP',
    arrayUnion: (v: any) => ({ __arrayUnion: v }),
    delete: () => ({ __delete: true }),
  },
  Timestamp: { now: () => 'NOW' },
}));
jest.mock('../invoiceEmailScanner', () => ({ scanInvoices: jest.fn() }));
jest.mock('../pdfExtractor', () => ({ extractInvoiceFromStoragePath: jest.fn() }));
jest.mock('resend', () => ({ Resend: class {} }));
jest.mock('../../qbo/expenseSync', () => ({ pushDrawToQbo: jest.fn() }));

// ── Fake Firestore ────────────────────────────────────────────────────

function applyPatch(existing: any, patch: any) {
  const out = { ...(existing || {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && '__arrayUnion' in (v as any)) {
      const arr = Array.isArray(out[k]) ? out[k] : [];
      out[k] = arr.includes((v as any).__arrayUnion)
        ? arr
        : [...arr, (v as any).__arrayUnion];
    } else if (v && typeof v === 'object' && '__delete' in (v as any)) {
      delete out[k];
    } else {
      out[k] = v;
    }
  }
  return out;
}

function makeDb(seed: Record<string, any> = {}) {
  const store = new Map<string, any>(Object.entries(seed));
  const docRef = (path: string): any => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return {
        id: path.split('/').pop(),
        exists: data !== undefined,
        data: () => data,
        ref: docRef(path),
      };
    },
    set: async (data: any) => { store.set(path, { ...data }); },
    create: async (data: any) => {
      if (store.has(path)) {
        const e: any = new Error('Document already exists');
        e.code = 6;
        throw e;
      }
      store.set(path, { ...data });
    },
    update: async (data: any) => {
      store.set(path, applyPatch(store.get(path), data));
    },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const collectionRef = (path: string): any => {
    const query = (filters: Array<[string, any]>, limitN: number | null): any => ({
      where: (field: string, _op: string, value: any) =>
        query([...filters, [field, value]], limitN),
      limit: (n: number) => query(filters, n),
      get: async () => {
        let docs = Array.from(store.entries())
          .filter(([p]) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'))
          .filter(([, data]) => filters.every(([f, v]) => data?.[f] === v))
          .map(([p, data]) => ({
            id: p.split('/').pop() as string,
            exists: true,
            data: () => data,
            ref: docRef(p),
          }));
        if (limitN != null) docs = docs.slice(0, limitN);
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    });
    return {
      doc: (id: string) => docRef(`${path}/${id}`),
      select: () => collectionRef(path),
      where: (field: string, op: string, value: any) => query([[field, value]], null),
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

// ── Fake Express ──────────────────────────────────────────────────────

type Handler = (req: any, res: any, next: () => void) => any;

function makeApp() {
  const routes = new Map<string, Handler[]>();
  const register = (method: string) => (path: string, ...handlers: Handler[]) => {
    routes.set(`${method} ${path}`, handlers);
  };
  return { routes, get: register('GET'), post: register('POST'), patch: register('PATCH') };
}

async function invoke(app: ReturnType<typeof makeApp>, req: any) {
  const handlers = app.routes.get('PATCH /api/ap/invoices/:id');
  if (!handlers) throw new Error('route not registered');
  let statusCode = 200;
  let payload: any;
  const res: any = {
    status: (code: number) => { statusCode = code; return res; },
    json: (data: any) => { payload = data; return res; },
  };
  for (const handler of handlers) {
    let advanced = false;
    await handler(req, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return { statusCode, payload };
}

const INVOICE = {
  vendor: 'BearCo Electric',
  amount: 1250.5,
  jobName: 'Gardanier Residence',
  trade: 'Electrical',
  status: 'approved',
  paymentStatus: 'unpaid',
  lienWaiverReceived: true,
  invoiceDate: '2026-12-10',
  attachmentPaths: [],
};

function setup(extraSeed: Record<string, any> = {}) {
  const db = makeDb({
    'projects/proj-1': { name: 'Gardanier Residence' },
    'ap_invoices/inv-1': { ...INVOICE },
    ...extraSeed,
  });
  (globalThis as any).__fakeDb = db;
  const app = makeApp();
  registerApRoutes(app as any, db as any);
  return { db, app };
}

function markPaid(app: any, body: any = { paymentStatus: 'paid', paidDate: '2026-12-12' }) {
  return invoke(app, {
    user: { uid: 'tyler-1' },
    userProfile: { role: 'admin' },
    params: { id: 'inv-1' },
    body,
    query: {},
    headers: {},
  });
}

describe('AP mark-paid → draw assignment', () => {
  test('paid invoice creates expense and lands in the open draw period', async () => {
    const { db, app } = setup();
    const { statusCode } = await markPaid(app);
    expect(statusCode).toBe(200);

    const expense = db.store.get('projects/proj-1/expenses/ap-inv-1');
    expect(expense).toBeTruthy();
    expect(expense.amount).toBe(1250.5);
    expect(expense.drawPeriodId).toBe('proj-1-2026-12-A');
    expect(expense.drawAssignmentDeferredFrom).toBeNull();

    const period = db.store.get('projects/proj-1/drawPeriods/proj-1-2026-12-A');
    expect(period.status).toBe('open');
    expect(period.expenseIds).toEqual(['ap-inv-1']);
    expect(period.totalExpenses).toBe(1250.5);
    expect(period.totalDraw).toBe(1250.5);
  });

  test('marking paid twice counts once', async () => {
    const { db, app } = setup();
    await markPaid(app);
    await markPaid(app);

    const expenses = Array.from(db.store.keys())
      .filter((p) => p.startsWith('projects/proj-1/expenses/'));
    expect(expenses).toEqual(['projects/proj-1/expenses/ap-inv-1']);
    const period = db.store.get('projects/proj-1/drawPeriods/proj-1-2026-12-A');
    expect(period.expenseIds).toEqual(['ap-inv-1']);
    expect(period.totalExpenses).toBe(1250.5);
  });

  test('legacy expense is reused and draw-assigned, not duplicated', async () => {
    const { db, app } = setup({
      'projects/proj-1/expenses/legacy-9': {
        apInvoiceId: 'inv-1',
        amount: 1250.5,
        date: '2026-12-12',
        status: 'reconciled',
        source: 'ap_invoice',
      },
    });
    await markPaid(app);

    expect(db.store.has('projects/proj-1/expenses/ap-inv-1')).toBe(false);
    const legacy = db.store.get('projects/proj-1/expenses/legacy-9');
    expect(legacy.drawPeriodId).toBe('proj-1-2026-12-A');
    const period = db.store.get('projects/proj-1/drawPeriods/proj-1-2026-12-A');
    expect(period.expenseIds).toEqual(['legacy-9']);
    expect(period.totalExpenses).toBe(1250.5);
  });

  test('submitted period is never mutated; expense rolls to next open period', async () => {
    const { db, app } = setup({
      'projects/proj-1/drawPeriods/proj-1-2026-12-A': {
        projectId: 'proj-1',
        status: 'submitted',
        periodStart: '2026-12-01',
        periodEnd: '2026-12-15',
        expenseIds: ['other-exp'],
        totalExpenses: 500,
        totalInvoices: 0,
        totalDraw: 500,
      },
    });
    await markPaid(app); // paidDate 2026-12-12 → period A (submitted)

    const submitted = db.store.get('projects/proj-1/drawPeriods/proj-1-2026-12-A');
    expect(submitted.expenseIds).toEqual(['other-exp']);
    expect(submitted.totalDraw).toBe(500);

    const next = db.store.get('projects/proj-1/drawPeriods/proj-1-2026-12-B');
    expect(next.status).toBe('open');
    expect(next.expenseIds).toEqual(['ap-inv-1']);
    expect(next.totalDraw).toBe(1250.5);

    const expense = db.store.get('projects/proj-1/expenses/ap-inv-1');
    expect(expense.drawPeriodId).toBe('proj-1-2026-12-B');
    expect(expense.drawAssignmentDeferredFrom).toBe('proj-1-2026-12-A');
  });

  test('un-marking paid unbills from the open draw and clears paid fields', async () => {
    const { db, app } = setup();
    await markPaid(app, { paymentStatus: 'paid', paidDate: '2026-12-12', paidAmount: 1250.5 });
    const { statusCode } = await markPaid(app, { paymentStatus: 'unpaid' });
    expect(statusCode).toBe(200);

    const period = db.store.get('projects/proj-1/drawPeriods/proj-1-2026-12-A');
    expect(period.expenseIds).toEqual([]);
    expect(period.totalDraw).toBe(0);
    const expense = db.store.get('projects/proj-1/expenses/ap-inv-1');
    expect(expense.drawPeriodId).toBeNull();
    const inv = db.store.get('ap_invoices/inv-1');
    expect(inv.paymentStatus).toBe('unpaid');
    expect(inv.paidDate).toBeNull();
    expect(inv.paidAmount).toBeNull();
  });

  test('already-billed expense is not re-added if its origin period reopens', async () => {
    const { db, app } = setup({
      'projects/proj-1/drawPeriods/proj-1-2026-12-A': {
        projectId: 'proj-1', status: 'open',
        periodStart: '2026-12-01', periodEnd: '2026-12-15',
        expenseIds: [], totalExpenses: 0, totalInvoices: 0, totalDraw: 0,
      },
      'projects/proj-1/drawPeriods/proj-1-2026-12-B': {
        projectId: 'proj-1', status: 'open',
        periodStart: '2026-12-16', periodEnd: '2026-12-31',
        expenseIds: ['ap-inv-1'], totalExpenses: 1250.5,
        totalInvoices: 0, totalDraw: 1250.5,
      },
      'projects/proj-1/expenses/ap-inv-1': {
        apInvoiceId: 'inv-1', amount: 1250.5, date: '2026-12-12',
        status: 'reconciled', source: 'ap_invoice',
        drawPeriodId: 'proj-1-2026-12-B',
        drawAssignmentDeferredFrom: 'proj-1-2026-12-A',
      },
    });
    await markPaid(app); // date maps to A, but already billed in B

    expect(db.store.get('projects/proj-1/drawPeriods/proj-1-2026-12-A').expenseIds)
      .toEqual([]);
    expect(db.store.get('projects/proj-1/drawPeriods/proj-1-2026-12-B').totalDraw)
      .toBe(1250.5);
  });

  test('marking paid without paidAmount keeps a recorded paidAmount', async () => {
    const { db, app } = setup({
      'ap_invoices/inv-1': { ...INVOICE, paidAmount: 1200 },
    });
    await markPaid(app); // UI sends paidDate only
    expect(db.store.get('ap_invoices/inv-1').paidAmount).toBe(1200);
    expect(db.store.get('ap_invoices/inv-1').paymentStatus).toBe('paid');
  });
});


describe('lien-waiver pay gate', () => {
  test('paid without waiver → 422, invoice unchanged', async () => {
    const { db, app } = setup({ 'ap_invoices/inv-1': { ...INVOICE, lienWaiverReceived: false } });
    const r = await markPaid(app);
    expect(r.statusCode).toBe(422);
    expect(r.payload.code).toBe('LIEN_WAIVER_REQUIRED');
    expect(db.store.get('ap_invoices/inv-1').paymentStatus).toBe('unpaid');
  });
  test('paid with waiver in request → 200, waiver stamped', async () => {
    const { db, app } = setup({ 'ap_invoices/inv-1': { ...INVOICE, lienWaiverReceived: false } });
    const r = await markPaid(app, { paymentStatus: 'paid', paidDate: '2026-12-12', lienWaiverReceived: true });
    expect(r.statusCode).toBe(200);
    expect(db.store.get('ap_invoices/inv-1').lienWaiverReceived).toBe(true);
    expect(db.store.get('ap_invoices/inv-1').lienWaiverReceivedBy).toBe('tyler-1');
  });
  test('GC override with reason → 200, override stamped', async () => {
    const { db, app } = setup({ 'ap_invoices/inv-1': { ...INVOICE, lienWaiverReceived: false } });
    const r = await markPaid(app, { paymentStatus: 'paid', paidDate: '2026-12-12', lienWaiverOverrideReason: 'waiver in transit, Tyler approved' });
    expect(r.statusCode).toBe(200);
    expect(db.store.get('ap_invoices/inv-1').lienWaiverOverrideReason).toContain('Tyler approved');
  });
  test('PM override attempt → 422', async () => {
    const { app } = setup({ 'ap_invoices/inv-1': { ...INVOICE, lienWaiverReceived: false } });
    const r = await invoke(app, {
      user: { uid: 'pm-1' }, userProfile: { role: 'projectManager' },
      params: { id: 'inv-1' }, query: {}, headers: {},
      body: { paymentStatus: 'paid', lienWaiverOverrideReason: 'trust me' },
    });
    expect(r.statusCode).toBe(422);
  });
});

describe('Action Center inline payment log', () => {
  const log = (app: any, paymentLog: any) => markPaid(app, { paymentLog });
  test('homeowner paid in full, waiver missing: logged, waiver NOT faked, no expense/draw', async () => {
    const { db, app } = setup({ 'ap_invoices/inv-1': { ...INVOICE, lienWaiverReceived: false } });
    const r = await log(app, { date: '2026-12-20', payer: 'homeowner', amount: 1250.5, notes: 'Owner paid direct, check 1042', waiverMissingAcknowledged: true });
    expect(r.statusCode).toBe(200);
    expect(r.payload.warning).toContain('homeowner');
    const inv = db.store.get('ap_invoices/inv-1');
    expect(inv.paymentStatus).toBe('paid');
    expect(inv.paidAmount).toBe(1250.5);
    expect(inv.paidDate).toBe('2026-12-20');
    expect(inv.paymentPayer).toBe('homeowner');
    expect(inv.paymentNotes).toContain('check 1042');
    expect(inv.lienWaiverReceived).toBe(false);
    expect(inv.lienWaiverMissingAcknowledgedBy).toBe('tyler-1');
    expect(inv.paymentLogs).toHaveLength(1);
    expect(inv.paymentLogs[0].recordedBy).toBe('tyler-1');
    expect(db.store.get('projects/proj-1/expenses/ap-inv-1')).toBeUndefined();
  });
  test('waiver missing without acknowledgment → 422, unchanged', async () => {
    const { db, app } = setup({ 'ap_invoices/inv-1': { ...INVOICE, lienWaiverReceived: false } });
    const r = await log(app, { date: '2026-12-20', payer: 'skyeline', amount: 1250.5 });
    expect(r.statusCode).toBe(422);
    expect(r.payload.code).toBe('LIEN_WAIVER_MISSING_ACK_REQUIRED');
    expect(db.store.get('ap_invoices/inv-1').paymentStatus).toBe('unpaid');
  });
  test('skyeline partial then completes: cumulative, expense+draw once', async () => {
    const { db, app } = setup();
    let r = await log(app, { date: '2026-12-20', payer: 'skyeline', amount: 250.5, notes: 'deposit' });
    expect(r.statusCode).toBe(200);
    expect(db.store.get('ap_invoices/inv-1').paymentStatus).toBe('partial');
    expect(db.store.get('projects/proj-1/expenses/ap-inv-1')).toBeUndefined();
    r = await log(app, { date: '2026-12-27', payer: 'skyeline', amount: 1000 });
    expect(r.statusCode).toBe(200);
    const inv = db.store.get('ap_invoices/inv-1');
    expect(inv.paymentStatus).toBe('paid');
    expect(inv.paidAmount).toBe(1250.5);
    expect(inv.paymentLogs).toHaveLength(2);
    expect(db.store.get('projects/proj-1/expenses/ap-inv-1').amount).toBe(1250.5);
  });
  test('overpayment and bad payer/date rejected', async () => {
    const { app } = setup();
    expect((await log(app, { date: '2026-12-20', payer: 'skyeline', amount: 9999 })).statusCode).toBe(422);
    expect((await log(app, { date: '2026-02-30', payer: 'skyeline', amount: 1 })).statusCode).toBe(400);
    expect((await log(app, { date: '2026-12-20', payer: 'cousin', amount: 1 })).statusCode).toBe(400);
  });
});

describe('payment log payer guards (Claude review)', () => {
  const log = (app: any, paymentLog: any) => markPaid(app, { paymentLog });
  test('split homeowner+skyeline bills only skyeline share', async () => {
    const { db, app } = setup();
    await log(app, { date: '2026-12-20', payer: 'homeowner', amount: 250.5 });
    const r = await log(app, { date: '2026-12-27', payer: 'skyeline', amount: 1000 });
    expect(r.statusCode).toBe(200);
    expect(db.store.get('projects/proj-1/expenses/ap-inv-1').amount).toBe(1000);
  });
  test('skyeline partial + homeowner completes bills skyeline share', async () => {
    const { db, app } = setup();
    await log(app, { date: '2026-12-20', payer: 'skyeline', amount: 250.5 });
    await log(app, { date: '2026-12-27', payer: 'homeowner', amount: 1000 });
    expect(db.store.get('projects/proj-1/expenses/ap-inv-1').amount).toBe(250.5);
  });
  test('homeowner-paid assigned a job later creates no expense', async () => {
    const { db, app } = setup({ 'ap_invoices/inv-1': { ...INVOICE, jobName: null, paymentStatus: 'paid', paidAmount: 1250.5, paymentPayer: 'homeowner', skyelinePaidAmount: 0 } });
    const r = await markPaid(app, { jobName: 'Gardanier Residence' });
    expect(r.statusCode).toBe(200);
    expect(db.store.get('projects/proj-1/expenses/ap-inv-1')).toBeUndefined();
  });
  test('PM cannot log paid without waiver; GC needs notes', async () => {
    const { app } = setup({ 'ap_invoices/inv-1': { ...INVOICE, lienWaiverReceived: false } });
    const pm = await invoke(app, { user: { uid: 'pm-1' }, userProfile: { role: 'projectManager' }, params: { id: 'inv-1' }, query: {}, headers: {},
      body: { paymentLog: { date: '2026-12-20', payer: 'skyeline', amount: 10, notes: 'paid', waiverMissingAcknowledged: true } } });
    expect(pm.statusCode).toBe(422);
    const noNotes = await log(app, { date: '2026-12-20', payer: 'skyeline', amount: 10, waiverMissingAcknowledged: true });
    expect(noNotes.statusCode).toBe(422);
  });
});

describe('undo clears payer state', () => {
  test('homeowner log → undo → mark paid creates expense, logs voided', async () => {
    const { db, app } = setup();
    await markPaid(app, { paymentLog: { date: '2026-12-20', payer: 'homeowner', amount: 1250.5 } });
    expect(db.store.get('projects/proj-1/expenses/ap-inv-1')).toBeUndefined();
    await markPaid(app, { paymentStatus: 'unpaid' });
    let inv = db.store.get('ap_invoices/inv-1');
    expect(inv.paymentPayer).toBeNull();
    expect(inv.skyelinePaidAmount).toBeNull();
    expect(inv.paymentLogs).toEqual([]);
    expect(inv.voidedPaymentLogs).toHaveLength(1);
    await markPaid(app);
    inv = db.store.get('ap_invoices/inv-1');
    expect(inv.paymentStatus).toBe('paid');
    expect(db.store.get('projects/proj-1/expenses/ap-inv-1').amount).toBe(1250.5);
  });
});
