/**
 * Cost ledger slice: one register over ap_invoices + project expenses +
 * clientInvoices. Pins the semantics that must not lie: AP/expense
 * dedupe, pending-review candidates out of billed totals, unknown
 * amounts never zero, jobName join never guessed, draft/void client
 * invoices out of receivables, finance gate on the routes.
 */
import { describe, test, expect, jest } from '@jest/globals';

jest.mock('firebase-admin', () => ({
  firestore: Object.assign(() => (globalThis as any).__fakeDb, {
    FieldValue: { serverTimestamp: () => 'TS' },
    Timestamp: { now: () => 'NOW' },
  }),
}));

import { buildCostLedger, type LedgerInput } from '../costLedger';
import { registerCostLedgerRoutes } from '../costLedgerRoutes';

const TODAY = '2026-12-17';

function baseInput(): LedgerInput {
  return {
    today: TODAY,
    projects: [
      { id: 'p1', name: 'Gardanier' },
      { id: 'p2', name: 'Watkins' },
    ],
    apInvoices: [
      // Paid in full → auto-created expense ap-a1 below is the same money.
      { id: 'a1', data: { vendor: 'Premier Truss', amount: 10000, jobName: 'Gardanier', trade: 'Framing', status: 'approved', paymentStatus: 'paid', paidAmount: 10000, invoiceDate: '2026-12-01' } },
      // Partial: $4,000 billed, $1,500 paid, $2,500 still owed.
      { id: 'a2', data: { vendor: 'Hearth and Home', amount: 4000, jobName: 'gardanier', trade: 'Masonry', status: 'auto_approved', paymentStatus: 'partial', paidAmount: 1500, invoiceDate: '2026-12-05' } },
      // Candidate only — not a confirmed bill yet.
      { id: 'a3', data: { vendor: 'Maybe Sub', amount: 999, jobName: 'Gardanier', status: 'pending_review', paymentStatus: 'unpaid', invoiceDate: '2026-12-10' } },
      // Amount never extracted — unknown, not $0.
      { id: 'a4', data: { vendor: 'No Amount Co', amount: null, jobName: 'Gardanier', status: 'approved', paymentStatus: 'unpaid', invoiceDate: '2026-12-11' } },
      { id: 'a5', data: { vendor: 'Rejected Co', amount: 500, jobName: 'Gardanier', status: 'rejected', paymentStatus: 'unpaid' } },
      // No project with this job name → unassigned, never guessed.
      { id: 'a6', data: { vendor: 'Lost Co', amount: 700, jobName: 'Nonexistent Job', status: 'approved', paymentStatus: 'unpaid', invoiceDate: '2026-12-02' } },
      // Paid with a date but no paidAmount (the AP UI path) → paid in full.
      { id: 'a7', data: { vendor: 'Watkins Sub', amount: 2000.5, jobName: 'Watkins', status: 'approved', paymentStatus: 'paid', paidAmount: null, paidDate: '2026-12-03', invoiceDate: '2026-11-28' } },
    ],
    expenses: [
      // Duplicate of a1 (AP-paid auto-expense) — listed, not double-counted.
      { id: 'ap-a1', projectId: 'p1', data: { vendor: 'Premier Truss', amount: 10000, date: '2026-12-01', status: 'reconciled', apInvoiceId: 'a1', category: 'materials' } },
      // Direct receipt — real cost, counts once.
      { id: 'e1', projectId: 'p1', data: { vendor: 'Home Depot', amount: 250.25, date: '2026-12-06', status: 'pending', category: 'materials' } },
      { id: 'e2', projectId: 'p1', data: { vendor: 'Voided', amount: 80, date: '2026-12-06', status: 'void' } },
      // Linked AP invoice was rejected → expense is the only record, counts.
      { id: 'e3', projectId: 'p1', data: { vendor: 'Rejected Co', amount: 500, date: '2026-12-07', status: 'reconciled', apInvoiceId: 'a5' } },
    ],
    clientInvoices: [
      // Sent, past due, partially paid → overdue balance.
      { id: 'inv-d1', projectId: 'p1', data: { projectName: 'Gardanier', drawPeriodId: 'd1', drawNumber: 8, periodLabel: 'Dec 1-15', status: 'partially_paid', amountDueCents: 2000000, amountPaidCents: 500000, balanceCents: 1500000, dueDate: '2026-12-16' } },
      { id: 'inv-d2', projectId: 'p1', data: { projectName: 'Gardanier', drawPeriodId: 'd2', drawNumber: 9, periodLabel: 'Dec 16-31', status: 'draft', amountDueCents: 300000, amountPaidCents: 0, balanceCents: 300000, dueDate: null } },
      { id: 'inv-d3', projectId: 'p1', data: { projectName: 'Gardanier', drawPeriodId: 'd3', drawNumber: 7, periodLabel: 'Nov', status: 'void', amountDueCents: 100000, amountPaidCents: 0, balanceCents: 100000, dueDate: '2026-11-30' } },
    ],
  };
}

