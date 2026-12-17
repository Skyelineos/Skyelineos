/**
 * AP projectId attribution (wave 3B, Dec 17, 2026).
 *
 * Invoices stamp projectId when assignment is explicit or the jobName
 * matches exactly one project; ambiguous/unmatched stays unassigned.
 * Readers prefer the stamp over the name; a dangling stamp never falls
 * back to a stale name. Legacy unstamped invoices heal on update.
 */
import { describe, test, expect, jest } from '@jest/globals';
import {
  attributeByJobName,
  resolveApProjectId,
} from '../projectAttribution';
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
jest.mock('../invoiceEmailScanner', () => ({ scanInvoices: jest.fn() }));
jest.mock('../pdfExtractor', () => ({ extractInvoiceFromStoragePath: jest.fn() }));
jest.mock('../telegramCallbackHandler', () => ({ handleTelegramCallback: jest.fn() }));
jest.mock('resend', () => ({ Resend: class {} }));
jest.mock('../../qbo/expenseSync', () => ({ pushDrawToQbo: jest.fn() }));

const PROJECTS = [
  { id: 'p1', name: 'Gardanier Residence' },
  { id: 'p2', name: 'Duplex' },
  { id: 'p3', name: 'Duplex' },
];

describe('attributeByJobName / resolveApProjectId', () => {
  test('unambiguous name stamps (trimmed, case-insensitive)', () => {
    expect(attributeByJobName('  gardanier residence ', PROJECTS)).toEqual({
      projectId: 'p1', jobName: 'Gardanier Residence',
      source: 'name_match', ambiguous: false,
    });
  });

  test('duplicate name is ambiguous → unassigned, raw name kept', () => {
    expect(attributeByJobName('Duplex', PROJECTS)).toEqual({
      projectId: null, jobName: 'Duplex', source: null, ambiguous: true,
    });
  });

  test('unmatched / empty → unassigned', () => {
    expect(attributeByJobName('Nope', PROJECTS).projectId).toBeNull();
    expect(attributeByJobName(null, PROJECTS)).toEqual({
      projectId: null, jobName: null, source: null, ambiguous: false,
    });
  });

  test('stamp wins over stale name; dangling stamp never falls back', () => {
    expect(resolveApProjectId(
      { projectId: 'p2', jobName: 'Gardanier Residence' }, PROJECTS,
    )).toBe('p2');
    expect(resolveApProjectId(
      { projectId: 'deleted', jobName: 'Gardanier Residence' }, PROJECTS,
    )).toBeNull();
    expect(resolveApProjectId({ jobName: 'Duplex' }, PROJECTS)).toBeNull();
    expect(resolveApProjectId({ jobName: 'Gardanier Residence' }, PROJECTS)).toBe('p1');
  });
});

// ── Fake Firestore + Express (same pattern as apPaidDrawAssignment) ────────

