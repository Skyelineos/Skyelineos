// Client invoice core — the first-class "client owes us for draw #N" record.
//
// Until now a submitted draw (projects/{id}/drawPeriods/{periodId}, statuses
// open → submitted → paid → reconciled) was the only billing record, mirrored
// to QuickBooks as a QBO invoice by qbo/expenseSync.pushDrawToQbo. There was
// no SkyelineOS-native invoice with an amount due / paid / balance, so partial
// payments, overdue state, and ACH collection had nowhere to live. This module
// adds that record WITHOUT inventing a parallel draw system: one invoice is
// derived deterministically from one submitted draw.
//
// Firestore layout:
//   projects/{projectId}/clientInvoices/{invoiceId}
//   projects/{projectId}/clientInvoices/{invoiceId}/payments/{paymentId}
//
// Invariants:
//   - invoiceId is deterministic (`inv-{drawPeriodId}`) so re-submit / retry /
//     backfill can never create a second invoice for the same draw.
//   - All money is integer cents. Draw totals arrive as float dollars and are
//     converted exactly once, here, at invoice creation.
//   - An existing invoice is NEVER overwritten by ensure*: if the draw total
//     somehow disagrees with the invoice amount due, the invoice wins and the
//     caller gets `amountConflict: true` to surface — a sent invoice is a
//     financial record, not a cache of the draw doc.
//   - Payments are deduped by a deterministic payment doc id (the caller's
//     idempotency key / Stripe PaymentIntent id), checked inside the same
//     transaction that moves the balances, so webhook retries and double
//     clicks cannot double-count.
//   - Void and fully-paid invoices reject further payments. Overpayment
//     (amount > balance) is rejected, never silently absorbed.
//   - `overdue` is DERIVED at read time (balance > 0 and today > dueDate),
//     never stored — a stored overdue flag goes stale the moment a payment
//     lands or the due date moves. Stored statuses are the other six.

import * as admin from 'firebase-admin';
import { resolveOrgIdForWrite } from '../lib/tenantAuth';

export type ClientInvoiceStatus =
  | 'draft'
  | 'submitted'
  | 'sent'
  | 'partially_paid'
  | 'paid'
  | 'overdue'
  | 'void';

/** Statuses actually persisted. `overdue` is derived, see deriveEffectiveStatus. */
export type StoredClientInvoiceStatus = Exclude<ClientInvoiceStatus, 'overdue'>;

export type AchStatus = 'none' | 'processing' | 'succeeded' | 'failed' | 'canceled';

export interface ClientInvoice {
  id: string;
  orgId?: string;
  projectId: string;
  projectName: string;
  drawPeriodId: string;
  drawNumber: number;
  periodLabel: string;
  status: StoredClientInvoiceStatus;
  currency: 'usd';
  amountDueCents: number;
  amountPaidCents: number;
  balanceCents: number;
  /** YYYY-MM-DD. Defaults to the draw's processDate (when payment is due). */
  dueDate: string | null;
  sentAt: admin.firestore.Timestamp | null;
  paidAt: admin.firestore.Timestamp | null;
  voidedAt: admin.firestore.Timestamp | null;
  achStatus: AchStatus;
  /** Bumped when an ACH attempt fails/cancels so the next PaymentIntent gets
   *  a fresh Stripe Idempotency-Key instead of replaying the dead intent. */
  achAttempt: number;
  lastStripePaymentIntentId: string | null;
  lastPaymentError: string | null;
  qboInvoiceId: string | null;
  createdAt: admin.firestore.Timestamp;
  updatedAt: admin.firestore.Timestamp;
}

export interface InvoicePaymentRecord {
  id: string;
  orgId?: string;
  amountCents: number;
  /** 'manual' | 'stripe_ach' | 'draw_mark_paid' | … */
  source: string;
  /** External reference: Stripe PaymentIntent id, check number, etc. */
  reference: string | null;
  recordedByUid: string | null;
  createdAt: admin.firestore.Timestamp;
}

// ── Pure helpers (unit-tested without Firestore) ────────────────────────────

/** Float dollars → integer cents, rounded half-up at the cent. */
export function dollarsToCents(dollars: number): number {
  const v = Number(dollars);
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 100);
}

