// Stripe ACH (us_bank_account) — BUILD-ONLY scaffold, disabled by default.
//
// Nothing here can move money until ALL of these exist in Secret Manager /
// env (names catalogued in the ApiStorage page; values never in the repo):
//   STRIPE_ACH_ENABLED      feature flag, must be exactly "true"
//   STRIPE_SECRET_KEY       server key (sk_…) — never shipped to the browser
//   STRIPE_PUBLISHABLE_KEY  browser key (pk_…) handed to Stripe.js
//   STRIPE_WEBHOOK_SECRET   webhook signing secret (whsec_…)
//
// With any of them absent, payment-intent creation returns a clear 503 config
// error (route layer) and the webhook rejects — there is no fallback path
// that "kind of works" without configuration.
//
// Deliberately NO `stripe` SDK dependency: one form-encoded POST to
// api.stripe.com/v1/payment_intents is the whole surface we need, and the
// webhook signature check is ~20 lines of HMAC. Fewer deps, same behavior,
// and the fetch implementation is injectable for tests.
//
// Money rules:
//   - Amount is ALWAYS derived server-side from the invoice balance. A
//     client-supplied amount is never read, let alone trusted.
//   - Idempotency-Key is deterministic per (invoice, balance, client key) so
//     a retried create returns the same PaymentIntent instead of a second
//     debit authorization.
//   - ACH settles over days: `processing` does NOT mark the invoice paid.
//     Only payment_intent.succeeded records the payment (deduped by
//     PaymentIntent id in clientInvoice.recordInvoicePayment).

import * as crypto from 'crypto';
import type * as admin from 'firebase-admin';
import {
  recordInvoicePayment,
  setInvoiceAchState,
  type ClientInvoice,
} from './clientInvoice';

export interface StripeAchConfig {
  enabled: boolean;
  /** Names of missing config (never values) for the 503 body. */
  missing: string[];
  secretKey: string | null;
  publishableKey: string | null;
  webhookSecret: string | null;
}

export function getStripeAchConfig(
  env: Record<string, string | undefined> = process.env,
): StripeAchConfig {
  const flag = String(env.STRIPE_ACH_ENABLED || '').trim() === 'true';
  const secretKey = String(env.STRIPE_SECRET_KEY || '').trim() || null;
  const publishableKey = String(env.STRIPE_PUBLISHABLE_KEY || '').trim() || null;
  const webhookSecret = String(env.STRIPE_WEBHOOK_SECRET || '').trim() || null;
  const missing: string[] = [];
  if (!flag) missing.push('STRIPE_ACH_ENABLED');
  if (!secretKey) missing.push('STRIPE_SECRET_KEY');
  if (!publishableKey) missing.push('STRIPE_PUBLISHABLE_KEY');
  if (!webhookSecret) missing.push('STRIPE_WEBHOOK_SECRET');
  return {
    enabled: missing.length === 0,
    missing,
    secretKey,
    publishableKey,
    webhookSecret,
  };
}

/**
 * Deterministic Stripe Idempotency-Key for one invoice-balance attempt.
 * Same (invoice, balance, attempt) → same PaymentIntent, so a retried create
 * can never fork a second debit. `achAttempt` bumps on failed/canceled
 * (setInvoiceAchState), giving the next try a fresh key instead of replaying
 * the dead intent for 24h. Client-supplied keys are deliberately NOT mixed
 * in: two clients with different keys must not create two live intents.
 */
export function achIdempotencyKey(
  invoiceId: string,
  balanceCents: number,
  achAttempt = 0,
): string {
  return `ach-${invoiceId}-${Math.round(balanceCents)}-a${Math.max(0, Math.round(achAttempt) || 0)}`;
}

export interface AchPaymentIntentResult {
  paymentIntentId: string;
  clientSecret: string;
  status: string;
  amountCents: number;
}

type FetchImpl = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json: () => Promise<any> }>;

