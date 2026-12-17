// One-way QuickBooks export — file-based, no live QBO credentials.
//
// The live QBO scaffold (oauth.ts / expenseSync.ts / reconcileRoute.ts)
// needs Intuit credentials Tyler may not have connected; this module is
// the credential-free path: it turns records already in SkyelineOS into
// a CSV or IIF file a bookkeeper can import into QuickBooks Desktop /
// review in a spreadsheet. It NEVER writes to QuickBooks and never
// reads back — one way, SkyelineOS → file.
//
// Rows: AP bills (+ their bill payments), direct expenses, client
// invoices, and client payments received. Semantics mirror costLedger:
//   - An expense auto-created from a counted AP invoice (ap-{id} /
//     apInvoiceId) is the SAME money as the bill — excluded as
//     duplicate_of_ap_invoice, never exported twice.
//   - AP pending_review is a candidate, not a confirmed bill: excluded.
//     rejected/void/duplicate/cancelled AP, void expenses, and
//     draft/void client invoices never export.
//   - Unknown amounts are excluded with a reason, never exported as
//     $0. AP/expense amount 0 is the OCR placeholder, not a free bill.
//     Negative amounts are invalid here (credits are not modeled).
//   - Missing date or counterparty name excludes the row — QuickBooks
//     needs both, and inventing "today" / "Unknown vendor" would put
//     fake facts in the books.
//   - Dedupe across exports: a record already stamped qbExportedAt
//     (this export) or already pushed by the live sync (qboSynced /
//     qboTransactionId / qboInvoiceId) is skipped as
//     already_exported / already_in_quickbooks unless the caller
//     explicitly asks to re-export. AP bill payments carry their own
//     stamp (qbPaymentExportedAt) so a payment recorded after the bill
//     was exported still exports on the next run.
//   - Duplicate source ids inside one input are exported once.
//
// Every row carries a deterministic RefNumber (SKY-…) and its source
// path + stamp field, so the route can stamp exactly what was in the
// file and a re-import into QuickBooks is recognizable by ref.

import { dollarsToCents } from '../payments/clientInvoice';

export type QbExportRowType =
  | 'bill'
  | 'bill_payment'
  | 'expense'
  | 'invoice'
  | 'receive_payment';

export interface QbExportRow {
  type: QbExportRowType;
  /** Deterministic dedupe ref, e.g. SKY-BILL-<apId>. */
  refNumber: string;
  date: string; // YYYY-MM-DD
  dueDate: string | null;
  /** Vendor (bill/expense/payment out) or client/job (invoice/payment in). */
  name: string;
  /** Trade/category as recorded, or null — no invented chart of accounts. */
  account: string | null;
  amountCents: number;
  memo: string;
  /** Job name for class/job tracking when known. */
  jobName: string | null;
  /** Firestore doc path segments of the source record. */
  sourcePath: string[];
  /** Field the route stamps with the export time on that doc. */
  stampField: 'qbExportedAt' | 'qbPaymentExportedAt';
}

export type QbExportExclusionReason =
  | 'already_exported'
  | 'already_in_quickbooks'
  | 'duplicate_source_id'
  | 'duplicate_of_ap_invoice'
  | 'pending_review'
  | 'not_billable_status'
  | 'unknown_amount'
  | 'missing_date'
  | 'missing_name';

export interface QbExportExclusion {
  source: 'ap_invoice' | 'expense' | 'client_invoice' | 'client_payment';
  id: string;
  reason: QbExportExclusionReason;
}

export interface QbExportInput {
  projects: Array<{ id: string; name?: string }>;
  apInvoices: Array<{ id: string; data: any }>;
  /** projectId from the doc path (projects/{id}/expenses/{doc}). */
  expenses: Array<{ id: string; projectId: string; data: any }>;
  clientInvoices: Array<{ id: string; projectId: string; data: any }>;
  /** projects/{id}/clientInvoices/{invId}/payments/{payId} */
  clientPayments: Array<{
    id: string; projectId: string; invoiceId: string; data: any;
  }>;
  /** Re-export records already stamped / already in QuickBooks. */
  includeAlreadyExported?: boolean;
}