export function centsToDollars(cents: number): number {
  return Math.round(Number(cents) || 0) / 100;
}

/** One invoice per draw, forever: the id IS the idempotency key. */
export function invoiceIdForDraw(drawPeriodId: string): string {
  return `inv-${String(drawPeriodId || '').trim()}`;
}

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Effective status for display/collection: stored status, except an unpaid
 * (or partially paid) invoice past its due date reads as `overdue`.
 * `todayYmd` is injected so this stays pure and testable.
 */
export function deriveEffectiveStatus(
  inv: Pick<ClientInvoice, 'status' | 'balanceCents' | 'dueDate'>,
  todayYmd: string,
): ClientInvoiceStatus {
  const collectible =
    inv.status === 'submitted' ||
    inv.status === 'sent' ||
    inv.status === 'partially_paid';
  if (
    collectible &&
    inv.balanceCents > 0 &&
    inv.dueDate &&
    YMD_RE.test(inv.dueDate) &&
    YMD_RE.test(todayYmd) &&
    todayYmd > inv.dueDate
  ) {
    return 'overdue';
  }
  return inv.status;
}

/** Stored status after a payment lands (balance already recomputed). */
export function statusAfterPayment(
  amountDueCents: number,
  amountPaidCents: number,
): StoredClientInvoiceStatus {
  if (amountPaidCents >= amountDueCents) return 'paid';
  if (amountPaidCents > 0) return 'partially_paid';
  return 'submitted';
}

export function todayYmd(now: Date = new Date()): string {
  // Business timezone, not server UTC — overdue must flip on the client's day.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Denver',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function serializeClientInvoice(
  id: string,
  data: any,
  today: string = todayYmd(),
): any {
  if (!data) return { id };
  const ts = (v: any) => v?.toDate?.()?.toISOString?.() ?? v ?? null;
  const inv = { ...data, id } as ClientInvoice;
  return {
    ...data,
    id,
    effectiveStatus: deriveEffectiveStatus(inv, today),
    amountDue: centsToDollars(data.amountDueCents),
    amountPaid: centsToDollars(data.amountPaidCents),
    balance: centsToDollars(data.balanceCents),
    sentAt: ts(data.sentAt),
    paidAt: ts(data.paidAt),
    voidedAt: ts(data.voidedAt),
    createdAt: ts(data.createdAt),
    updatedAt: ts(data.updatedAt),
  };
}

/**
 * Homeowner-facing invoice DTO — an ALLOWLIST, never a spread of the stored
 * doc. The stored record carries staff/internal fields (Stripe payment
 * intent id, last payment error, ACH attempt counter, QBO invoice id, draw
 * period id) that must not reach the client portal. Only what the homeowner
 * needs to understand what they owe is copied across: which draw, status,
 * amounts (cents + dollars), due date, and whether a bank debit is already
 * processing. Unknown/missing money stays null — never a fabricated $0.
 */
export function serializeClientInvoiceForClient(
  id: string,
  data: any,
  today: string = todayYmd(),
): any {
  if (!data) return { id };
  const ts = (v: any) => v?.toDate?.()?.toISOString?.() ?? v ?? null;
  const cents = (v: any) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null;
  const amountDueCents = cents(data.amountDueCents);
  const amountPaidCents = cents(data.amountPaidCents);
  const balanceCents = cents(data.balanceCents);
  const inv = { ...data, id } as ClientInvoice;
  return {
    id,
    projectId: data.projectId ?? null,
    drawNumber: typeof data.drawNumber === 'number' ? data.drawNumber : null,
    periodLabel: data.periodLabel || '',
    status: data.status,
    effectiveStatus: deriveEffectiveStatus(inv, today),
    currency: data.currency || 'usd',
    amountDueCents,
    amountPaidCents,
    balanceCents,
    amountDue: amountDueCents === null ? null : centsToDollars(amountDueCents),
    amountPaid: amountPaidCents === null ? null : centsToDollars(amountPaidCents),
    balance: balanceCents === null ? null : centsToDollars(balanceCents),
    dueDate: data.dueDate ?? null,
    sentAt: ts(data.sentAt),
    paidAt: ts(data.paidAt),
    achStatus: data.achStatus || 'none',
    // Encapsulated build snapshot, client-safe projection only: what each
    // line is for and that its lien waiver is on file, plus contract fee.
    // PO amounts / AP ids / attachment paths stay staff-side.
    snapshot: data.snapshot ? {
      lines: (Array.isArray(data.snapshot.lines) ? data.snapshot.lines : []).map((l: any) => ({
        vendor: l.vendor, trade: l.trade, invoiceNumber: l.invoiceNumber,
        amountCents: cents(l.amountCents),
        amount: cents(l.amountCents) === null ? null : centsToDollars(l.amountCents),
        lienWaiverOnFile: true,
      })),
      subtotalCents: cents(data.snapshot.subtotalCents),
      feePct: typeof data.snapshot.feePct === 'number' ? data.snapshot.feePct : null,
      feeCents: cents(data.snapshot.feeCents),
      adminCents: cents(data.snapshot.adminCents),
      totalCents: cents(data.snapshot.totalCents),
    } : null,
  };
}