describe('buildCostLedger', () => {
  test('per-project totals in cents with AP/expense dedupe', () => {
    const ledger = buildCostLedger(baseInput());
    const g = ledger.projects.find((p) => p.projectId === 'p1')!;

    // AP billed = a1 + a2 only (pending a3, unknown a4, rejected a5 out).
    expect(g.ap.billedCents).toBe(1400000);
    expect(g.ap.paidCents).toBe(1150000);
    expect(g.ap.balanceCents).toBe(250000);
    expect(g.ap.pendingReviewCents).toBe(99900);
    expect(g.ap.pendingReviewCount).toBe(1);
    expect(g.ap.unknownAmountCount).toBe(1);
    expect(g.hasUnknownAmounts).toBe(true);

    // Expenses: e1 + e3 count; ap-a1 duplicate excluded, e2 void excluded.
    expect(g.expenses.totalCents).toBe(75025);
    expect(g.expenses.duplicateExcludedCents).toBe(1000000);
    expect(g.expenses.duplicateExcludedCount).toBe(1);

    expect(g.cost.incurredCents).toBe(1400000 + 75025);
    expect(g.cost.paidOutCents).toBe(1150000 + 75025);
    expect(g.cost.owedToSubsCents).toBe(250000);

    // Receivable: draft + void out; overdue derived from dueDate < today.
    expect(g.receivable.billedCents).toBe(2000000);
    expect(g.receivable.collectedCents).toBe(500000);
    expect(g.receivable.outstandingCents).toBe(1500000);
    expect(g.receivable.overdueCents).toBe(1500000);
    expect(g.clientInvoices.draftCents).toBe(300000);
    expect(g.clientInvoices.voidCount).toBe(1);

    expect(g.cashNetCents).toBe(500000 - (1150000 + 75025));
    expect(g.openNetCents).toBe(1500000 - 250000);
  });

  test('unmatched jobName lands in unassigned; totals include it', () => {
    const ledger = buildCostLedger(baseInput());
    expect(ledger.unassigned.ap.billedCents).toBe(70000);
    expect(ledger.unassigned.ap.balanceCents).toBe(70000);
    // Watkins a7 paid-in-full with no paidAmount.
    const w = ledger.projects.find((p) => p.projectId === 'p2')!;
    expect(w.ap.billedCents).toBe(200050);
    expect(w.ap.paidCents).toBe(200050);
    expect(w.ap.balanceCents).toBe(0);
    expect(ledger.totals.ap.billedCents).toBe(1400000 + 200050 + 70000);
    expect(ledger.totals.cost.owedToSubsCents).toBe(250000 + 70000);
  });

  test('ambiguous project name is unassigned, never a coin flip', () => {
    const input = baseInput();
    input.projects.push({ id: 'p3', name: 'Gardanier' });
    const ledger = buildCostLedger(input);
    // a2/a3/a4/a5 jobName now matches two projects → unassigned. a1 is
    // the exception: its paid expense lives under p1, which is
    // authoritative over the ambiguous name.
    expect(ledger.unassigned.ap.billedCents).toBe(70000 + 400000);
    const g = ledger.projects.find((p) => p.projectId === 'p1')!;
    expect(g.ap.billedCents).toBe(1000000);
    // Expenses/client invoices join by path id, unaffected; ap-a1 is
    // still a duplicate of the (unassigned but counted) a1.
    expect(g.expenses.totalCents).toBe(75025);
    expect(g.expenses.duplicateExcludedCents).toBe(1000000);
  });

  test('partial with unknown paidAmount: balance unknown, not invented', () => {
    const input = baseInput();
    input.apInvoices = [
      { id: 'x1', data: { vendor: 'V', amount: 1000, jobName: 'Gardanier', status: 'approved', paymentStatus: 'partial', paidAmount: null } },
    ];
    input.expenses = [];
    input.clientInvoices = [];
    const g = buildCostLedger(input).projects.find((p) => p.projectId === 'p1')!;
    expect(g.ap.billedCents).toBe(100000);
    expect(g.ap.paidCents).toBe(0);
    expect(g.ap.balanceCents).toBe(0); // excluded, not billed-as-balance
    expect(g.ap.unknownPaidCount).toBe(1);
    expect(g.hasUnknownAmounts).toBe(true);
  });

  test('entries are unified, newest first, with exclusion reasons', () => {
    const ledger = buildCostLedger(baseInput());
    expect(ledger.entries).toHaveLength(7 + 4 + 3);
    const dup = ledger.entries.find((e) => e.id === 'ap-a1')!;
    expect(dup.countedInTotals).toBe(false);
    expect(dup.exclusionReason).toBe('duplicate_of_ap_invoice');
    expect(dup.linkedId).toBe('a1');
    const unknown = ledger.entries.find((e) => e.id === 'a4')!;
    expect(unknown.billedCents).toBeNull();
    expect(unknown.exclusionReason).toBe('unknown_amount');
    const inv = ledger.entries.find((e) => e.id === 'inv-d1')!;
    expect(inv.status).toBe('overdue');
    const dates = ledger.entries.map((e) => e.date).filter(Boolean) as string[];
    expect(dates).toEqual([...dates].sort().reverse());
  });

  test('renamed job: linked expense project wins over stale jobName', () => {
    const input = baseInput();
    // Job was "Gardanier Old" when the AP invoice was scanned/paid; the
    // project has since been renamed, so the name join fails — but the
    // paid expense lives under p1 and its draw billed it there.
    input.apInvoices = [
      { id: 'r1', data: { vendor: 'Truss Co', amount: 3000, jobName: 'Gardanier Old', status: 'approved', paymentStatus: 'paid', paidAmount: 3000 } },
    ];
    input.expenses = [
      { id: 'ap-r1', projectId: 'p1', data: { vendor: 'Truss Co', amount: 3000, status: 'reconciled', apInvoiceId: 'r1' } },
    ];
    input.clientInvoices = [];
    const ledger = buildCostLedger(input);
    const g = ledger.projects.find((p) => p.projectId === 'p1')!;
    expect(g.ap.billedCents).toBe(300000);
    expect(g.expenses.duplicateExcludedCents).toBe(300000);
    expect(ledger.unassigned.ap.billedCents).toBe(0);
    expect(ledger.entries.find((e) => e.id === 'r1')!.projectId).toBe('p1');
  });

  test('stamped projectId wins over stale/ambiguous jobName; dangling stamp unassigned', () => {
    const input = baseInput();
    input.projects.push({ id: 'p3', name: 'Gardanier' }); // duplicate name
    input.apInvoices = [
      // Stamp resolves the duplicate-name ambiguity onto p3.
      { id: 's1', data: { vendor: 'V', amount: 1000, jobName: 'Gardanier', projectId: 'p3', status: 'approved', paymentStatus: 'unpaid' } },
      // Renamed job: stale name, stamp still lands on p1.
      { id: 's2', data: { vendor: 'V', amount: 2000, jobName: 'Gardanier Old', projectId: 'p1', status: 'approved', paymentStatus: 'unpaid' } },
      // Dangling stamp: unassigned, never the (matching) name fallback.
      { id: 's3', data: { vendor: 'V', amount: 4000, jobName: 'Watkins', projectId: 'deleted', status: 'approved', paymentStatus: 'unpaid' } },
    ];
    input.expenses = [];
    input.clientInvoices = [];
    const ledger = buildCostLedger(input);
    expect(ledger.projects.find((x) => x.projectId === 'p3')!.ap.billedCents).toBe(100000);
    expect(ledger.projects.find((x) => x.projectId === 'p1')!.ap.billedCents).toBe(200000);
    expect(ledger.projects.find((x) => x.projectId === 'p2')!.ap.billedCents).toBe(0);
    expect(ledger.unassigned.ap.billedCents).toBe(400000);
    expect(ledger.entries.find((e) => e.id === 's1')!.projectId).toBe('p3');
    expect(ledger.entries.find((e) => e.id === 's3')!.projectId).toBeNull();
  });

  test('overpaid AP never offsets what other subs are owed', () => {
    const input = baseInput();
    input.apInvoices = [
      { id: 'o1', data: { vendor: 'Overpaid', amount: 1000, jobName: 'Gardanier', status: 'approved', paymentStatus: 'paid', paidAmount: 1400 } },
      { id: 'o2', data: { vendor: 'Still Owed', amount: 500, jobName: 'Gardanier', status: 'approved', paymentStatus: 'unpaid' } },
    ];
    input.expenses = [];
    input.clientInvoices = [];
    const g = buildCostLedger(input).projects.find((p) => p.projectId === 'p1')!;
    expect(g.ap.balanceCents).toBe(50000);
    expect(g.ap.overpaidCents).toBe(40000);
    expect(g.cost.owedToSubsCents).toBe(50000);
  });

  test('client invoice with missing amount is unknown, not $0 billed', () => {
    const input = baseInput();
    input.apInvoices = [];
    input.expenses = [];
    input.clientInvoices = [
      { id: 'inv-x', projectId: 'p1', data: { status: 'sent', dueDate: '2026-12-01' } },
    ];
    const ledger = buildCostLedger(input);
    const g = ledger.projects.find((p) => p.projectId === 'p1')!;
    expect(g.clientInvoices.billedCents).toBe(0);
    expect(g.clientInvoices.unknownAmountCount).toBe(1);
    expect(g.hasUnknownAmounts).toBe(true);
    const entry = ledger.entries.find((e) => e.id === 'inv-x')!;
    expect(entry.billedCents).toBeNull();
    expect(entry.exclusionReason).toBe('unknown_amount');
  });

  test('grand totals roll up every field incl. overpaid/unknown', () => {
    const input = baseInput();
    input.apInvoices.push(
      { id: 'o1', data: { vendor: 'Overpaid', amount: 100, jobName: 'Watkins', status: 'approved', paymentStatus: 'paid', paidAmount: 130 } },
    );
    input.clientInvoices.push(
      { id: 'inv-x', projectId: 'p2', data: { status: 'sent', dueDate: '2026-12-01' } },
      { id: 'inv-y', projectId: 'p2', data: { status: 'paid', amountDueCents: 10000, amountPaidCents: 12500, balanceCents: -2500, dueDate: null } },
    );
    const ledger = buildCostLedger(input);
    const { totals } = ledger;
    // cost/receivable are derived by finalize() after the rollup —
    // assert they equal the per-project + unassigned sums, not $0.
    const buckets = [...ledger.projects, ledger.unassigned];
    for (const k of ['incurredCents', 'paidOutCents', 'owedToSubsCents'] as const) {
      expect(totals.cost[k]).toBe(buckets.reduce((n, b) => n + b.cost[k], 0));
    }
    for (const k of ['billedCents', 'collectedCents', 'outstandingCents', 'overdueCents'] as const) {
      expect(totals.receivable[k]).toBe(buckets.reduce((n, b) => n + b.receivable[k], 0));
    }
    expect(totals.cost.incurredCents).toBeGreaterThan(0);
    expect(totals.ap.overpaidCents).toBe(3000);
    expect(totals.ap.unknownAmountCount).toBe(1);
    expect(totals.clientInvoices.unknownAmountCount).toBe(1);
    expect(totals.clientInvoices.overpaidCents).toBe(2500);
    expect(totals.hasUnknownAmounts).toBe(true);
    for (const v of [
      ...Object.values(totals.ap),
      ...Object.values(totals.expenses),
      ...Object.values(totals.clientInvoices),
    ]) {
      expect(Number.isFinite(v)).toBe(true);
    }
  });

  test('empty input is an honest empty register', () => {
    const ledger = buildCostLedger({
      today: TODAY, projects: [], apInvoices: [], expenses: [], clientInvoices: [],
    });
    expect(ledger.projects).toEqual([]);
    expect(ledger.totals.cost.incurredCents).toBe(0);
    expect(ledger.entries).toEqual([]);
  });
});