/**
 * Create a PaymentIntent for the invoice's full outstanding balance via ACH.
 * Caller (route) must have checked config.enabled and invoice collectibility.
 */
export async function createAchPaymentIntent(args: {
  config: StripeAchConfig;
  invoice: Pick<
    ClientInvoice,
    | 'id' | 'projectId' | 'drawPeriodId' | 'drawNumber' | 'balanceCents'
    | 'currency' | 'achAttempt'
  >;
  fetchImpl?: FetchImpl;
}): Promise<AchPaymentIntentResult> {
  const { config, invoice } = args;
  if (!config.enabled || !config.secretKey) {
    throw Object.assign(new Error('Stripe ACH is not configured'), {
      code: 'stripe_ach_not_configured',
      missing: config.missing,
    });
  }
  const amountCents = Math.round(invoice.balanceCents);
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    throw Object.assign(new Error('Invoice has no outstanding balance'), {
      code: 'no_balance',
    });
  }
  const form = new URLSearchParams();
  form.set('amount', String(amountCents));
  form.set('currency', invoice.currency || 'usd');
  form.append('payment_method_types[]', 'us_bank_account');
  form.set(
    'description',
    `Skyeline Homes draw #${invoice.drawNumber} (${invoice.id})`,
  );
  form.set('metadata[projectId]', invoice.projectId);
  form.set('metadata[invoiceId]', invoice.id);
  form.set('metadata[drawPeriodId]', invoice.drawPeriodId);
  form.set('metadata[drawNumber]', String(invoice.drawNumber));

  const fetchImpl: FetchImpl =
    args.fetchImpl || ((url, init) => fetch(url, init) as any);
  const res = await fetchImpl('https://api.stripe.com/v1/payment_intents', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': achIdempotencyKey(
        invoice.id,
        amountCents,
        invoice.achAttempt,
      ),
    },
    body: form.toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body?.id || !body?.client_secret) {
    throw Object.assign(
      new Error(body?.error?.message || `Stripe error (HTTP ${res.status})`),
      { code: 'stripe_error', stripeStatus: res.status },
    );
  }
  return {
    paymentIntentId: String(body.id),
    clientSecret: String(body.client_secret),
    status: String(body.status || ''),
    amountCents,
  };
}

// ── Webhook signature verification (Stripe t=…,v1=… scheme) ────────────────

// Flat shape: strict:false in functions/tsconfig disables union narrowing.
export interface WebhookVerifyResult {
  ok: boolean;
  event?: any;
  code?: 'not_configured' | 'bad_signature' | 'stale' | 'bad_payload';
  error?: string;
}

/**
 * Verify a Stripe webhook. When the signing secret is absent this REJECTS
 * (not_configured) — an unverifiable webhook must never move balances.
 * Tolerance defaults to Stripe's recommended 5 minutes.
 */
export function verifyStripeWebhook(
  rawBody: Buffer | string | undefined,
  signatureHeader: string | undefined,
  webhookSecret: string | null,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300,
): WebhookVerifyResult {
  if (!webhookSecret) {
    return {
      ok: false,
      code: 'not_configured',
      error: 'STRIPE_WEBHOOK_SECRET is not configured; webhook rejected',
    };
  }
  if (!rawBody || !signatureHeader) {
    return { ok: false, code: 'bad_signature', error: 'Missing body or stripe-signature header' };
  }
  const parts = new Map<string, string[]>();
  for (const piece of signatureHeader.split(',')) {
    const eq = piece.indexOf('=');
    if (eq <= 0) continue;
    const k = piece.slice(0, eq).trim();
    const v = piece.slice(eq + 1).trim();
    parts.set(k, [...(parts.get(k) || []), v]);
  }
  const timestamp = Number((parts.get('t') || [])[0]);
  const signatures = parts.get('v1') || [];
  if (!Number.isFinite(timestamp) || signatures.length === 0) {
    return { ok: false, code: 'bad_signature', error: 'Malformed stripe-signature header' };
  }
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { ok: false, code: 'stale', error: 'Webhook timestamp outside tolerance' };
  }
  const payload = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(`${timestamp}.${payload}`, 'utf8')
    .digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const match = signatures.some((sig) => {
    const sigBuf = Buffer.from(sig, 'utf8');
    return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
  });
  if (!match) {
    return { ok: false, code: 'bad_signature', error: 'Signature verification failed' };
  }
  try {
    return { ok: true, event: JSON.parse(payload) };
  } catch {
    return { ok: false, code: 'bad_payload', error: 'Webhook body is not valid JSON' };
  }
}

