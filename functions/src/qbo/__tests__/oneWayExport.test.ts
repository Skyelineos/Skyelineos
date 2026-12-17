import { describe, test, expect } from '@jest/globals';
import {
  buildQbExport,
  renderQbCsv,
  renderQbIif,
  type QbExportInput,
} from '../oneWayExport';

const base = (): QbExportInput => ({
  projects: [{ id: 'p1', name: 'Gardanier' }],
  apInvoices: [],
  expenses: [],
  clientInvoices: [],
  clientPayments: [],
});

const ap = (id: string, data: any) => ({ id, data: {
  status: 'approved', paymentStatus: 'unpaid', vendor: 'Acme Framing',
  amount: 1000, invoiceDate: '2026-12-01', dueDate: '2026-12-31',
  jobName: 'Gardanier', trade: 'Framing', ...data,
} });

describe('buildQbExport', () => {
  test('exports bill, expense, invoice, and both payment kinds once', () => {
    const input = base();
    input.apInvoices = [ap('a1', { paymentStatus: 'partial', paidAmount: 400, paidDate: '2026-12-10' })];
    input.expenses = [{ id: 'e1', projectId: 'p1', data: {
      vendor: 'Home Depot', amount: 250.5, date: '2026-12-02',
      description: 'Lumber', tradeCategory: 'Materials', status: 'reconciled',
    } }];
    input.clientInvoices = [{ id: 'inv-d1', projectId: 'p1', data: {
      status: 'partially_paid', amountDueCents: 500000, amountPaidCents: 200000,
      projectName: 'Gardanier', drawNumber: 3, periodLabel: 'Dec',
      dueDate: '2027-01-15', createdAt: '2026-12-05T00:00:00Z',
    } }];
    input.clientPayments = [{ id: 'pay1', projectId: 'p1', invoiceId: 'inv-d1', data: {
      amountCents: 200000, source: 'manual', reference: 'check 101',
      createdAt: '2026-12-06T00:00:00Z',
    } }];
    const r = buildQbExport(input);
    expect(r.excluded).toEqual([]);
    expect(r.rows.map((x) => x.type).sort()).toEqual([
      'bill', 'bill_payment', 'expense', 'invoice', 'receive_payment',
    ]);
    expect(r.totalsByType.bill).toEqual({ count: 1, amountCents: 100000 });
    expect(r.totalsByType.bill_payment.amountCents).toBe(40000);
    expect(r.totalsByType.expense.amountCents).toBe(25050);
    expect(r.totalsByType.invoice.amountCents).toBe(500000);
    expect(r.rows.find((x) => x.type === 'bill')?.refNumber).toBe('SKY-BILL-a1');
    expect(r.rows.find((x) => x.type === 'bill_payment')?.stampField)
      .toBe('qbPaymentExportedAt');
  });

  test('AP-auto expense is a duplicate of the bill, even if bill already exported', () => {
    const input = base();
    input.apInvoices = [ap('a1', { qbExportedAt: '2026-12-01T00:00:00Z' })];
    input.expenses = [{ id: 'ap-a1', projectId: 'p1', data: {
      vendor: 'Acme Framing', amount: 1000, date: '2026-12-03', status: 'reconciled',
    } }];
    const r = buildQbExport(input);
    expect(r.rows).toEqual([]);
    expect(r.excluded).toContainEqual(
      { source: 'ap_invoice', id: 'a1', reason: 'already_exported' });
    expect(r.excluded).toContainEqual(
      { source: 'expense', id: 'ap-a1', reason: 'duplicate_of_ap_invoice' });
  });

  test('bill payment still exports after the bill was exported earlier', () => {
    const input = base();
    input.apInvoices = [ap('a1', {
      qbExportedAt: '2026-12-01T00:00:00Z',
      paymentStatus: 'paid', paidAmount: 1000, paidDate: '2026-12-20',
    })];
    const r = buildQbExport(input);
    expect(r.rows.map((x) => x.type)).toEqual(['bill_payment']);
  });

  test('pending_review, terminal, draft/void, and unknown amounts never export as $0', () => {
    const input = base();
    input.apInvoices = [
      ap('a1', { status: 'pending_review' }),
      ap('a2', { status: 'rejected' }),
      ap('a3', { amount: 0 }), // OCR placeholder
      ap('a4', { amount: null }),
      ap('a5', { paymentStatus: 'partial', paidAmount: null }),
    ];
    input.clientInvoices = [
      { id: 'i1', projectId: 'p1', data: { status: 'draft', amountDueCents: 100 } },
      { id: 'i2', projectId: 'p1', data: { status: 'sent', amountDueCents: null } },
    ];
    const r = buildQbExport(input);
    // Only a5's bill exports; its unknown partial payment does not.
    expect(r.rows.map((x) => x.refNumber)).toEqual(['SKY-BILL-a5']);
    const reasons = r.excluded.map((e) => `${e.id}:${e.reason}`).sort();
    expect(reasons).toEqual([
      'a1:pending_review', 'a2:not_billable_status', 'a3:unknown_amount',
      'a4:unknown_amount', 'a5:unknown_amount', 'i1:not_billable_status',
      'i2:unknown_amount',
    ]);
  });

  test('already in QuickBooks via live sync is skipped; include flag re-exports', () => {
    const input = base();
    input.expenses = [{ id: 'e1', projectId: 'p1', data: {
      vendor: 'V', amount: 10, date: '2026-12-01', qboSynced: true,
      qboTransactionId: '123',
    } }];
    expect(buildQbExport(input).excluded).toEqual([
      { source: 'expense', id: 'e1', reason: 'already_in_quickbooks' },
    ]);
    expect(buildQbExport({ ...input, includeAlreadyExported: true }).rows)
      .toHaveLength(1);
  });

  test('missing date/name excluded, duplicate source ids exported once', () => {
    const input = base();
    input.apInvoices = [
      ap('a1', { invoiceDate: null }),
      ap('a2', { vendor: null, fromName: null }),
      ap('a3', {}),
      ap('a3', {}),
    ];
    const r = buildQbExport(input);
    expect(r.rows.map((x) => x.refNumber)).toEqual(['SKY-BILL-a3']);
    expect(r.excluded.map((e) => e.reason).sort()).toEqual([
      'duplicate_source_id', 'missing_date', 'missing_name',
    ]);
  });
});

