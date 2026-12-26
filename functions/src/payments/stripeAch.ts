// Stripe ACH (us_bank_account) — live-ready scaffold, DISABLED by default.
//
// Nothing here can move money until ALL of these exist in Secret Manager /
// env (values never in the repo, never typed into the app UI — see
// docs/STRIPE_ACH_GO_LIVE.md for Tyler's exact go-live steps):
//   STRIPE_ACH_ENABLED      feature flag, must be exactly "true"
//   STRIPE_SECRET_KEY       server key (sk_test_/sk_live_/rk_…) — server only
//   STRIPE_PUBLISHABLE_KEY  browser key (pk_test_/pk_live_…) for Stripe.js
//   STRIPE_WEBHOOK_SECRET   webhook signing secret (whsec_…)
//
// With any of them absent OR malformed OR mode-mismatched (test secret key
// with a live publishable key, etc.), payment-intent creation returns a
// clear 503 config error (route layer) and the webhook rejects — there is
// no fallback path that "kind of works" without configuration. A staff-only
// checklist (GET /api/stripe/ach/checklist, Settings → Integrations) shows
// which items pass; it reports names/status only, never values.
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

export type StripeMode = 'test' | 'live';

export interface StripeAchConfig {
  enabled: boolean;
  /** Names of missing config (never values) for the 503 body. */
  missing: string[];
  /**
   * Human-readable config problems (names/formats only, never values):
   * malformed key prefixes, test/live mode mismatch. Any problem disables
   * ACH exactly like a missing value — a pk_ pasted into the secret slot or
   * a test/live mix must fail closed, not half-work against real money.
   */
  problems: string[];
  /** 'test' | 'live' once secret + publishable keys agree; else null. */
  mode: StripeMode | null;
  secretKey: string | null;
  publishableKey: string | null;
  webhookSecret: string | null;
}

/** Mode encoded in a Stripe key prefix, or null if the prefix is wrong. */
function keyMode(value: string | null, prefixes: string[]): StripeMode | null {
  if (!value) return null;
  for (const mode of ['test', 'live'] as StripeMode[]) {
    if (prefixes.some((p) => value.startsWith(`${p}_${mode}_`))) return mode;
  }
  return null;
}

export function getStripeAchConfig(
  env: Record<string, string | undefined> = process.env,
): StripeAchConfig {
  const flag = String(env.STRIPE_ACH_ENABLED || '').trim() === 'true';
  const secretKey = String(env.STRIPE_SECRET_KEY || '').trim() || null;
  const publishableKey = String(env.STRIPE_PUBLISHABLE_KEY || '').trim() || null;
  const webhookSecret = String(env.STRIPE_WEBHOOK_SECRET || '').trim() || null;
  const missing: string[] = [];
  const problems: string[] = [];
  if (!flag) missing.push('STRIPE_ACH_ENABLED');
  if (!secretKey) missing.push('STRIPE_SECRET_KEY');
  if (!publishableKey) missing.push('STRIPE_PUBLISHABLE_KEY');
  if (!webhookSecret) missing.push('STRIPE_WEBHOOK_SECRET');

  // Format gates. Restricted keys (rk_…) are accepted for the secret slot:
  // Stripe recommends them, scoped to PaymentIntents write. A publishable
  // key in the secret slot (or vice versa) is the classic paste error and
  // must disable, not send a public key as a Bearer credential.
  const secretMode = keyMode(secretKey, ['sk', 'rk']);
  if (secretKey && !secretMode) {
    problems.push(
      'STRIPE_SECRET_KEY is set but is not an sk_test_/sk_live_/rk_test_/rk_live_ key',
    );
  }
  const publishableMode = keyMode(publishableKey, ['pk']);
  if (publishableKey && !publishableMode) {
    problems.push(
      'STRIPE_PUBLISHABLE_KEY is set but is not a pk_test_/pk_live_ key',
    );
  }
  if (webhookSecret && !webhookSecret.startsWith('whsec_')) {
    problems.push('STRIPE_WEBHOOK_SECRET is set but does not start with whsec_');
  }
  let mode: StripeMode | null = null;
  if (secretMode && publishableMode) {
    if (secretMode !== publishableMode) {
      problems.push(
        `Stripe key mode mismatch: secret key is ${secretMode} mode but ` +
          `publishable key is ${publishableMode} mode`,
      );
    } else {
      mode = secretMode;
    }
  }
  return {
    enabled: missing.length === 0 && problems.length === 0,
    missing,
    problems,
    mode,
    secretKey,
    publishableKey,
    webhookSecret,
  };
}

