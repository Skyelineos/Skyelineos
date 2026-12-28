import { describe, expect, it } from '@jest/globals';
import {
  buildActionItems,
  fmtMoney,
  parseDateLike,
  rankActionItems,
  type ActionItem,
} from '../actionCenter';

// Fixed "today": Dec 17, 2026, local noon.
const NOW = new Date(2026, 11, 17, 12, 0, 0);
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000);
const ymd = (offsetDays: number) => {
  const d = new Date(2026, 11, 17 + offsetDays, 12);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate(),
  ).padStart(2, '0')}`;
};

describe('parseDateLike', () => {
  it('parses YYYY-MM-DD, ISO, epoch, and Firestore shapes', () => {
    expect(parseDateLike('2026-12-20')?.getDate()).toBe(20);
    expect(parseDateLike(daysAgo(1).toISOString())?.getTime()).toBe(daysAgo(1).getTime());
    expect(parseDateLike({ seconds: 1_700_000_000 })?.getTime()).toBe(1_700_000_000_000);
    expect(parseDateLike({ toDate: () => daysAgo(2) })?.getTime()).toBe(daysAgo(2).getTime());
    expect(parseDateLike(null)).toBeNull();
    expect(parseDateLike('not a date')).toBeNull();
  });
});

describe('fmtMoney', () => {
  it('keeps exact cents, never abbreviates', () => {
    expect(fmtMoney(12345.67)).toBe('$12,345.67');
    expect(fmtMoney(100000)).toBe('$100,000.00');
  });
});

describe('AP exceptions', () => {
  it('overdue unpaid invoice without waiver ranks critical and names the block', () => {
    const { items } = buildActionItems(
      {
        apInvoices: [
          {
            id: 'inv1',
            vendor: 'Premier Truss',
            amount: 24145.95,
            dueDate: ymd(-10),
            paymentStatus: 'unpaid',
            lienWaiverReceived: false,
            jobName: 'Gardanier',
          },
        ],
      },
      NOW,
    );
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('ap_due');
    expect(items[0].severity).toBe('critical');
    expect(items[0].daysOverdue).toBe(10);
    expect(items[0].amount).toBe(24145.95);
    expect(items[0].consequence).toContain('No lien waiver');
    expect(items[0].href).toBe('/ap');
  });

  it('auto-dismisses when paid, and when the waiver lands before due week', () => {
    const base = {
      id: 'inv1',
      vendor: 'V',
      amount: 5000,
      dueDate: ymd(10),
      paymentStatus: 'unpaid',
      lienWaiverReceived: false,
    };
    // Waiver chase window (due in 10d, no waiver).
    expect(buildActionItems({ apInvoices: [base] }, NOW).items[0].kind).toBe('ap_waiver');
    // Waiver received → gone.
    expect(
      buildActionItems({ apInvoices: [{ ...base, lienWaiverReceived: true }] }, NOW).items,
    ).toHaveLength(0);
    // Paid but waiver missing → waiver chase stays (logging payment
    // never fakes a waiver); paid + waiver → gone.
    expect(
      buildActionItems(
        { apInvoices: [{ ...base, dueDate: ymd(-3), paymentStatus: 'paid' }] },
        NOW,
      ).items[0].kind,
    ).toBe('ap_waiver');
    expect(
      buildActionItems(
        { apInvoices: [{ ...base, dueDate: ymd(-3), paymentStatus: 'paid', lienWaiverReceived: true }] },
        NOW,
      ).items,
    ).toHaveLength(0);
    // Rejected / zero outstanding → gone.
    expect(
      buildActionItems({ apInvoices: [{ ...base, status: 'rejected' }] }, NOW).items,
    ).toHaveLength(0);
    expect(
      buildActionItems(
        { apInvoices: [{ ...base, paidAmount: 5000, paymentStatus: 'partial' }] },
        NOW,
      ).items,
    ).toHaveLength(0);
  });

  it('does not surface invoices that are not due soon and have a waiver', () => {
    const { items } = buildActionItems(
      {
        apInvoices: [
          {
            id: 'i',
            vendor: 'V',
            amount: 900,
            dueDate: ymd(30),
            paymentStatus: 'unpaid',
            lienWaiverReceived: true,
          },
        ],
      },
      NOW,
    );
    expect(items).toHaveLength(0);
  });
});

describe('bid exceptions', () => {
  const request = {
    id: 'req1',
    projectId: 'p1',
    projectName: 'Provo Spec',
    trade: 'Framing',
    status: 'open',
    dueDate: ymd(2),
    createdAt: daysAgo(6),
    vendors: [
      { vendorName: 'A', bidStatus: 'pending' },
      { vendorName: 'B', bidStatus: 'viewed' },
      { vendorName: 'C', bidStatus: 'submitted' },
      { vendorName: 'D', bidStatus: 'declined' },
    ],
  };

  it('counts only unanswered vendors, one row per request', () => {
    const { items } = buildActionItems({ bidRequests: [request] }, NOW);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('bid_unanswered');
    expect(items[0].title).toContain("2 subs haven't answered");
    expect(items[0].href).toBe('/projects/p1/bids');
  });

  it('auto-dismisses when everyone answered or the request is awarded', () => {
    const answered = {
      ...request,
      vendors: request.vendors.map((v) => ({ ...v, bidStatus: 'submitted' })),
    };
    expect(buildActionItems({ bidRequests: [answered] }, NOW).items).toHaveLength(0);
    expect(
      buildActionItems({ bidRequests: [{ ...request, status: 'awarded' }] }, NOW).items,
    ).toHaveLength(0);
  });

  it('fresh invites with distant due dates stay off the list', () => {
    const fresh = { ...request, dueDate: ymd(10), createdAt: daysAgo(1) };
    expect(buildActionItems({ bidRequests: [fresh] }, NOW).items).toHaveLength(0);
  });

  it('received bids group into one leveling item with the spread', () => {
    const { items } = buildActionItems(
      {
        bidRequests: [{ ...request, dueDate: ymd(10), createdAt: daysAgo(1) }],
        bids: [
          {
            id: 'b1',
            bidRequestId: 'req1',
            projectId: 'p1',
            projectName: 'Provo Spec',
            trade: 'Framing',
            status: 'received',
            totalAmount: 42000,
            submittedAt: daysAgo(4),
          },
          {
            id: 'b2',
            bidRequestId: 'req1',
            projectId: 'p1',
            trade: 'Framing',
            status: 'received',
            totalAmount: 47500.5,
            submittedAt: daysAgo(3),
          },
        ],
      },
      NOW,
    );
    const leveling = items.filter((i) => i.kind === 'bid_unleveled');
    expect(leveling).toHaveLength(1);
    expect(leveling[0].consequence).toContain('$42,000.00–$47,500.50');
    expect(leveling[0].amount).toBe(42000);
  });

  it('leveling item auto-dismisses on award; fresh bids wait two days', () => {
    const bid = {
      id: 'b1',
      bidRequestId: 'req1',
      projectId: 'p1',
      trade: 'Framing',
      status: 'received',
      totalAmount: 42000,
      submittedAt: daysAgo(4),
    };
    expect(
      buildActionItems({ bids: [{ ...bid, status: 'awarded' }] }, NOW).items,
    ).toHaveLength(0);
    expect(
      buildActionItems({ bids: [{ ...bid, submittedAt: daysAgo(1) }] }, NOW).items,
    ).toHaveLength(0);
    // Request decided → stray received bid is not an open decision.
    expect(
      buildActionItems(
        { bids: [bid], bidRequests: [{ ...request, status: 'awarded' }] },
        NOW,
      ).items.filter((i) => i.kind === 'bid_unleveled'),
    ).toHaveLength(0);
  });
});

describe('selection, CO, and estimate exceptions', () => {
  it('groups waiting selections per project and dismisses decided ones', () => {
    const waiting = {
      id: 's1',
      projectId: 'p1',
      projectName: 'Gardanier',
      category: 'Tile',
      area: 'Kitchen',
      lifecycle: 'Client-Reviewing',
      updatedAt: daysAgo(12),
    };
    const { items } = buildActionItems(
      {
        selections: [
          waiting,
          { ...waiting, id: 's2', category: 'Lighting' },
          { ...waiting, id: 's3', lifecycle: 'GC-Approved' },
          { ...waiting, id: 's4', clientPreference: { optionId: 'o1' } },
          // Different project, decided by lock.
          { ...waiting, id: 's5', projectId: 'p2', locked: true },
        ],
      },
      NOW,
    );
    expect(items).toHaveLength(1);
    expect(items[0].title).toContain('2 selections waiting');
    expect(items[0].href).toBe('/projects/p1/design');
  });

  it('overdue selection due date surfaces even outside Client-Reviewing', () => {
    const { items } = buildActionItems(
      {
        selections: [
          {
            id: 's1',
            projectId: 'p1',
            category: 'Cabinets',
            lifecycle: 'Designer-Curating',
            dueDate: ymd(-4),
            updatedAt: daysAgo(1),
          },
        ],
      },
      NOW,
    );
    expect(items).toHaveLength(1);
    expect(items[0].daysOverdue).toBe(4);
  });

  it('pending CO surfaces after two days and dismisses on approval', () => {
    const co = {
      id: 'co1',
      title: 'Add basement bath',
      projectId: 'p1',
      projectName: 'Watkins',
      amount: 18500,
      status: 'pending',
      createdAt: daysAgo(6),
    };
    const { items } = buildActionItems({ changeOrders: [co] }, NOW);
    expect(items).toHaveLength(1);
    expect(items[0].href).toBe('/projects/p1/change-orders');
    expect(
      buildActionItems({ changeOrders: [{ ...co, status: 'approved' }] }, NOW).items,
    ).toHaveLength(0);
    expect(
      buildActionItems({ changeOrders: [{ ...co, createdAt: daysAgo(1) }] }, NOW).items,
    ).toHaveLength(0);
  });

  it('sent estimate surfaces when stale or expiring, dismisses on accept', () => {
    const est = {
      id: 'e1',
      clientName: 'Marsden',
      status: 'sent',
      totalAmount: 2515570.21,
      sentAt: daysAgo(9),
      validUntil: ymd(3),
    };
    const { items } = buildActionItems({ estimates: [est] }, NOW);
    expect(items).toHaveLength(1);
    expect(items[0].consequence).toContain('$2,515,570.21');
    expect(
      buildActionItems({ estimates: [{ ...est, status: 'accepted' }] }, NOW).items,
    ).toHaveLength(0);
    expect(
      buildActionItems(
        { estimates: [{ ...est, sentAt: daysAgo(2), validUntil: ymd(30) }] },
        NOW,
      ).items,
    ).toHaveLength(0);
  });
});

describe('ranking', () => {
  it('orders worst-first across kinds and caps with an honest total', () => {
    const apInvoices = Array.from({ length: 10 }, (_, i) => ({
      id: `inv${i}`,
      vendor: `Vendor ${i}`,
      amount: 1000 + i,
      dueDate: ymd(-(i + 1)),
      paymentStatus: 'unpaid',
      lienWaiverReceived: true,
    }));
    const { items, total } = buildActionItems(
      {
        apInvoices,
        estimates: [
          {
            id: 'e1',
            clientName: 'Marsden',
            status: 'sent',
            totalAmount: 5000,
            sentAt: daysAgo(6),
          },
        ],
      },
      NOW,
    );
    expect(total).toBe(11);
    expect(items).toHaveLength(8);
    // Most overdue invoice first; estimate (lowest base) is cut by the cap.
    expect(items[0].id).toBe('ap_due:inv9');
    expect(items.every((i) => i.kind === 'ap_due')).toBe(true);
    const scores = items.map((i) => i.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  it('is deterministic for equal scores (due date, then id)', () => {
    const mk = (id: string, dueDate?: string): ActionItem => ({
      id,
      kind: 'co_pending',
      title: id,
      consequence: '',
      href: '/',
      dueDate,
      daysOverdue: 0,
      ageDays: 0,
      score: 50,
      severity: 'medium',
    });
    const ranked = rankActionItems(
      [mk('b', '2026-12-20'), mk('a', '2026-12-20'), mk('c', '2026-12-18'), mk('d')],
      10,
    );
    expect(ranked.map((i) => i.id)).toEqual(['c', 'a', 'b', 'd']);
  });

  it('empty input is an empty, honest list', () => {
    expect(buildActionItems({}, NOW)).toEqual({ items: [], total: 0 });
  });
});

describe('paid but waiver missing stays flagged', () => {
  it('paid homeowner invoice without waiver becomes waiver chase, not gone', () => {
    const { items } = buildActionItems({ apInvoices: [{
      id: 'inv9', vendor: 'Beckstead Metals', amount: 10918, paidAmount: 10918,
      paymentStatus: 'paid', paidDate: ymd(-2), paymentPayer: 'homeowner',
      lienWaiverReceived: false, jobName: 'Joseph Remodel',
    }] }, NOW);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe('ap_waiver');
    expect(items[0].apPaymentStatus).toBe('paid');
    expect(items[0].consequence).toContain('by the homeowner');
    expect(items[0].consequence).toContain('did not record a waiver');
  });
  it('unpaid due row carries invoice id for inline log', () => {
    const { items } = buildActionItems({ apInvoices: [{
      id: 'inv10', vendor: 'V', amount: 500, dueDate: ymd(-1),
      paymentStatus: 'unpaid', lienWaiverReceived: false,
    }] }, NOW);
    expect(items[0].apInvoiceId).toBe('inv10');
    expect(items[0].lienWaiverReceived).toBe(false);
  });
});