export interface QbExportResult {
  rows: QbExportRow[];
  excluded: QbExportExclusion[];
  totalsByType: Record<QbExportRowType, { count: number; amountCents: number }>;
}

const finite = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/** Float dollars → cents, or null when unknown (missing / 0 placeholder / negative). */
function knownDollarsToCents(v: unknown): number | null {
  const n = finite(v);
  if (n === null || n <= 0) return null;
  return dollarsToCents(n);
}

function ymd(v: unknown): string | null {
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  const d = (v as any)?.toDate?.();
  if (d instanceof Date && !Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return null;
}

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() ? v.trim() : null;

const AP_TERMINAL = new Set(['rejected', 'void', 'voided', 'duplicate', 'cancelled', 'canceled']);
const AP_BILLABLE = new Set(['auto_approved', 'approved']);
const INVOICE_BILLABLE = new Set(['submitted', 'sent', 'partially_paid', 'paid']);

function alreadyExported(data: any, stampField: string): QbExportExclusionReason | null {
  if (data?.[stampField]) return 'already_exported';
  if (data?.qboSynced === true || str(data?.qboTransactionId) || str(data?.qboInvoiceId)) {
    return 'already_in_quickbooks';
  }
  return null;
}

export function buildQbExport(input: QbExportInput): QbExportResult {
  const rows: QbExportRow[] = [];
  const excluded: QbExportExclusion[] = [];
  const include = input.includeAlreadyExported === true;
  const projectName = new Map(
    (input.projects || []).map((p) => [p.id, str(p.name)]),
  );
  const seen = new Set<string>();
  const claim = (key: string): boolean => {
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };

  // ── AP bills (+ bill payments) ─────────────────────────────────────
  // First pass decides which AP invoices export, so the expense pass
  // can tell a duplicate expense from the only record of a cost.
  // AP ids whose money is in this file OR already in QuickBooks — an
  // expense linked to one of these is a duplicate either way.
  const exportedApIds = new Set<string>();
  for (const { id, data } of input.apInvoices || []) {
    const inv = data || {};
    if (!claim(`ap:${id}`)) {
      excluded.push({ source: 'ap_invoice', id, reason: 'duplicate_source_id' });
      continue;
    }
    const status = String(inv.status || 'pending_review').toLowerCase();
    if (status === 'pending_review') {
      excluded.push({ source: 'ap_invoice', id, reason: 'pending_review' });
      continue;
    }
    if (AP_TERMINAL.has(status) || !AP_BILLABLE.has(status)) {
      excluded.push({ source: 'ap_invoice', id, reason: 'not_billable_status' });
      continue;
    }
    const amountCents = knownDollarsToCents(inv.amount);
    if (amountCents === null) {
      excluded.push({ source: 'ap_invoice', id, reason: 'unknown_amount' });
      continue;
    }
    const name = str(inv.vendor) || str(inv.fromName);
    if (!name) {
      excluded.push({ source: 'ap_invoice', id, reason: 'missing_name' });
      continue;
    }
    const date = ymd(inv.invoiceDate);
    if (!date) {
      excluded.push({ source: 'ap_invoice', id, reason: 'missing_date' });
      continue;
    }
    const jobName = str(inv.jobName)
      || (str(inv.projectId) ? projectName.get(String(inv.projectId).trim()) ?? null : null);
    const prior = alreadyExported(inv, 'qbExportedAt');
    if (prior && !include) {
      exportedApIds.add(id); // already in the books: expense stays a duplicate
      excluded.push({ source: 'ap_invoice', id, reason: prior });
    } else {
      exportedApIds.add(id);
      rows.push({
        type: 'bill',
        refNumber: `SKY-BILL-${id}`,
        date,
        dueDate: ymd(inv.dueDate),
        name,
        account: str(inv.trade),
        amountCents,
        memo: str(inv.subject) || `AP bill ${id}`,
        jobName,
        sourcePath: ['ap_invoices', id],
        stampField: 'qbExportedAt',
      });
    }
    // Bill payment: only a recorded paid/partial amount. A 'paid' flag
    // with no paidAmount is paid-in-full by UI convention (costLedger),
    // so the bill amount is the payment; 'partial' without an amount
    // is unknown and exports nothing rather than a guessed figure.
    const paymentStatus = String(inv.paymentStatus || 'unpaid').toLowerCase();
    if (paymentStatus === 'paid' || paymentStatus === 'partial') {
      const paidCents = knownDollarsToCents(inv.paidAmount)
        ?? (paymentStatus === 'paid' ? amountCents : null);
      const payDate = ymd(inv.paidDate) || date;
      const payPrior = inv.qbPaymentExportedAt ? 'already_exported' as const : null;
      if (paidCents === null) {
        excluded.push({ source: 'ap_invoice', id, reason: 'unknown_amount' });
      } else if (payPrior && !include) {
        excluded.push({ source: 'ap_invoice', id, reason: payPrior });
      } else {
        // The payment exports even when the bill itself was already
        // exported earlier (separate stamp) — that is the point of
        // qbPaymentExportedAt. It also counts the AP id as exported
        // for expense-dedupe: the money is in the file either way.
        exportedApIds.add(id);
        rows.push({
          type: 'bill_payment',
          refNumber: `SKY-BPAY-${id}`,
          date: payDate,
          dueDate: null,
          name,
          account: null,
          amountCents: paidCents,
          memo: `Payment on AP bill ${id}`,
          jobName,
          sourcePath: ['ap_invoices', id],
          stampField: 'qbPaymentExportedAt',
        });
      }
    }
  }

  // ── Direct expenses ────────────────────────────────────────────────
  for (const { id, projectId, data } of input.expenses || []) {
    const exp = data || {};
    if (!claim(`exp:${projectId}:${id}`)) {
      excluded.push({ source: 'expense', id, reason: 'duplicate_source_id' });
      continue;
    }
    if (String(exp.status || 'pending').toLowerCase() === 'void') {
      excluded.push({ source: 'expense', id, reason: 'not_billable_status' });
      continue;
    }
    const apInvoiceId =
      (typeof exp.apInvoiceId === 'string' && exp.apInvoiceId)
      || (id.startsWith('ap-') ? id.slice(3) : null);
    if (apInvoiceId && exportedApIds.has(apInvoiceId)) {
      excluded.push({ source: 'expense', id, reason: 'duplicate_of_ap_invoice' });
      continue;
    }
    const amountCents = knownDollarsToCents(exp.amount);
    if (amountCents === null) {
      excluded.push({ source: 'expense', id, reason: 'unknown_amount' });
      continue;
    }
    const name = str(exp.vendor);
    if (!name) {
      excluded.push({ source: 'expense', id, reason: 'missing_name' });
      continue;
    }
    const date = ymd(exp.date);
    if (!date) {
      excluded.push({ source: 'expense', id, reason: 'missing_date' });
      continue;
    }
    const prior = alreadyExported(exp, 'qbExportedAt');
    if (prior && !include) {
      excluded.push({ source: 'expense', id, reason: prior });
      continue;
    }
    rows.push({
      type: 'expense',
      refNumber: `SKY-EXP-${id}`,
      date,
      dueDate: null,
      name,
      account: str(exp.tradeCategory) || str(exp.category),
      amountCents,
      memo: str(exp.description) || `Expense ${id}`,
      jobName: projectName.get(projectId) ?? str(exp.projectName),
      sourcePath: ['projects', projectId, 'expenses', id],
      stampField: 'qbExportedAt',
    });
  }

  // ── Client invoices ────────────────────────────────────────────────
  const invoiceNameByKey = new Map<string, string | null>();
  for (const { id, projectId, data } of input.clientInvoices || []) {
    const inv = data || {};
    const name = str(inv.projectName) || projectName.get(projectId) || null;
    invoiceNameByKey.set(`${projectId}:${id}`, name);
    if (!claim(`inv:${projectId}:${id}`)) {
      excluded.push({ source: 'client_invoice', id, reason: 'duplicate_source_id' });
      continue;
    }
    const status = String(inv.status || 'draft').toLowerCase();
    if (!INVOICE_BILLABLE.has(status)) {
      excluded.push({ source: 'client_invoice', id, reason: 'not_billable_status' });
      continue;
    }
    const dueRaw = finite(inv.amountDueCents);
    const amountCents = dueRaw === null ? null : Math.round(dueRaw);
    if (amountCents === null || amountCents <= 0) {
      excluded.push({ source: 'client_invoice', id, reason: 'unknown_amount' });
      continue;
    }
    if (!name) {
      excluded.push({ source: 'client_invoice', id, reason: 'missing_name' });
      continue;
    }
    const date = ymd(inv.sentAt) || ymd(inv.createdAt);
    if (!date) {
      excluded.push({ source: 'client_invoice', id, reason: 'missing_date' });
      continue;
    }
    const prior = alreadyExported(inv, 'qbExportedAt');
    if (prior && !include) {
      excluded.push({ source: 'client_invoice', id, reason: prior });
      continue;
    }
    rows.push({
      type: 'invoice',
      refNumber: `SKY-INV-${id}`,
      date,
      dueDate: ymd(inv.dueDate),
      name,
      account: null,
      amountCents,
      memo: inv.periodLabel
        ? `Draw ${inv.drawNumber ?? ''} — ${inv.periodLabel}`.trim()
        : `Client invoice ${id}`,
      jobName: name,
      sourcePath: ['projects', projectId, 'clientInvoices', id],
      stampField: 'qbExportedAt',
    });
  }

  // ── Client payments received ───────────────────────────────────────
  for (const { id, projectId, invoiceId, data } of input.clientPayments || []) {
    const pay = data || {};
    if (!claim(`pay:${projectId}:${invoiceId}:${id}`)) {
      excluded.push({ source: 'client_payment', id, reason: 'duplicate_source_id' });
      continue;
    }
    const raw = finite(pay.amountCents);
    const amountCents = raw === null ? null : Math.round(raw);
    if (amountCents === null || amountCents <= 0) {
      excluded.push({ source: 'client_payment', id, reason: 'unknown_amount' });
      continue;
    }
    const name = invoiceNameByKey.get(`${projectId}:${invoiceId}`)
      ?? projectName.get(projectId) ?? null;
    if (!name) {
      excluded.push({ source: 'client_payment', id, reason: 'missing_name' });
      continue;
    }
    const date = ymd(pay.createdAt);
    if (!date) {
      excluded.push({ source: 'client_payment', id, reason: 'missing_date' });
      continue;
    }
    if (pay.qbExportedAt && !include) {
      excluded.push({ source: 'client_payment', id, reason: 'already_exported' });
      continue;
    }
    rows.push({
      type: 'receive_payment',
      refNumber: `SKY-PAY-${id}`,
      date,
      dueDate: null,
      name,
      account: null,
      amountCents,
      memo: `Payment on invoice ${invoiceId}`
        + (str(pay.reference) ? ` (${str(pay.reference)})` : ''),
      jobName: name,
      sourcePath: ['projects', projectId, 'clientInvoices', invoiceId, 'payments', id],
      stampField: 'qbExportedAt',
    });
  }

  rows.sort((a, b) =>
    a.date === b.date
      ? a.refNumber.localeCompare(b.refNumber)
      : a.date < b.date ? -1 : 1);

  const totalsByType = {
    bill: { count: 0, amountCents: 0 },
    bill_payment: { count: 0, amountCents: 0 },
    expense: { count: 0, amountCents: 0 },
    invoice: { count: 0, amountCents: 0 },
    receive_payment: { count: 0, amountCents: 0 },
  } as QbExportResult['totalsByType'];
  for (const r of rows) {
    totalsByType[r.type].count++;
    totalsByType[r.type].amountCents += r.amountCents;
  }
  return { rows, excluded, totalsByType };
}

// ── Rendering ──────────────────────────────────────────────────────────

const dollars = (cents: number): string => (cents / 100).toFixed(2);

/** CSV cell: quote when needed; neutralize spreadsheet formula injection. */
function csvCell(v: string): string {
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export const QB_CSV_HEADER = [
  'TransactionType', 'Date', 'DueDate', 'Name', 'Account', 'Amount',
  'RefNumber', 'Memo', 'Job', 'SourcePath',
] as const;

const CSV_TYPE: Record<QbExportRowType, string> = {
  bill: 'Bill',
  bill_payment: 'Bill Payment',
  expense: 'Expense',
  invoice: 'Invoice',
  receive_payment: 'Receive Payment',
};

export function renderQbCsv(rows: QbExportRow[]): string {
  const lines = [QB_CSV_HEADER.join(',')];
  for (const r of rows) {
    lines.push([
      CSV_TYPE[r.type], r.date, r.dueDate || '', r.name, r.account || '',
      dollars(r.amountCents), r.refNumber, r.memo, r.jobName || '',
      r.sourcePath.join('/'),
    ].map(csvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

/** IIF is tab-separated; tabs/newlines inside a field would corrupt it. */
const iifCell = (v: string): string => v.replace(/[\t\r\n]+/g, ' ').trim();

const IIF_TYPE: Record<QbExportRowType, string> = {
  bill: 'BILL',
  bill_payment: 'BILLPMT',
  expense: 'CHECK',
  invoice: 'INVOICE',
  receive_payment: 'PAYMENT',
};

/**
 * QuickBooks Desktop IIF. Each transaction is a TRNS header line plus
 * one SPL line for the offsetting account, signed so the pair nets to
 * zero. Account names are the recorded trade/category (or
 * "Uncategorized" when none was recorded — a visible placeholder for
 * the bookkeeper to remap, not a claim about the chart of accounts).
 * Dates are MM/DD/YYYY as IIF expects.
 */
export function renderQbIif(rows: QbExportRow[]): string {
  const iifDate = (ymdDate: string): string => {
    const [y, m, d] = ymdDate.split('-');
    return `${m}/${d}/${y}`;
  };
  const lines = [
    '!TRNS\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tDOCNUM\tMEMO\tDUEDATE\tCLASS',
    '!SPL\tTRNSTYPE\tDATE\tACCNT\tNAME\tAMOUNT\tDOCNUM\tMEMO\tCLASS',
    '!ENDTRNS',
  ];
  for (const r of rows) {
    const account = iifCell(r.account || 'Uncategorized');
    const name = iifCell(r.name);
    const memo = iifCell(r.memo);
    const job = iifCell(r.jobName || '');
    // Money owed TO us (invoice) debits receivables positive; money we
    // owe / paid out is negative on the AP/expense side. The SPL line
    // carries the opposite sign so TRNS+SPL = 0.
    const trnsAmount = (r.type === 'invoice' || r.type === 'bill_payment')
      ? dollars(r.amountCents)
      : `-${dollars(r.amountCents)}`;
    const splAmount = trnsAmount.startsWith('-')
      ? trnsAmount.slice(1) : `-${trnsAmount}`;
    const trnsAccount = r.type === 'invoice' || r.type === 'receive_payment'
      ? 'Accounts Receivable'
      : r.type === 'expense' || r.type === 'bill_payment'
        ? 'Checking'
        : 'Accounts Payable';
    lines.push([
      'TRNS', IIF_TYPE[r.type], iifDate(r.date), trnsAccount, name,
      trnsAmount, iifCell(r.refNumber), memo,
      r.dueDate ? iifDate(r.dueDate) : '', job,
    ].join('\t'));
    lines.push([
      'SPL', IIF_TYPE[r.type], iifDate(r.date), account, name,
      splAmount, iifCell(r.refNumber), memo, job,
    ].join('\t'));
    lines.push('ENDTRNS');
  }
  return lines.join('\r\n') + '\r\n';
}