function makeDb(seed: Record<string, any> = {}) {
  const store = new Map<string, any>(Object.entries(seed));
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
      const out = { ...(store.get(path) || {}) };
      for (const [k, v] of Object.entries(data)) {
        if (v && typeof v === 'object' && '__arrayUnion' in (v as any)) {
          const arr = Array.isArray(out[k]) ? out[k] : [];
          out[k] = arr.includes((v as any).__arrayUnion)
            ? arr : [...arr, (v as any).__arrayUnion];
        } else out[k] = v;
      }
      store.set(path, out);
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
      where: (field: string, op: string, value: any) =>
        query([[field, op === 'in' ? value : value]], null),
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

function setup(invoice: Record<string, any> = {}) {
  const db = makeDb({
    'projects/p1': { name: 'Gardanier Residence' },
    'projects/p2': { name: 'Duplex' },
    'projects/p3': { name: 'Duplex' },
    'ap_invoices/inv-1': {
      vendor: 'BearCo Electric', amount: 1250.5, jobName: null,
      trade: 'Electrical', status: 'approved', paymentStatus: 'unpaid',
      lienWaiverReceived: true, invoiceDate: '2026-12-10',
      attachmentPaths: [], ...invoice,
    },
  });
  (globalThis as any).__fakeDb = db;
  const routes = new Map<string, Handler[]>();
  const register = (method: string) => (path: string, ...h: Handler[]) => {
    routes.set(`${method} ${path}`, h);
  };
  const app = { get: register('GET'), post: register('POST'), patch: register('PATCH') };
  registerApRoutes(app as any, db as any);
  const invoke = async (method: string, path: string, body: any = {}) => {
    const handlers = routes.get(`${method} ${path}`)!;
    let statusCode = 200; let payload: any;
    const res: any = {
      status: (c: number) => { statusCode = c; return res; },
      json: (d: any) => { payload = d; return res; },
    };
    for (const handler of handlers) {
      let advanced = false;
      await handler({
        user: { uid: 'tyler-1' }, userProfile: { role: 'admin' },
        params: { id: 'inv-1' }, body, query: {}, headers: {},
      }, res, () => { advanced = true; });
      if (!advanced) break;
    }
    return { statusCode, payload };
  };
  return { db, patch: (body: any) => invoke('PATCH', '/api/ap/invoices/:id', body),
    summary: () => invoke('GET', '/api/ap/summary') };
}

describe('PATCH /api/ap/invoices/:id projectId stamping', () => {
  test('explicit projectId stamps and syncs jobName (duplicate name ok)', async () => {
    const { db, patch } = setup();
    const { statusCode } = await patch({ projectId: 'p3' });
    expect(statusCode).toBe(200);
    const inv = db.store.get('ap_invoices/inv-1');
    expect(inv.projectId).toBe('p3');
    expect(inv.projectIdSource).toBe('explicit');
    expect(inv.jobName).toBe('Duplex');
  });

  test('unknown explicit projectId → 400, nothing written', async () => {
    const { db, patch } = setup();
    const { statusCode } = await patch({ projectId: 'nope' });
    expect(statusCode).toBe(400);
    expect(db.store.get('ap_invoices/inv-1').projectId).toBeUndefined();
  });

  test('conflicting jobName + projectId → 400', async () => {
    const { patch } = setup();
    const { statusCode } = await patch(
      { projectId: 'p1', jobName: 'Duplex' },
    );
    expect(statusCode).toBe(400);
  });

  test('unambiguous jobName stamps; ambiguous jobName stays unassigned', async () => {
    const a = setup();
    await a.patch({ jobName: 'gardanier residence' });
    expect(a.db.store.get('ap_invoices/inv-1').projectId).toBe('p1');
    expect(a.db.store.get('ap_invoices/inv-1').jobName).toBe('Gardanier Residence');

    const b = setup({ jobName: 'Gardanier Residence', projectId: 'p1' });
    await b.patch({ jobName: 'Duplex' });
    const inv = b.db.store.get('ap_invoices/inv-1');
    expect(inv.jobName).toBe('Duplex');
    expect(inv.projectId).toBeNull(); // stale stamp cleared, not guessed
  });

  test('explicit unassign clears stamp and name', async () => {
    const { db, patch } = setup({ jobName: 'Duplex', projectId: 'p2' });
    await patch({ projectId: null });
    const inv = db.store.get('ap_invoices/inv-1');
    expect(inv.projectId).toBeNull();
    expect(inv.jobName).toBeNull();
  });

  test('legacy unstamped invoice heals on unrelated update', async () => {
    const { db, patch } = setup({ jobName: 'Gardanier Residence' });
    await patch({ notes: 'checked' });
    const inv = db.store.get('ap_invoices/inv-1');
    expect(inv.projectId).toBe('p1');
    expect(inv.projectIdSource).toBe('name_match');
  });

  test('stamped invoice syncs jobName after project rename', async () => {
    const { db, patch } = setup({ jobName: 'Old Name', projectId: 'p1' });
    await patch({ notes: 'checked' });
    expect(db.store.get('ap_invoices/inv-1').jobName).toBe('Gardanier Residence');
    expect(db.store.get('ap_invoices/inv-1').projectId).toBe('p1');
  });

  test('marking paid with ambiguous name creates NO expense on a duplicate', async () => {
    const { db, patch } = setup({ jobName: 'Duplex' });
    const { statusCode } = await patch(
      { paymentStatus: 'paid', paidDate: '2026-12-12' },
    );
    expect(statusCode).toBe(200);
    const expenses = Array.from(db.store.keys())
      .filter((p) => p.includes('/expenses/'));
    expect(expenses).toEqual([]);
  });

  test('marking paid with explicit stamp bills that exact duplicate', async () => {
    const { db, patch } = setup({ jobName: 'Duplex', projectId: 'p3' });
    await patch({ paymentStatus: 'paid', paidDate: '2026-12-12' });
    expect(db.store.has('projects/p3/expenses/ap-inv-1')).toBe(true);
    expect(db.store.has('projects/p2/expenses/ap-inv-1')).toBe(false);
  });
});

describe('paid invoice attribution guard (Claude check)', () => {
  test('reassigning or unassigning a paid stamped invoice → 409, unchanged', async () => {
    const a = setup({ jobName: 'Duplex', projectId: 'p2', paymentStatus: 'paid' });
    expect((await a.patch({ projectId: 'p3' })).statusCode).toBe(409);
    expect(a.db.store.get('ap_invoices/inv-1').projectId).toBe('p2');
    const b = setup({ jobName: 'Duplex', projectId: 'p2', paymentStatus: 'paid' });
    expect((await b.patch({ projectId: null })).statusCode).toBe(409);
    expect(b.db.store.get('ap_invoices/inv-1').projectId).toBe('p2');
  });

  test('assigning a paid ambiguous invoice bills the picked job now', async () => {
    const { db, patch } = setup({
      jobName: 'Duplex', paymentStatus: 'paid', paidDate: '2026-12-12',
    });
    const { statusCode } = await patch({ projectId: 'p3' });
    expect(statusCode).toBe(200);
    expect(db.store.has('projects/p3/expenses/ap-inv-1')).toBe(true);
  });

  test('marking ambiguous invoice paid returns a warning, no expense', async () => {
    const { db, patch } = setup({ jobName: 'Duplex' });
    const { statusCode, payload } = await patch(
      { paymentStatus: 'paid', paidDate: '2026-12-12' },
    );
    expect(statusCode).toBe(200);
    expect(payload.warning).toContain('not assigned to a job');
    expect(Array.from(db.store.keys()).filter((p) => p.includes('/expenses/')))
      .toEqual([]);
  });

  test('blank-string projectId → 400 (only null unassigns)', async () => {
    const { patch } = setup();
    expect((await patch({ projectId: '  ' })).statusCode).toBe(400);
  });
});

describe('GET /api/ap/summary attribution', () => {
  test('stamped duplicate-name invoices group separately by projectId', async () => {
    const { db, summary } = setup({ jobName: 'Duplex', projectId: 'p2', amount: 100 });
    db.store.set('ap_invoices/inv-2', {
      vendor: 'V', amount: 200, jobName: 'Duplex', projectId: 'p3',
      trade: 'Electrical', status: 'approved', paymentStatus: 'unpaid',
    });
    db.store.set('ap_invoices/inv-3', {
      vendor: 'V', amount: 400, jobName: 'Duplex', // ambiguous, unstamped
      trade: 'Electrical', status: 'approved', paymentStatus: 'unpaid',
    });
    db.store.set('ap_invoices/inv-4', {
      vendor: 'V', amount: 800, jobName: 'Gardanier Residence',
      projectId: 'deleted', // dangling stamp: Unassigned, no name fallback
      trade: 'Electrical', status: 'approved', paymentStatus: 'unpaid',
    });
    const { statusCode, payload } = await summary();
    expect(statusCode).toBe(200);
    const byId = Object.fromEntries(
      payload.byJob.map((j: any) => [j.projectId || 'none', j]),
    );
    expect(byId.p2.total).toBe(100);
    expect(byId.p3.total).toBe(200);
    expect(byId.none.job).toBe('Duplex');
    expect(byId.none.total).toBe(400);
    const unassigned = payload.byJob.find((j: any) => j.job === 'Unassigned');
    expect(unassigned.total).toBe(800);
    expect(unassigned.projectId).toBeNull();
  });
});
