/**
 * Invoice review queue + proposal e-sign — shared client logic.
 *
 * Pure helpers only (no fetch, no Firebase) so they unit-test in node.
 * Pages own the network calls:
 *   staff queue  → authFetch  /api/ap/review-queue{,/:id,/approve,/reject}
 *   sign link    → authFetch  /api/estimates/:id/sign-link{,/revoke}
 *   public sign  → plain fetch /api/proposals/sign/:token (token is auth)
 *
 * Validation here MIRRORS the server (functions/src/ap/invoiceReviewQueue.ts,
 * functions/src/estimates/proposalSignRoutes.ts) so staff/clients get fast
 * feedback; the server stays the authority and its error text is shown as-is.
 */

// ─── Invoice review queue ────────────────────────────────────────────────────

export type ReviewStatus = 'pending_review' | 'approved' | 'rejected';

export const REVIEW_STATUSES: ReviewStatus[] = [
  'pending_review',
  'approved',
  'rejected',
];

export const REVIEW_STATUS_LABELS: Record<ReviewStatus, string> = {
  pending_review: 'Pending review',
  approved: 'Approved',
  rejected: 'Rejected',
};

/** One `invoice_review_queue` doc as returned by GET /api/ap/review-queue. */
export interface ReviewItem {
  id: string;
  status: ReviewStatus;
  source?: string | null;
  vendor?: string | null;
  invoiceNumber?: string | null;
  amount?: number | null;
  invoiceDate?: string | null;
  dueDate?: string | null;
  jobName?: string | null;
  /** null = job unknown. Never guessed — staff assign or leave unknown. */
  projectId?: string | null;
  projectIdSource?: string | null;
  trade?: string | null;
  confidence?: string | null;
  description?: string | null;
  aiNotes?: string | null;
  attachmentPaths?: string[];
  lineItems?: Array<Record<string, any>>;
  subject?: string | null;
  fromEmail?: string | null;
  fromName?: string | null;
  rawBodySnippet?: string | null;
  apInvoiceId?: string | null;
  rejectReason?: string | null;
  createdAt?: unknown;
  reviewedAt?: unknown;
}

/** Editable fields, as form strings (server EDITABLE_KEYS). */
export interface ReviewEditForm {
  vendor: string;
  invoiceNumber: string;
  amount: string;
  invoiceDate: string;
  dueDate: string;
  jobName: string;
  projectId: string;
  trade: string;
  description: string;
}

export function itemToEditForm(item: ReviewItem): ReviewEditForm {
  // Normalize dates to yyyy-mm-dd for <input type="date">; an unparseable
  // AI-read date becomes '' (blank = unknown) instead of blocking approve
  // with an error about a field that renders empty.
  const ymd = (v: unknown) => {
    const s = formatDateMaybe(v);
    return s === '—' ? '' : s;
  };
  return {
    vendor: item.vendor ?? '',
    invoiceNumber: item.invoiceNumber ?? '',
    amount: item.amount == null ? '' : String(item.amount),
    invoiceDate: ymd(item.invoiceDate),
    dueDate: ymd(item.dueDate),
    jobName: item.jobName ?? '',
    projectId: item.projectId ?? '',
    trade: item.trade ?? '',
    description: item.description ?? '',
  };
}

const orNull = (s: string): string | null => {
  const t = s.trim();
  return t ? t : null;
};

/** Parse a form amount the way the server does: positive, cents-rounded. */
export function parseAmount(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, '');
  if (!cleaned) return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100) / 100;
}

/**
 * PATCH / approve `edits` payload. Empty strings become null (clearing a
 * field); an empty projectId stays null = job unknown, never guessed.
 * Note: if projectId is empty but jobName unambiguously matches one
 * project, the server stamps that project (its attribution rule).
 */