// ── Route gate ─────────────────────────────────────────────────────────────

function fakeDb() {
  const docs = (rows: Array<[string, any]>) => ({
    docs: rows.map(([path, data]) => ({
      id: path.split('/').pop(), data: () => data, ref: { path },
    })),
  });
  return {
    collection: (name: string) => ({
      where: () => ({ get: async () => docs([]) }),
      select: () => ({ get: async () => docs([]) }),
      get: async () =>
        name === 'projects'
          ? docs([['projects/p1', { name: 'Gardanier' }]])
          : docs([['ap_invoices/a1', { vendor: 'V', amount: 100, jobName: 'Gardanier', status: 'approved', paymentStatus: 'unpaid' }]]),
    }),
    collectionGroup: (name: string) => ({
      get: async () =>
        name === 'expenses'
          ? docs([
              ['projects/p1/expenses/e1', { vendor: 'HD', amount: 10, status: 'pending' }],
              // Same-named subcollection elsewhere must not leak in.
              ['users/u1/expenses/e9', { vendor: 'Leak', amount: 99999, status: 'pending' }],
            ])
          : docs([]),
    }),
  } as any;
}

function captureRoutes() {
  const routes: Record<string, any[]> = {};
  const app: any = {
    get: (path: string, ...handlers: any[]) => { routes[path] = handlers; },
  };
  registerCostLedgerRoutes(app, fakeDb());
  return routes;
}