/**
 * Invoices a homeowner may see. A draft has not been billed to them yet and
 * a void invoice was cancelled before any money landed — showing either as
 * an amount owed would be wrong, so both are staff-only.
 */
export function clientVisibleInvoice(data: any): boolean {
  return !!data && data.status !== 'draft' && data.status !== 'void';
}

// ── Firestore access ────────────────────────────────────────────────────────

export function clientInvoiceRef(
  db: admin.firestore.Firestore,
  projectId: string,
  invoiceId: string,
): admin.firestore.DocumentReference {
  return db
    .collection('projects')
    .doc(projectId)
    .collection('clientInvoices')
    .doc(invoiceId);
}

export interface EnsureInvoiceInput {
  projectId: string;
  projectName?: string;
  drawPeriodId: string;
  drawNumber: number;
  periodLabel: string;
  /** Draw total in float dollars (converted to cents here, once). */
  totalDrawDollars: number;
  /** Draw processDate YYYY-MM-DD — payment due date. */
  dueDate?: string | null;
  /** True when the submit email actually went out → status 'sent'. */
  emailSent?: boolean;
  /**
   * Backfill path for draws already marked paid before invoices existed:
   * dollars already collected, recorded as the opening paid amount.
   */
  alreadyPaidDollars?: number;
}

export interface EnsureInvoiceResult {
  invoiceId: string;
  created: boolean;
  /** Existing invoice amount due disagrees with the draw total. Invoice kept. */
  amountConflict: boolean;
  invoice: any;
}

/**
 * Get-or-create the client invoice for a submitted draw. Idempotent: safe on
 * submit, re-submit, retry after a partial failure, and backfill of legacy
 * submitted/paid draws. Never mutates an existing invoice.
 */
export async function ensureClientInvoiceForDraw(
  db: admin.firestore.Firestore,
  input: EnsureInvoiceInput,
): Promise<EnsureInvoiceResult> {
  const invoiceId = invoiceIdForDraw(input.drawPeriodId);
  const ref = clientInvoiceRef(db, input.projectId, invoiceId);
  const amountDueCents = Math.max(0, dollarsToCents(input.totalDrawDollars));
  const alreadyPaidCents = Math.min(
    amountDueCents,
    Math.max(0, dollarsToCents(input.alreadyPaidDollars || 0)),
  );

  const invoiceOrgId = await resolveOrgIdForWrite(db as any, { projectId: input.projectId });
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const data = snap.data() as ClientInvoice;
      return {
        invoiceId,
        created: false,
        amountConflict: data.amountDueCents !== amountDueCents,
        invoice: serializeClientInvoice(invoiceId, data),
      };
    }
    const now = admin.firestore.FieldValue.serverTimestamp();
    const status: StoredClientInvoiceStatus =
      alreadyPaidCents > 0
        ? statusAfterPayment(amountDueCents, alreadyPaidCents)
        : input.emailSent
          ? 'sent'
          : 'submitted';
    const doc: Omit<ClientInvoice, 'id'> = {
      ...(invoiceOrgId ? { orgId: invoiceOrgId } : {}),
      projectId: input.projectId,
      projectName: input.projectName || '',
      drawPeriodId: input.drawPeriodId,
      drawNumber: Number(input.drawNumber) || 0,
      periodLabel: input.periodLabel || '',
      status,
      currency: 'usd',
      amountDueCents,
      amountPaidCents: alreadyPaidCents,
      balanceCents: amountDueCents - alreadyPaidCents,
      dueDate: input.dueDate && YMD_RE.test(input.dueDate) ? input.dueDate : null,
      sentAt: input.emailSent ? (now as any) : null,
      paidAt: status === 'paid' ? (now as any) : null,
      voidedAt: null,
      achStatus: 'none',
      achAttempt: 0,
      lastStripePaymentIntentId: null,
      lastPaymentError: null,
      qboInvoiceId: null,
      createdAt: now as any,
      updatedAt: now as any,
    };
    tx.create(ref, doc);
    return {
      invoiceId,
      created: true,
      amountConflict: false,
      invoice: serializeClientInvoice(invoiceId, doc),
    };
  });
}

