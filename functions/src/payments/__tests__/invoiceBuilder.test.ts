import { describe, test, expect, jest } from '@jest/globals';
jest.mock('firebase-admin', () => ({
  firestore: Object.assign(() => null, {
    FieldValue: { serverTimestamp: () => 'TS' },
    Timestamp: { now: () => 'NOW' },
  }),
}));
import {
  builderTotals, clientLine, evaluateApInvoice, resolveFeePct, submitInvoiceBuild,
} from '../invoiceBuilder';
import { serializeClientInvoiceForClient } from '../clientInvoice';

const PO = { status: 'signed', amount: 100000, invoicedCents: 5000000 };
const INV = {
  projectId: 'p1', status: 'approved', lienWaiverReceived: true,
  lienWaiverRef: 'portal-signed:Sam:conditional', matchedPoId: 'po1',
  matchedProjectId: 'p1', vendor: 'Framing Co', trade: 'Framing',
  invoiceNumber: '1042', amount: 25000.50, attachmentPaths: ['a.pdf'],
};

describe('eligibility gates', () => {
  test('clean invoice eligible', () => {
    const ev = evaluateApInvoice('a1', INV, 'p1', PO, PO.invoicedCents);
    expect(ev.eligible).toBe(true);
    expect(ev.line?.amountCents).toBe(2500050);
  });
  test('missing waiver / PO / approval each block with reason', () => {
    expect(evaluateApInvoice('a', { ...INV, lienWaiverReceived: false }, 'p1', PO, 0).reasons)
      .toContain('lien_waiver_missing');
    expect(evaluateApInvoice('a', { ...INV, matchedPoId: null }, 'p1', null, null).reasons)
      .toContain('po_not_matched');
    expect(evaluateApInvoice('a', { ...INV, status: 'pending_review' }, 'p1', PO, 0).reasons)
      .toContain('not_approved');
  });
  test('over PO amount and already billed block', () => {
    expect(evaluateApInvoice('a', INV, 'p1', PO, 10000001).reasons).toContain('over_po_amount');
    expect(evaluateApInvoice('a', { ...INV, clientInvoiceId: 'inv-x' }, 'p1', PO, 0).reasons)
      .toContain('already_billed');
  });
});

describe('totals', () => {
  const line = evaluateApInvoice('a1', INV, 'p1', PO, 0).line!;
  test('fee + admin, cents exact', () => {
    const t = builderTotals([line], 10, 2500000);
    expect(t.subtotalCents).toBe(2500050);
    expect(t.feeCents).toBe(250005);
    expect(t.totalCents).toBe(2500050 + 250005 + 2500000);
  });
  test('unknown fee -> total null, never guessed; explicit 0 works', () => {
    expect(builderTotals([line], null, 0).totalCents).toBeNull();
    expect(builderTotals([line], 0, 0).totalCents).toBe(2500050);
    expect(resolveFeePct({}, {})).toBeNull();
    expect(resolveFeePct({ contractorFeePct: 10 }, {})).toBe(10);
  });
  test('client line hides PO amount', () => {
    const c: any = clientLine(line);
    expect(c.poAmountCents).toBeUndefined();
    expect(c.lienWaiverOnFile).toBe(true);
  });
});

// Minimal tx fake
function makeDb(seed: Record<string, any>) {
  const store = new Map(Object.entries(seed));
  const ref = (path: string): any => ({
    id: path.split('/').pop(), path,
    collection: (n: string) => ({ doc: (id: string) => ref(`${path}/${n}/${id}`) }),
  });
  const db: any = {
    collection: (n: string) => ({ doc: (id: string) => ref(`${n}/${id}`) }),
    runTransaction: async (fn: any) => fn({
      get: async (r: any) => ({
        id: r.id, exists: store.has(r.path), data: () => store.get(r.path),
      }),
      create: (r: any, data: any) => {
        if (store.has(r.path)) throw new Error('exists');
        store.set(r.path, data);
      },
      update: (r: any, data: any) => store.set(r.path, { ...store.get(r.path), ...data }),
    }),
  };
  return { db, store };
}

describe('submit encapsulates', () => {
  const seed = () => ({
    'projects/p1': { name: 'Gardanier', contractorFeePct: 10 },
    'projects/p1/drawPeriods/per1': {
      status: 'open', drawNumber: 9, periodLabel: 'Dec 16-31', processDate: '2027-01-01',
      invoiceIds: ['a1'], totalExpenses: 0, totalChangeOrders: 0, projectName: 'Gardanier',
    },
    'ap_invoices/a1': { ...INV },
    'projects/p1/purchaseOrders/po1': { ...PO },
  });
  test('creates snapshot invoice, stamps AP, closes draw; re-submit idempotent', async () => {
    const { db, store } = makeDb(seed());
    const out = await submitInvoiceBuild(db, 'p1', 'per1', 'tyler');
    expect(out.ok).toBe(true);
    expect(out.totals?.totalCents).toBe(2500050 + 250005);
    const inv = store.get('projects/p1/clientInvoices/inv-per1');
    expect(inv.snapshot.lines[0].lienWaiverOnFile).toBe(true);
    expect(JSON.stringify(inv.snapshot)).not.toContain('poAmountCents');
    expect(store.get('projects/p1/clientInvoices/inv-per1/internal/snapshot').lines[0].lienWaiverRef).toContain('portal-signed');
    expect(store.get('ap_invoices/a1').clientInvoiceId).toBe('inv-per1');
    expect(store.get('projects/p1/drawPeriods/per1').status).toBe('submitted');
    const again = await submitInvoiceBuild(db, 'p1', 'per1', 'tyler');
    expect(again.ok).toBe(true);
    expect(again.code).toBe('already_submitted');
  });
  test('gate failure aborts whole submit, nothing written', async () => {
    const s = seed(); (s['ap_invoices/a1'] as any).lienWaiverReceived = false;
    const { db, store } = makeDb(s);
    const out = await submitInvoiceBuild(db, 'p1', 'per1', 'tyler');
    expect(out.ok).toBe(false);
    expect(store.has('projects/p1/clientInvoices/inv-per1')).toBe(false);
    expect(store.get('projects/p1/drawPeriods/per1').status).toBe('open');
  });
  test('client DTO snapshot has no PO amount / AP id', async () => {
    const { db, store } = makeDb(seed());
    await submitInvoiceBuild(db, 'p1', 'per1', 'tyler');
    const dto = serializeClientInvoiceForClient('inv-per1',
      store.get('projects/p1/clientInvoices/inv-per1'));
    expect(dto.snapshot.lines[0].vendor).toBe('Framing Co');
    expect(JSON.stringify(dto)).not.toContain('poAmountCents');
    expect(JSON.stringify(dto)).not.toContain('apInvoiceId');
    expect(dto.snapshot.feePct).toBe(10);
  });
});
