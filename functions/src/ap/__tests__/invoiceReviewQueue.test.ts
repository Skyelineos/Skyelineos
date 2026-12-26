/**
 * AI invoice human-review queue (feat/70-ai): extraction → pending_review
 * → human approve/edit/reject → only then an AP invoice exists.
 * Dedupe by vendor+invoice#+amount; unknown job stays unknown.
 */
import { describe, test, expect, jest } from '@jest/globals';
import {
  enqueueExtractedInvoice, approveQueueItem, rejectQueueItem,
  invoiceDedupeKey, registerInvoiceReviewRoutes,
} from '../invoiceReviewQueue';

jest.mock('firebase-admin', () => ({
  firestore: Object.assign(() => (globalThis as any).__fakeDb, {
    FieldValue: {
      serverTimestamp: () => 'SERVER_TIMESTAMP',
      delete: () => ({ __delete: true }),
    },
    Timestamp: {
      now: () => ({ toMillis: () => Date.now() }),
      fromMillis: (ms: number) => ({ toMillis: () => ms }),
    },
  }),
}));

function makeDb(seed: Record<string, any> = {}) {
  const store = new Map<string, any>(Object.entries(seed));
  let auto = 0;
  const docRef = (path: string): any => ({
    id: path.split('/').pop() as string,
    path,
    get: async () => {
      const data = store.get(path);
      return { id: path.split('/').pop(), exists: data !== undefined, data: () => data, ref: docRef(path) };
    },
    set: async (data: any) => { store.set(path, { ...data }); },
    create: async (data: any) => {
      if (store.has(path)) { const e: any = new Error('already exists'); e.code = 6; throw e; }
      store.set(path, { ...data });
    },
    update: async (data: any) => { store.set(path, { ...(store.get(path) || {}), ...data }); },
    collection: (name: string) => collectionRef(`${path}/${name}`),
  });
  const collectionRef = (path: string): any => {
    const query = (filters: Array<[string, any]>, limitN: number | null): any => ({
      where: (f: string, _op: string, v: any) => query([...filters, [f, v]], limitN),
      limit: (n: number) => query(filters, n),
      orderBy: () => query(filters, limitN),
      get: async () => {
        let docs = Array.from(store.entries())
          .filter(([p]) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'))
          .filter(([, d]) => filters.every(([f, v]) => d?.[f] === v))
          .map(([p, d]) => ({ id: p.split('/').pop() as string, exists: true, data: () => d, ref: docRef(p) }));
        if (limitN != null) docs = docs.slice(0, limitN);
        return { docs, empty: docs.length === 0, size: docs.length };
      },
    });
    return {
      doc: (id?: string) => docRef(`${path}/${id || `auto-${++auto}`}`),
      where: (f: string, op: string, v: any) => query([[f, v]], null),
      orderBy: () => query([], null),
      select: () => query([], null),
      get: () => query([], null).get(),
    };
  };
  return {
    store,
    collection: (name: string) => collectionRef(name),
    runTransaction: async (fn: (tx: any) => Promise<any>) => fn({
      get: async (ref: any) => ref.get(),
      set: async (ref: any, data: any) => ref.set(data),
      create: async (ref: any, data: any) => ref.create(data),
      update: async (ref: any, data: any) => ref.update(data),
    }),
  };
}

const PROJECTS = {
  'projects/p1': { name: 'Gardanier Residence' },
  'projects/p2': { name: 'Duplex' },
  'projects/p3': { name: 'Duplex' },
};
const EXTRACTION = {
  vendor: 'BearCo Electric, LLC', invoiceNumber: 'INV-1042', amount: 1250.5,
  billDate: '2026-12-10', dueDate: '2027-01-09', confidence: 'high',
  projectReference: null as string | null, attachmentPaths: ['ap-invoices/x.pdf'],
};
const apDocs = (db: any) => Array.from(db.store.keys()).filter((p: string) => p.startsWith('ap_invoices/'));
const queueDocs = (db: any) => Array.from(db.store.keys()).filter((p: string) => p.startsWith('invoice_review_queue/'));

describe('invoiceDedupeKey', () => {
  test('normalizes vendor punctuation/case and invoice separators', () => {
    expect(invoiceDedupeKey('BearCo Electric, LLC', 'INV-1042', 1250.5))
      .toBe(invoiceDedupeKey('bearco electric llc', 'inv 1042', 1250.50));
    expect(invoiceDedupeKey('BearCo', 'INV-1042', 1250.51))
      .not.toBe(invoiceDedupeKey('BearCo', 'INV-1042', 1250.5));
  });
  test('missing any part → no key (cannot dedupe reliably)', () => {
    expect(invoiceDedupeKey('BearCo', null, 10)).toBeNull();
    expect(invoiceDedupeKey(null, 'INV-1', 10)).toBeNull();
    expect(invoiceDedupeKey('BearCo', 'INV-1', null)).toBeNull();
  });
});

describe('enqueue → pending_review, nothing payable yet', () => {
  test('high-confidence extraction still waits; unknown job stays unknown', async () => {
    const db = makeDb({ ...PROJECTS });
    const r = await enqueueExtractedInvoice(db as any, EXTRACTION, 'analyze_bill');
    expect(r.status).toBe('pending_review');
    expect(r.duplicate).toBe(false);
    const item = db.store.get(`invoice_review_queue/${r.id}`);
    expect(item.status).toBe('pending_review');
    expect(item.projectId).toBeNull();
    expect(item.jobName).toBeNull();
    expect(apDocs(db)).toEqual([]); // no AP invoice before human approval
  });

  test('duplicate extraction (same vendor+invoice#+amount) queues once', async () => {
    const db = makeDb({ ...PROJECTS });
    const a = await enqueueExtractedInvoice(db as any, EXTRACTION, 'gmail_scan');
    const b = await enqueueExtractedInvoice(db as any,
      { ...EXTRACTION, vendor: 'bearco electric llc', invoiceNumber: 'inv 1042' }, 'gmail_scan');
    expect(b.duplicate).toBe(true);
    expect(b.id).toBe(a.id);
    expect(queueDocs(db)).toHaveLength(1);
  });

  test('unambiguous job name stamps; ambiguous name stays unassigned', async () => {
    const db = makeDb({ ...PROJECTS });
    const a = await enqueueExtractedInvoice(db as any,
      { ...EXTRACTION, projectReference: 'Gardanier Residence' }, 'gmail_scan');
    expect(db.store.get(`invoice_review_queue/${a.id}`).projectId).toBe('p1');
    const b = await enqueueExtractedInvoice(db as any,
      { ...EXTRACTION, invoiceNumber: 'INV-9', projectReference: 'Duplex' }, 'gmail_scan');
    const item = db.store.get(`invoice_review_queue/${b.id}`);
    expect(item.projectId).toBeNull();
    expect(item.jobName).toBe('Duplex');
  });

  test('unknown explicit projectId is rejected, never guessed', async () => {
    const db = makeDb({ ...PROJECTS });
    await expect(enqueueExtractedInvoice(db as any,
      { ...EXTRACTION, projectId: 'nope' }, 'manual_intake'))
      .rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('approve / reject', () => {
  test('approve creates exactly one AP invoice; re-approve is idempotent', async () => {
    const db = makeDb({ ...PROJECTS });
    const { id } = await enqueueExtractedInvoice(db as any, EXTRACTION, 'gmail_scan');
    const first = await approveQueueItem(db as any, id, 'tyler-1');
    const ap = db.store.get(`ap_invoices/${first.apInvoiceId}`);
    expect(ap).toMatchObject({
      vendor: 'BearCo Electric, LLC', invoiceNumber: 'INV-1042', amount: 1250.5,
      status: 'approved', paymentStatus: 'unpaid', projectId: null, reviewQueueId: id,
    });
    expect(db.store.get(`invoice_review_queue/${id}`).status).toBe('approved');
    const second = await approveQueueItem(db as any, id, 'tyler-1');
    expect(second).toEqual({ apInvoiceId: first.apInvoiceId, alreadyApproved: true });
    expect(apDocs(db)).toHaveLength(1);
    // Same invoice re-extracted after approval → duplicate of the payable.
    const again = await enqueueExtractedInvoice(db as any, EXTRACTION, 'gmail_scan');
    expect(again.duplicate).toBe(true);
    expect(again.duplicateOf).toBe('ap_invoice');
  });

  test('approve with human edits uses corrected values', async () => {
    const db = makeDb({ ...PROJECTS });
    const { id } = await enqueueExtractedInvoice(db as any,
      { vendor: 'BearCo', amount: null, confidence: 'low' }, 'analyze_bill');
    await expect(approveQueueItem(db as any, id, 'tyler-1'))
      .rejects.toMatchObject({ code: 'bad_request' }); // amount required
    const r = await approveQueueItem(db as any, id, 'tyler-1',
      { amount: 900, invoiceNumber: 'INV-77', projectId: 'p1' });
    const ap = db.store.get(`ap_invoices/${r.apInvoiceId}`);
    expect(ap.amount).toBe(900);
    expect(ap.invoiceNumber).toBe('INV-77');
    expect(ap.projectId).toBe('p1');
    expect(ap.jobName).toBe('Gardanier Residence');
  });

  test('reject creates nothing; rejected item cannot be approved but can re-queue', async () => {
    const db = makeDb({ ...PROJECTS });
    const { id } = await enqueueExtractedInvoice(db as any, EXTRACTION, 'gmail_scan');
    await rejectQueueItem(db as any, id, 'tyler-1', 'not ours');
    expect(apDocs(db)).toEqual([]);
    await expect(approveQueueItem(db as any, id, 'tyler-1'))
      .rejects.toMatchObject({ code: 'conflict' });
    const re = await enqueueExtractedInvoice(db as any, EXTRACTION, 'gmail_scan');
    expect(re.duplicate).toBe(false);
    expect(db.store.get(`invoice_review_queue/${id}`).status).toBe('pending_review');
  });

  test('edit-into-duplicate on approve → conflict, no second payable', async () => {
    const db = makeDb({ ...PROJECTS });
    const a = await enqueueExtractedInvoice(db as any, EXTRACTION, 'gmail_scan');
    await approveQueueItem(db as any, a.id, 'tyler-1');
    const b = await enqueueExtractedInvoice(db as any,
      { vendor: 'Other Co', invoiceNumber: 'X-1', amount: 5 }, 'gmail_scan');
    await expect(approveQueueItem(db as any, b.id, 'tyler-1',
      { vendor: 'BearCo Electric LLC', invoiceNumber: 'INV1042', amount: 1250.5 }))
      .rejects.toMatchObject({ code: 'conflict' });
    expect(apDocs(db)).toHaveLength(1);
  });
});

describe('routes', () => {
  function setup(role = 'admin') {
    const db = makeDb({ ...PROJECTS });
    (globalThis as any).__fakeDb = db;
    const routes = new Map<string, any[]>();
    const register = (m: string) => (path: string, ...h: any[]) => routes.set(`${m} ${path}`, h);
    registerInvoiceReviewRoutes(
      { get: register('GET'), post: register('POST'), patch: register('PATCH') } as any, db as any);
    const invoke = async (method: string, path: string, body: any = {}, params: any = {}, query: any = {}) => {
      let statusCode = 200; let payload: any;
      const res: any = { status: (c: number) => { statusCode = c; return res; }, json: (d: any) => { payload = d; return res; } };
      for (const h of routes.get(`${method} ${path}`)!) {
        let advanced = false;
        await h({ user: { uid: 'tyler-1' }, userProfile: { role }, params, body, query, headers: {} },
          res, () => { advanced = true; });
        if (!advanced) break;
      }
      return { statusCode, payload };
    };
    return { db, invoke };
  }

  test('intake → list → edit → approve flow; PM is forbidden', async () => {
    const { db, invoke } = setup();
    const intake = await invoke('POST', '/api/ap/review-queue', { extraction: EXTRACTION, source: 'analyze_bill' });
    expect(intake.statusCode).toBe(201);
    const id = intake.payload.id;
    const list = await invoke('GET', '/api/ap/review-queue');
    expect(list.payload.items).toHaveLength(1);
    const edit = await invoke('PATCH', '/api/ap/review-queue/:id', { amount: 1300 }, { id });
    expect(edit.payload.item.amount).toBe(1300);
    expect(apDocs(db)).toEqual([]);
    const approve = await invoke('POST', '/api/ap/review-queue/:id/approve', {}, { id });
    expect(approve.statusCode).toBe(200);
    expect(db.store.get(`ap_invoices/${approve.payload.apInvoiceId}`).amount).toBe(1300);

    const pm = setup('projectManager');
    const denied = await pm.invoke('GET', '/api/ap/review-queue');
    expect(denied.statusCode).toBe(403);
  });
});