// Flat shape (not a discriminated union): functions/tsconfig has strict:false,
// under which literal-discriminant narrowing does not apply at call sites.
export interface RecordPaymentOutcome {
  ok: boolean;
  alreadyRecorded?: boolean;
  invoice?: any;
  code?: 'not_found' | 'void' | 'already_paid' | 'overpayment' | 'invalid_amount' | 'amount_mismatch';
  error?: string;
}

/**
 * Record a payment against an invoice, exactly once per `paymentId`.
 * `paymentId` must be deterministic for the money movement (Stripe
 * PaymentIntent id, or a caller-supplied idempotency key) — retries with the
 * same id return `alreadyRecorded: true` and move nothing.
 */
export async function recordInvoicePayment(
  db: admin.firestore.Firestore,
  projectId: string,
  invoiceId: string,
  payment: {
    paymentId: string;
    amountCents: number;
    source: string;
    reference?: string | null;
    recordedByUid?: string | null;
  },
): Promise<RecordPaymentOutcome> {
  const amountCents = Math.round(Number(payment.amountCents));
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    return { ok: false, code: 'invalid_amount', error: 'amountCents must be a positive integer' };
  }
  const paymentId = String(payment.paymentId || '').trim();
  if (!paymentId || paymentId.includes('/')) {
    return { ok: false, code: 'invalid_amount', error: 'paymentId (idempotency key) is required' };
  }
  const ref = clientInvoiceRef(db, projectId, invoiceId);
  const payRef = ref.collection('payments').doc(paymentId);
  const paymentOrgId = await resolveOrgIdForWrite(db as any, { projectId, uid: payment.recordedByUid });

  return db.runTransaction(async (tx): Promise<RecordPaymentOutcome> => {
    const [snap, paySnap] = await Promise.all([tx.get(ref), tx.get(payRef)]);
    if (!snap.exists) {
      return { ok: false, code: 'not_found', error: 'Client invoice not found' };
    }
    const data = snap.data() as ClientInvoice;
    if (paySnap.exists) {
      // Same idempotency key, different amount = caller bug, not a retry.
      const prior = paySnap.data() as InvoicePaymentRecord;
      if (prior.amountCents !== amountCents) {
        return {
          ok: false,
          code: 'amount_mismatch',
          error: `Payment ${paymentId} already recorded for ${prior.amountCents} cents, not ${amountCents}`,
        };
      }
      return {
        ok: true,
        alreadyRecorded: true,
        invoice: serializeClientInvoice(invoiceId, data),
      };
    }
    if (data.status === 'void') {
      return { ok: false, code: 'void', error: 'Invoice is void; payment rejected' };
    }
    if (data.balanceCents <= 0 || data.status === 'paid') {
      return { ok: false, code: 'already_paid', error: 'Invoice is already paid in full' };
    }
    if (amountCents > data.balanceCents) {
      return {
        ok: false,
        code: 'overpayment',
        error: `Payment ${amountCents} exceeds balance ${data.balanceCents} (cents)`,
      };
    }
    const now = admin.firestore.FieldValue.serverTimestamp();
    const amountPaidCents = data.amountPaidCents + amountCents;
    const balanceCents = data.amountDueCents - amountPaidCents;
    const status = statusAfterPayment(data.amountDueCents, amountPaidCents);
    tx.create(payRef, {
      ...(paymentOrgId ? { orgId: paymentOrgId } : {}),
      amountCents,
      source: payment.source,
      reference: payment.reference || null,
      recordedByUid: payment.recordedByUid || null,
      createdAt: now as any,
    } satisfies Omit<InvoicePaymentRecord, 'id'>);
    const update: Record<string, any> = {
      amountPaidCents,
      balanceCents,
      status,
      updatedAt: now,
    };
    if (status === 'paid') update.paidAt = now;
    tx.update(ref, update);
    return {
      ok: true,
      alreadyRecorded: false,
      invoice: serializeClientInvoice(invoiceId, { ...data, ...update }),
    };
  });
}