export function buildEditPayload(form: ReviewEditForm): Record<string, any> {
  return {
    vendor: orNull(form.vendor),
    invoiceNumber: orNull(form.invoiceNumber),
    amount: parseAmount(form.amount),
    invoiceDate: orNull(form.invoiceDate),
    dueDate: orNull(form.dueDate),
    jobName: orNull(form.jobName),
    projectId: orNull(form.projectId),
    trade: orNull(form.trade) ?? 'Other',
    description: orNull(form.description),
  };
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Client-side mirror of server validation.
 * Saving edits is lenient (a half-read invoice can stay half-fixed);
 * approving requires vendor + positive amount, exactly like the server.
 */
export function validateReviewForm(
  form: ReviewEditForm,
  opts: { forApprove: boolean },
): string[] {
  const errors: string[] = [];
  if (opts.forApprove && !form.vendor.trim()) {
    errors.push('Vendor is required to approve.');
  }
  if (form.amount.trim() && parseAmount(form.amount) == null) {
    errors.push('Amount must be a positive number.');
  }
  if (opts.forApprove && parseAmount(form.amount) == null) {
    if (!errors.some((e) => e.startsWith('Amount'))) {
      errors.push('A positive amount is required to approve.');
    }
  }
  for (const [label, value] of [
    ['Invoice date', form.invoiceDate],
    ['Due date', form.dueDate],
  ] as const) {
    if (value.trim() && !YMD.test(value.trim())) {
      errors.push(`${label} must be a valid date.`);
    }
  }
  return errors;
}

export function confidenceLabel(confidence: string | null | undefined): string {
  switch ((confidence || '').toLowerCase()) {
    case 'high':
      return 'High confidence';
    case 'medium':
      return 'Medium confidence';
    case 'low':
      return 'Low confidence';
    default:
      return 'Confidence unknown';
  }
}

const SOURCE_LABELS: Record<string, string> = {
  gmail_scanner: 'Gmail scan',
  gmail: 'Gmail scan',
  analyze_bill: 'Bill scan',
  ai_inbox: 'AI Inbox',
  manual_intake: 'Manual intake',
  review_queue: 'Review queue',
};

export function sourceLabel(source: string | null | undefined): string {
  if (!source) return 'Unknown source';
  return SOURCE_LABELS[source] ?? source.replace(/_/g, ' ');
}

/** Job unknown = no projectId. The UI must say so, never invent a job. */
export function jobLabel(item: ReviewItem): string {
  if (item.projectId) return item.jobName?.trim() || 'Assigned job';
  return item.jobName?.trim()
    ? `${item.jobName.trim()} (unmatched — job unknown)`
    : 'Job unknown';
}

export function matchesReviewSearch(item: ReviewItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [item.vendor, item.invoiceNumber, item.jobName, item.trade, item.subject]
    .filter(Boolean)
    .some((v) => String(v).toLowerCase().includes(q));
}

// ─── Proposal e-sign ─────────────────────────────────────────────────────────

/** Minimal public view from GET /api/proposals/sign/:token. */
export interface ProposalView {
  title: string;
  projectName: string | null;
  totalAmount: number;
  recipientName: string | null;
  expiresAt: string;
}

export interface SignForm {
  signerName: string;
  typedSignature: string;
  signerEmail: string;
  consent: boolean;
}

export const emptySignForm = (recipientName?: string | null): SignForm => ({
  signerName: recipientName ?? '',
  typedSignature: '',
  signerEmail: '',
  consent: false,
});

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/** Mirror of the server's sign validation (typed name = signature). */
export function validateSignForm(form: SignForm): string[] {
  const errors: string[] = [];
  const name = form.signerName.trim();
  const typed = form.typedSignature.trim();
  if (!name) errors.push('Enter your full name.');
  if (!typed) errors.push('Type your full name as your signature.');
  if (name && typed && typed.toLowerCase() !== name.toLowerCase()) {
    errors.push('Typed signature must match the signer name exactly.');
  }
  if (form.signerEmail.trim() && !EMAIL_RE.test(form.signerEmail.trim())) {
    errors.push('Email is not a valid email address.');
  }
  if (!form.consent) {
    errors.push('Consent to sign electronically is required.');
  }
  return errors;
}

export function buildSignPayload(form: SignForm): Record<string, any> {
  return {
    signerName: form.signerName.trim(),
    typedSignature: form.typedSignature.trim(),
    signerEmail: orNull(form.signerEmail),
    consent: form.consent === true,
  };
}

/** Canonical public sign page path (the /sign/:token alias also routes). */
export function signPagePath(token: string): string {
  return `/proposals/sign/${encodeURIComponent(token)}`;
}

export const SIGN_LINK_EXPIRY_OPTIONS = [7, 14, 30] as const;

// ─── Formatting ──────────────────────────────────────────────────────────────

export function formatMoney(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  return `$${n.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Dates arrive as 'yyyy-mm-dd', ISO strings, or Firestore timestamps
 * serialized as {_seconds, _nanoseconds} / {seconds, nanoseconds}.
 * Render yyyy-mm-dd in local time; unknown shapes render '—'.
 */
export function formatDateMaybe(value: unknown): string {
  if (!value) return '—';
  if (typeof value === 'string') {
    if (YMD.test(value.slice(0, 10))) return value.slice(0, 10);
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? '—' : toYmd(d);
  }
  if (typeof value === 'object') {
    const v = value as any;
    const seconds = v._seconds ?? v.seconds;
    if (typeof seconds === 'number') return toYmd(new Date(seconds * 1000));
    if (typeof v.toDate === 'function') {
      try {
        return toYmd(v.toDate());
      } catch {
        return '—';
      }
    }
  }
  return '—';
}

function toYmd(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Pull the server's {error} message out of a failed response body. */
export function apiErrorMessage(body: any, status: number, fallback: string): string {
  const msg = typeof body?.error === 'string' ? body.error.trim() : '';
  return msg || `${fallback} (status ${status})`;
}