describe('rendering', () => {
  const rows = buildQbExport({
    ...base(),
    apInvoices: [ap('a1', { vendor: '=Evil, "Inc"', subject: 'line1\nline2' })],
  }).rows;

  test('CSV quotes, escapes formula injection, and carries the ref', () => {
    const csv = renderQbCsv(rows);
    expect(csv).toContain('TransactionType,Date,DueDate,Name');
    expect(csv).toContain(`"'=Evil, ""Inc"""`);
    expect(csv).toContain('SKY-BILL-a1');
    expect(csv).toContain('1000.00');
  });

  test('IIF pairs net to zero, sanitizes tabs/newlines, uses MM/DD/YYYY', () => {
    const iif = renderQbIif(rows);
    expect(iif).toContain('!TRNS\tTRNSTYPE');
    expect(iif).toContain('TRNS\tBILL\t12/01/2026\tAccounts Payable');
    expect(iif).toContain('\t-1000.00\tSKY-BILL-a1\tline1 line2');
    expect(iif).toContain('SPL\tBILL\t12/01/2026\tFraming');
    expect(iif).toContain('\t1000.00\t');
    expect(iif.trimEnd().endsWith('ENDTRNS')).toBe(true);
  });
});

describe('Claude-check fixes', () => {
  test('expense linked to pending_review bill does not beat it into the books', () => {
    const input = base();
    input.apInvoices = [ap('a1', { status: 'pending_review' })];
    input.expenses = [{ id: 'ap-a1', projectId: 'p1', data: {
      vendor: 'Acme Framing', amount: 1000, date: '2026-12-03', status: 'reconciled',
    } }];
    const r = buildQbExport(input);
    expect(r.rows).toEqual([]);
    expect(r.excluded).toContainEqual(
      { source: 'expense', id: 'ap-a1', reason: 'duplicate_of_ap_invoice' });
  });

  test('bill excluded when its linked expense already exported', () => {
    const input = base();
    input.apInvoices = [ap('a1', {})];
    input.expenses = [{ id: 'ap-a1', projectId: 'p1', data: {
      vendor: 'Acme Framing', amount: 1000, date: '2026-12-03',
      status: 'reconciled', qbExportedAt: '2026-12-04T00:00:00Z',
    } }];
    const r = buildQbExport(input);
    expect(r.rows).toEqual([]);
    expect(r.excluded).toContainEqual(
      { source: 'ap_invoice', id: 'a1', reason: 'duplicate_of_expense' });
  });

  test('second partial payment exports only the delta', () => {
    const input = base();
    input.apInvoices = [ap('a1', {
      qbExportedAt: '2026-12-01T00:00:00Z',
      qbPaymentExportedAt: '2026-12-01T00:00:00Z',
      qbPaymentExportedCents: 40000,
      paymentStatus: 'partial', paidAmount: 650, paidDate: '2026-12-20',
    })];
    const r = buildQbExport(input);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].amountCents).toBe(25000);
    expect(r.rows[0].stampPatch).toEqual({ qbPaymentExportedCents: 65000 });
  });

  test('IIF payment signs: BILLPMT Checking negative, PAYMENT Checking positive vs AR', () => {
    const input = base();
    input.apInvoices = [ap('a1', { paymentStatus: 'paid', paidAmount: 1000, paidDate: '2026-12-10' })];
    input.clientPayments = [{ id: 'pay1', projectId: 'p1', invoiceId: 'inv-d1', data: {
      amountCents: 50000, createdAt: '2026-12-06T00:00:00Z',
    } }];
    input.clientInvoices = [{ id: 'inv-d1', projectId: 'p1', data: {
      status: 'paid', amountDueCents: 50000, amountPaidCents: 50000,
      projectName: 'Gardanier', createdAt: '2026-12-05T00:00:00Z',
    } }];
    const iif = renderQbIif(buildQbExport(input).rows);
    expect(iif).toContain('TRNS\tBILLPMT\t12/10/2026\tChecking\tAcme Framing\t-1000.00');
    expect(iif).toContain('SPL\tBILLPMT\t12/10/2026\tAccounts Payable\tAcme Framing\t1000.00');
    expect(iif).toContain('TRNS\tPAYMENT\t12/06/2026\tChecking\tGardanier\t500.00');
    expect(iif).toContain('SPL\tPAYMENT\t12/06/2026\tAccounts Receivable\tGardanier\t-500.00');
    // Paid invoice exports at its TOTAL (amountDueCents), not balance.
    expect(iif).toContain('TRNS\tINVOICE\t12/05/2026\tAccounts Receivable\tGardanier\t500.00');
  });
});