async function runChain(handlers: any[], req: any) {
  const res: any = {
    statusCode: 200, body: null,
    status(c: number) { this.statusCode = c; return this; },
    json(b: any) { this.body = b; return this; },
  };
  for (const h of handlers) {
    let nexted = false;
    await h(req, res, () => { nexted = true; });
    if (!nexted) break;
  }
  return res;
}

describe('cost ledger routes', () => {
  test('finance gate: PM and client get 403, gc gets the register', async () => {
    const routes = captureRoutes();
    const handlers = routes['/api/financial/cost-ledger'];
    for (const role of ['projectManager', 'client', 'sub', 'designer']) {
      const res = await runChain(handlers, {
        user: { uid: 'u1' }, userProfile: { role }, query: {}, params: {},
      });
      expect(res.statusCode).toBe(403);
    }
    const ok = await runChain(handlers, {
      user: { uid: 'u1' }, userProfile: { role: 'gc' },
      query: { includeEntries: '0' }, params: {},
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.totals.ap.billedCents).toBe(10000);
    expect(ok.body.totals.expenses.totalCents).toBe(1000); // leak excluded
    expect(ok.body.entries).toEqual([]);
    expect(ok.body.entryTotal).toBe(2);
  });

  test('projectId filter narrows; unknown project 404s', async () => {
    const routes = captureRoutes();
    const handlers = routes['/api/financial/cost-ledger'];
    const one = await runChain(handlers, {
      user: { uid: 'u1' }, userProfile: { role: 'admin' },
      query: { projectId: 'p1' }, params: {},
    });
    expect(one.statusCode).toBe(200);
    expect(one.body.project.projectId).toBe('p1');
    expect(one.body.entries).toHaveLength(2);
    const missing = await runChain(handlers, {
      user: { uid: 'u1' }, userProfile: { role: 'admin' },
      query: { projectId: 'nope' }, params: {},
    });
    expect(missing.statusCode).toBe(404);
  });
});
