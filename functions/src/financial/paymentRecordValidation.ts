// Validation + allowlist shaping for the legacy financials payment
// records written through index.ts:
//   POST /api/invoices/:id/payments   (payment against a sub invoice)
//   POST/PUT /api/client-payments     (payment received from a client)
//
// Before this module both routes spread the request body straight into
// Firestore (only orgId stripped): a caller could record a negative or
// non-numeric amount, forge createdBy/paidBy attribution fields, flip
// `type` on update (turning a client payment into an invoice or bill),
// or stash arbitrary nested junk on a money record. These are records
// only — no money moves here — but every downstream sum (BudgetTab,
// accounting tabs, cash/WIP) trusts `amount`, so shape is enforced at
// the write.
//
// Pure functions, no Firestore: index.ts owns the reads/writes.

export const PAYMENT_METHODS = ['check', 'wire', 'ach', 'credit_card', 'cash', 'other'] as const;

export type PaymentRecordResult =
  | { ok: true; record: Record<string, unknown> }
  | { ok: false; error: string };

const MAX_AMOUNT = 100_000_000; // sanity cap, far above any single draw

function cleanString(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim().slice(0, max);
  return s ? s : undefined;
}

function parseAmount(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0 || n > MAX_AMOUNT) return null;
  // Round to cents — sums downstream assume 2dp money.
  return Math.round(n * 100) / 100;
}

function parsePaymentDate(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  // Accept YYYY-MM-DD (what every client sends) or a full ISO timestamp.
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = new Date(`${s}T00:00:00Z`);
    return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s ? null : s;
  }
  // Full ISO timestamp only — Date.parse also accepts locale strings
  // like 12/20/2026, whose stored form would sort/compare wrong.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.test(s)) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function parseMethod(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return 'check';
  return typeof v === 'string' && (PAYMENT_METHODS as readonly string[]).includes(v) ? v : null;
}

/** Shared fields for both record kinds. Returns error string or fields. */
function baseFields(body: any): { error: string } | { fields: Record<string, unknown> } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Payment body must be an object' };
  }
  const amount = parseAmount(body.amount);
  if (amount === null) return { error: 'amount must be a positive number' };
  const paymentDate = parsePaymentDate(body.paymentDate);
  if (!paymentDate) return { error: 'paymentDate must be a valid date (YYYY-MM-DD)' };
  const paymentMethod = parseMethod(body.paymentMethod);
  if (!paymentMethod) {
    return { error: `paymentMethod must be one of: ${PAYMENT_METHODS.join(', ')}` };
  }
  const fields: Record<string, unknown> = { amount, paymentDate, paymentMethod };
  const checkNumber = cleanString(body.checkNumber, 64);
  if (checkNumber) fields.checkNumber = checkNumber;
  const description = cleanString(body.description, 500);
  if (description) fields.description = description;
  const notes = cleanString(body.notes, 1000);
  if (notes) fields.notes = notes;
  return { fields };
}

/**
 * Payment appended to a sub invoice's `payments[]`. `paidBy` stays a
 * display label (legacy clients send e.g. "Project Manager"); the
 * authoritative recorder is stamped server-side as recordedByUid by
 * the route, never taken from the body.
 */
export function validateInvoicePayment(body: any): PaymentRecordResult {
  const base = baseFields(body);
  if ('error' in base) return { ok: false, error: base.error };
  const paidBy = cleanString(body?.paidBy, 120);
  return { ok: true, record: { ...base.fields, ...(paidBy ? { paidBy } : {}) } };
}

/**
 * Client payment record. projectId is a Firestore doc id (string);
 * legacy numeric ids are normalized to their string form so filters
 * comparing String(projectId) keep matching. NaN/null/empty — what a
 * parseInt() of a string id used to produce — is rejected instead of
 * orphaning the payment. createdBy is server-stamped by the route.
 */
export function validateClientPayment(body: any): PaymentRecordResult {
  const base = baseFields(body);
  if ('error' in base) return { ok: false, error: base.error };
  const rawProjectId = body?.projectId;
  const projectId =
    typeof rawProjectId === 'string' ? rawProjectId.trim()
    : typeof rawProjectId === 'number' && Number.isFinite(rawProjectId) ? String(rawProjectId)
    : '';
  if (!projectId || projectId.length > 200 || projectId.includes('/')) {
    return { ok: false, error: 'projectId is required' };
  }
  return { ok: true, record: { ...base.fields, projectId } };
}