// ── Webhook event handling ──────────────────────────────────────────────────

export interface WebhookHandleResult {
  handled: boolean;
  action: string;
  invoiceId?: string;
}

/**
 * Apply a verified Stripe event. Only PaymentIntent lifecycle events for
 * invoices we created (metadata projectId + invoiceId) do anything; every
 * other event is acked and ignored so Stripe stops retrying.
 *
 * Note the feature flag does NOT gate this path: if a payment was authorized
 * while ACH was enabled, its settlement webhook must still be recorded even
 * if the flag is later turned off. The signing secret is the gate.
 */
export async function handleStripeWebhookEvent(
  db: admin.firestore.Firestore,
  event: any,
): Promise<WebhookHandleResult> {
  const type = String(event?.type || '');
  const pi = event?.data?.object || {};
  const projectId = String(pi?.metadata?.projectId || '');
  const invoiceId = String(pi?.metadata?.invoiceId || '');
  const paymentIntentId = String(pi?.id || '');
  if (!projectId || !invoiceId || !paymentIntentId) {
    return { handled: false, action: 'ignored_no_invoice_metadata' };
  }

  switch (type) {
    case 'payment_intent.succeeded': {
      const amountCents = Math.round(
        Number(pi.amount_received ?? pi.amount) || 0,
      );
      const outcome = await recordInvoicePayment(db, projectId, invoiceId, {
        // Dedupe on the PaymentIntent, not the event: Stripe may deliver the
        // same success under multiple event ids, the money moved once.
        paymentId: paymentIntentId,
        amountCents,
        source: 'stripe_ach',
        reference: paymentIntentId,
      });
      await setInvoiceAchState(db, projectId, invoiceId, 'succeeded', paymentIntentId);
      if (outcome.ok) {
        return {
          handled: true,
          action: outcome.alreadyRecorded ? 'payment_already_recorded' : 'payment_recorded',
          invoiceId,
        };
      }
      // Invoice already paid another way / void / amount mismatch: the money
      // is real but cannot be applied automatically. Ack (200) so Stripe
      // stops retrying; the achStatus + lastPaymentError leave the trail for
      // a human to reconcile. Never force-apply.
      await setInvoiceAchState(
        db, projectId, invoiceId, 'succeeded', paymentIntentId,
        `Succeeded ACH could not be applied: ${outcome.error}`,
      );
      return { handled: true, action: `payment_unapplied_${outcome.code}`, invoiceId };
    }
    case 'payment_intent.processing': {
      await setInvoiceAchState(db, projectId, invoiceId, 'processing', paymentIntentId);
      return { handled: true, action: 'ach_processing', invoiceId };
    }
    case 'payment_intent.payment_failed': {
      const message =
        pi.last_payment_error?.message || 'ACH payment failed';
      await setInvoiceAchState(db, projectId, invoiceId, 'failed', paymentIntentId, message);
      return { handled: true, action: 'ach_failed', invoiceId };
    }
    case 'payment_intent.canceled': {
      await setInvoiceAchState(db, projectId, invoiceId, 'canceled', paymentIntentId);
      return { handled: true, action: 'ach_canceled', invoiceId };
    }
    default:
      return { handled: false, action: 'ignored_event_type', invoiceId };
  }
}
