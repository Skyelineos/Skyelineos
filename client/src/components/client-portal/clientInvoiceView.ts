// Pure view logic for the homeowner invoice portal (ClientInvoicesPanel).
// Kept separate from the component so status/payable/summary rules are
// unit-tested without rendering. Money is integer cents from the payments
// core; a missing/non-finite cent value is UNKNOWN (null), never $0.

export type ClientInvoiceStatus =
  | 'draft'
  | 'submitted'
  | 'sent'
  | 'partially_paid'
  | 'paid'
  | 'overdue'
  | 'void';

export interface PortalClientInvoice {
  id: string;
  projectId?: string | null;
  drawNumber: number | null;
  periodLabel: string;
  status: ClientInvoiceStatus;
  effectiveStatus: ClientInvoiceStatus;
  currency?: string;
  amountDueCents: number | null;
  amountPaidCents: number | null;
  balanceCents: number | null;
  dueDate: string | null;
  sentAt?: string | null;
  paidAt?: string | null;
  achStatus?: string | null;
}

const STATUSES: ClientInvoiceStatus[] = [
  'draft', 'submitted', 'sent', 'partially_paid', 'paid', 'overdue', 'void',
];

function centsOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null;
}

/**
 * Normalize one wire record. Returns null for anything that is not an
 * invoice-shaped object, so a malformed payload renders as "no invoices"
 * rather than a fabricated row. Draft/void are dropped here too (the server
 * already filters them for homeowners; this keeps a staff preview of the
 * portal honest as well).
 */
export function normalizePortalInvoice(raw: any): PortalClientInvoice | null {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) {
    return null;
  }
  const status = STATUSES.includes(raw.status) ? raw.status : null;
  if (!status || status === 'draft' || status === 'void') return null;
  const effectiveStatus = STATUSES.includes(raw.effectiveStatus)
    ? raw.effectiveStatus
    : status;
  return {
    id: raw.id,
    projectId: typeof raw.projectId === 'string' ? raw.projectId : null,
    drawNumber: typeof raw.drawNumber === 'number' ? raw.drawNumber : null,
    periodLabel: typeof raw.periodLabel === 'string' ? raw.periodLabel : '',
    status,
    effectiveStatus,
    currency: typeof raw.currency === 'string' ? raw.currency : 'usd',
    amountDueCents: centsOrNull(raw.amountDueCents),
    amountPaidCents: centsOrNull(raw.amountPaidCents),
    balanceCents: centsOrNull(raw.balanceCents),
    dueDate: typeof raw.dueDate === 'string' ? raw.dueDate : null,
    sentAt: typeof raw.sentAt === 'string' ? raw.sentAt : null,
    paidAt: typeof raw.paidAt === 'string' ? raw.paidAt : null,
    achStatus: typeof raw.achStatus === 'string' ? raw.achStatus : 'none',
  };
}

export function normalizePortalInvoices(raw: unknown): PortalClientInvoice[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(normalizePortalInvoice)
    .filter((inv): inv is PortalClientInvoice => inv !== null)
    .sort((a, b) => (b.drawNumber ?? 0) - (a.drawNumber ?? 0));
}

export const INVOICE_STATUS_LABEL: Record<ClientInvoiceStatus, string> = {
  draft: 'Draft',
  submitted: 'Due',
  sent: 'Due',
  partially_paid: 'Partly paid',
  paid: 'Paid',
  overdue: 'Overdue',
  void: 'Void',
};

/**
 * A balance the homeowner could pay by bank: collectible status, a known
 * positive balance, and no ACH debit already processing (a second debit
 * could double-collect — the intent route 409s this too).
 */
export function isPayable(inv: PortalClientInvoice): boolean {
  const collectible =
    inv.effectiveStatus === 'submitted' ||
    inv.effectiveStatus === 'sent' ||
    inv.effectiveStatus === 'partially_paid' ||
    inv.effectiveStatus === 'overdue';
  return (
    collectible &&
    inv.balanceCents !== null &&
    inv.balanceCents > 0 &&
    inv.achStatus !== 'processing'
  );
}

export interface InvoiceSummary {
  /** Sum of known balances on collectible invoices; null if none known. */
  balanceDueCents: number | null;
  overdueCount: number;
  overdueCents: number | null;
  /** Collectible invoices whose balance is unknown (excluded from sums). */
  unknownBalanceCount: number;
}

export function summarizeInvoices(
  invoices: PortalClientInvoice[],
): InvoiceSummary {
  let balanceDueCents: number | null = null;
  let overdueCents: number | null = null;
  let overdueCount = 0;
  let unknownBalanceCount = 0;
  for (const inv of invoices) {
    const collectible =
      inv.effectiveStatus === 'submitted' ||
      inv.effectiveStatus === 'sent' ||
      inv.effectiveStatus === 'partially_paid' ||
      inv.effectiveStatus === 'overdue';
    if (!collectible) continue;
    if (inv.balanceCents === null) {
      unknownBalanceCount += 1;
      continue;
    }
    if (inv.balanceCents > 0) {
      balanceDueCents = (balanceDueCents ?? 0) + inv.balanceCents;
      if (inv.effectiveStatus === 'overdue') {
        overdueCount += 1;
        overdueCents = (overdueCents ?? 0) + inv.balanceCents;
      }
    }
  }
  return { balanceDueCents, overdueCount, overdueCents, unknownBalanceCount };
}

/** Integer cents → "$1,234.56"; unknown → "—" (never a fake $0.00). */
export function fmtCents(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) {
    return '—';
  }
  return (cents / 100).toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** YYYY-MM-DD → "Dec 16, 2026" without timezone shifting the day. */
export function fmtDueDate(ymd: string | null | undefined): string {
  if (!ymd) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd);
  if (!m) return ymd;
  const months = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ];
  const month = months[parseInt(m[2], 10) - 1];
  if (!month) return ymd;
  return `${month} ${parseInt(m[3], 10)}, ${m[1]}`;
}