/** submitted → sent (email actually delivered). Idempotent; never un-sends. */
export async function markClientInvoiceSent(
  db: admin.firestore.Firestore,
  projectId: string,
  invoiceId: string,
): Promise<{ ok: boolean; invoice?: any; error?: string }> {
  const ref = clientInvoiceRef(db, projectId, invoiceId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { ok: false, error: 'Client invoice not found' };
    const data = snap.data() as ClientInvoice;
    if (data.status !== 'submitted' && data.status !== 'draft') {
      return { ok: true, invoice: serializeClientInvoice(invoiceId, data) };
    }
    const now = admin.firestore.FieldValue.serverTimestamp();
    tx.update(ref, { status: 'sent', sentAt: now, updatedAt: now });
    return {
      ok: true,
      invoice: serializeClientInvoice(invoiceId, { ...data, status: 'sent' }),
    };
  });
}

/**
 * Void an invoice. Only before any money has landed — a partially/fully paid
 * invoice is corrected with a refund/credit flow, not a void.
 */
export async function voidClientInvoice(
  db: admin.firestore.Firestore,
  projectId: string,
  invoiceId: string,
): Promise<{ ok: boolean; code?: string; invoice?: any; error?: string }> {
  const ref = clientInvoiceRef(db, projectId, invoiceId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { ok: false, code: 'not_found', error: 'Client invoice not found' };
    const data = snap.data() as ClientInvoice;
    if (data.status === 'void') {
      return { ok: true, invoice: serializeClientInvoice(invoiceId, data) };
    }
    if (data.amountPaidCents > 0 || data.status === 'paid') {
      return {
        ok: false,
        code: 'has_payments',
        error: 'Invoice has payments recorded; void is not allowed',
      };
    }
    const now = admin.firestore.FieldValue.serverTimestamp();
    tx.update(ref, { status: 'void', voidedAt: now, updatedAt: now });
    return {
      ok: true,
      invoice: serializeClientInvoice(invoiceId, { ...data, status: 'void' }),
    };
  });
}

/**
 * Track ACH lifecycle on the invoice WITHOUT moving money: an ACH debit is
 * `processing` for days before it settles or bounces, so paid/balance only
 * change on payment_intent.succeeded (recordInvoicePayment). Best-effort:
 * a missing invoice is reported, not thrown, so webhook handling can ack.
 */
export async function setInvoiceAchState(
  db: admin.firestore.Firestore,
  projectId: string,
  invoiceId: string,
  achStatus: AchStatus,
  paymentIntentId?: string | null,
  error?: string | null,
): Promise<boolean> {
  const ref = clientInvoiceRef(db, projectId, invoiceId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    const data = snap.data() as ClientInvoice;
    // Out-of-order webhooks: a late `processing`/`failed` must never
    // downgrade a settled payment (it would also wedge new intents behind
    // the route's processing guard).
    if (data.achStatus === 'succeeded' && achStatus !== 'succeeded') {
      return true;
    }
    const update: Record<string, any> = {
      achStatus,
      ...(paymentIntentId ? { lastStripePaymentIntentId: paymentIntentId } : {}),
      lastPaymentError: error || null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    if (achStatus === 'failed' || achStatus === 'canceled') {
      update.achAttempt = (Number(data.achAttempt) || 0) + 1;
    }
    tx.update(ref, update);
    return true;
  });
}