// ── Staff config checklist (names/status only — never values) ──────────────

export interface StripeChecklistItem {
  id: string;
  label: string;
  /** true = verified from server config; false = failing; null = manual
   *  step only Tyler/Stripe dashboard can confirm (never auto-claimed). */
  ok: boolean | null;
  detail: string;
}

export interface StripeAchChecklist {
  enabled: boolean;
  mode: StripeMode | null;
  missing: string[];
  problems: string[];
  items: StripeChecklistItem[];
}

/**
 * The go-live checklist behind GET /api/stripe/ach/checklist (admin/gc
 * only). Pure + value-free by construction: it reads presence/format/mode
 * from the config, so a secret value cannot leak into the response even if
 * a caller serializes the whole object. Manual items stay ok:null — the
 * server cannot see Tyler's Stripe dashboard, so it must not claim them.
 */
export function stripeAchChecklist(
  env: Record<string, string | undefined> = process.env,
): StripeAchChecklist {
  const config = getStripeAchConfig(env);
  const has = (name: string) => !config.missing.includes(name);
  const problemFor = (name: string) =>
    config.problems.find((p) => p.startsWith(name));
  const keyItem = (
    id: string,
    name: string,
    label: string,
    okDetail: string,
  ): StripeChecklistItem => ({
    id,
    label,
    ok: has(name) && !problemFor(name),
    detail: !has(name)
      ? `${name} is not set in Secret Manager (or not bound to the api function).`
      : problemFor(name) || okDetail,
  });
  const items: StripeChecklistItem[] = [
    keyItem(
      'secret_key', 'STRIPE_SECRET_KEY', 'Secret key set (server only)',
      'Set and correctly formatted. Value is never shown here.',
    ),
    keyItem(
      'publishable_key', 'STRIPE_PUBLISHABLE_KEY', 'Publishable key set',
      'Set and correctly formatted.',
    ),
    keyItem(
      'webhook_secret', 'STRIPE_WEBHOOK_SECRET', 'Webhook signing secret set',
      'Set (whsec_…). Note: whsec_ values do not reveal test vs live — ' +
        'copy it from the same mode as the keys.',
    ),
    {
      id: 'mode_match',
      label: 'Test/live mode matches across keys',
      ok: config.mode !== null,
      detail:
        config.mode !== null
          ? `Both keys are ${config.mode} mode.` +
            (config.mode === 'live'
              ? ' LIVE mode: real bank accounts, real money.'
              : ' Test mode: no real money moves, BUT a test payment still marks its ' +
              'invoice paid in this database — staff testing on throwaway invoices only; ' +
              'homeowners cannot start bank payments in test mode.')
          : config.problems.find((p) => p.includes('mode mismatch')) ||
            'Cannot tell until both keys are set and correctly formatted.',
    },
    {
      id: 'feature_flag',
      label: 'STRIPE_ACH_ENABLED is exactly "true"',
      ok: has('STRIPE_ACH_ENABLED'),
      detail: has('STRIPE_ACH_ENABLED')
        ? 'Flag is on. Turn it off (any other value) to stop new ACH debits instantly.'
        : 'Flag is off — ACH is disabled by default. Flip it last, after every other item passes.',
    },
    {
      id: 'stripe_account',
      label: 'Stripe account activated + ACH (us_bank_account) enabled + payout bank account added',
      ok: null,
      detail: 'Manual: Stripe Dashboard → Settings → Payments. The server cannot verify this.',
    },
    {
      id: 'webhook_endpoint',
      label: 'Webhook endpoint registered in Stripe (POST /api/stripe/webhook, 4 payment_intent events)',
      ok: null,
      detail: 'Manual: Stripe Dashboard → Developers → Webhooks, in the same mode as the keys. ' +
        'Events: payment_intent.processing / .succeeded / .payment_failed / .canceled.',
    },
    {
      id: 'ach_limits',
      label: 'ACH debit limit covers a full draw',
      ok: null,
      detail: 'Manual: new Stripe accounts start with low ACH limits. Request an increase ' +
        'before the first real draw, or large debits will be declined.',
    },
    {
      id: 'bank_collection_ui',
      label: 'Homeowner bank-detail collection (Stripe Elements) built + test-mode verified',
      ok: false,
      detail: 'Not built yet: the portal can create a PaymentIntent but cannot collect bank ' +
        'details, so no homeowner can complete a payment today. This is the remaining build slice.',
    },
  ];
  return {
    enabled: config.enabled,
    mode: config.mode,
    missing: config.missing,
    problems: config.problems,
    items,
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
      problems: config.problems,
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
  // Tag the mode into the PaymentIntent so its webhook can be checked
  // against the mode configured when it settles (test PI must never
  // settle after the live flip, or vice versa).
  form.set('metadata[mode]', config.mode || '');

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
  opts: { expectedLivemode?: boolean | null } = {},
): Promise<WebhookHandleResult> {
  // Mode guard: when the configured keys say which mode we are in, an event
  // from the other mode (test event pointed at the live endpoint during
  // setup, or a stale test webhook after go-live) must never move a real
  // invoice balance. Ack + ignore so Stripe stops retrying. When mode is
  // unknown (keys removed but webhook secret kept so settlements still
  // record), the signing secret remains the only gate, as before.
  if (
    opts.expectedLivemode !== null &&
    opts.expectedLivemode !== undefined &&
    typeof event?.livemode === 'boolean' &&
    event.livemode !== opts.expectedLivemode
  ) {
    return { handled: false, action: 'ignored_livemode_mismatch' };
  }
  const type = String(event?.type || '');
  const pi = event?.data?.object || {};
  // Metadata mode tag (set at PI creation) must agree with the configured
  // mode when both are known — belt-and-suspenders with the livemode guard
  // for events whose livemode field is absent.
  const metaMode = String(pi?.metadata?.mode || '');
  if (
    (metaMode === 'test' || metaMode === 'live') &&
    opts.expectedLivemode !== null &&
    opts.expectedLivemode !== undefined &&
    (metaMode === 'live') !== opts.expectedLivemode
  ) {
    return { handled: false, action: 'ignored_livemode_mismatch' };
  }
  // Disputes / ACH returns: record-only. Never auto-unpay an invoice —
  // a human reconciles. Deduped by Stripe event id.
  if (type.startsWith('charge.dispute.') || type === 'charge.refunded') {
    const eventId = String(event?.id || '');
    if (!eventId) return { handled: false, action: 'ignored_no_event_id' };
    const ref = db.collection('stripeDisputes').doc(eventId);
    const existing = await ref.get();
    if (existing.exists) return { handled: true, action: 'dispute_already_recorded' };
    await ref.set({
      type,
      disputeId: String(pi?.id || ''),
      paymentIntentId: String(pi?.payment_intent || ''),
      chargeId: String(pi?.charge || pi?.id || ''),
      amountCents: Math.round(Number(pi?.amount) || 0),
      reason: String(pi?.reason || ''),
      status: String(pi?.status || ''),
      livemode: event?.livemode === true,
      needsReconciliation: true,
      recordedAt: new Date().toISOString(),
    });
    return { handled: true, action: 'dispute_recorded_needs_reconciliation' };
  }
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
        // Test-mode settlements are tagged in the permanent record so a
        // fake-money payment can never masquerade as a real one in audit.
        source:
          event?.livemode === false ||
          metaMode === 'test' ||
          opts.expectedLivemode === false
            ? 'stripe_ach_test'
            : 'stripe_ach',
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
