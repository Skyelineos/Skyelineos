// Honest cash-position math from records already in SkyelineOS.
// No bank feed is connected, so this is "recorded in the app", never a
// bank balance. Records with a missing/non-numeric amount are excluded
// and counted — an unknown is shown as unknown, never as zero.

export interface CashPosition {
  collectedFromClients: number | null; // null = no usable records
  collectedCount: number;
  paidToSubs: number | null;
  paidInvoiceCount: number;
  netRecorded: number | null; // collected - paid, only when both known
  outstandingInvoices: number | null;
  outstandingCount: number;
  committedPos: number | null;
  committedPoCount: number;
  excludedRecords: number; // missing/non-numeric amounts, all sources
}

const finite = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

/** Amount actually paid on one sub invoice, or null when unknowable. */
export function invoicePaidAmount(inv: any): number | null {
  if (Array.isArray(inv?.payments) && inv.payments.length > 0) {
    let sum = 0;
    let usable = 0;
    for (const p of inv.payments) {
      const a = finite(p?.amount);
      if (a !== null) { sum += a; usable++; }
    }
    return usable > 0 ? sum : null;
  }
  return finite(inv?.totalPaid);
}

const CLOSED_INVOICE = new Set(['paid', 'void', 'voided', 'declined', 'rejected', 'cancelled', 'canceled']);
/**
 * PO statuses that count as committed value. MUST stay identical to
 * COMMITTED_PO_STATUSES in functions/src/financial/enhancedSummary.ts
 * (separate client/functions builds can't share the constant; tests on
 * both sides pin the set).
 */
export const COMMITTED_PO_STATUSES = new Set([
  'approved', 'issued', 'signed', 'active', 'received', 'paid',
]);

export function computeCashPosition(
  clientPayments: any[],
  invoices: any[],
  purchaseOrders: any[],
): CashPosition {
  let excluded = 0;

  let collected = 0;
  let collectedCount = 0;
  for (const p of clientPayments || []) {
    const a = finite(p?.amount);
    if (a === null) { excluded++; continue; }
    collected += a; collectedCount++;
  }

  let paid = 0;
  let paidInvoiceCount = 0;
  let outstanding = 0;
  let outstandingCount = 0;
  for (const inv of invoices || []) {
    const paidAmt = invoicePaidAmount(inv);
    if (paidAmt !== null && paidAmt > 0) { paid += paidAmt; paidInvoiceCount++; }
    if (!CLOSED_INVOICE.has(String(inv?.status || '').toLowerCase())) {
      const amt = finite(inv?.amount);
      if (amt === null) { excluded++; continue; }
      const balance = amt - (paidAmt ?? 0);
      if (balance > 0) { outstanding += balance; outstandingCount++; }
    }
  }

  let committed = 0;
  let committedPoCount = 0;
  for (const po of purchaseOrders || []) {
    if (!COMMITTED_PO_STATUSES.has(String(po?.status || '').toLowerCase())) continue;
    const amt = finite(po?.totalAmount) ?? finite(po?.amount);
    if (amt === null) { excluded++; continue; }
    committed += amt; committedPoCount++;
  }

  const collectedFromClients = collectedCount > 0 ? collected : null;
  const paidToSubs = paidInvoiceCount > 0 ? paid : null;
  return {
    collectedFromClients,
    collectedCount,
    paidToSubs,
    paidInvoiceCount,
    netRecorded:
      collectedFromClients !== null && paidToSubs !== null
        ? collectedFromClients - paidToSubs
        : null,
    outstandingInvoices: outstandingCount > 0 ? outstanding : null,
    outstandingCount,
    committedPos: committedPoCount > 0 ? committed : null,
    committedPoCount,
    excludedRecords: excluded,
  };
}
