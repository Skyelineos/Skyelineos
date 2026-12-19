/**
 * Stripe ACH live-ready gates: key format/mode validation, value-free staff
 * checklist, webhook signature edge cases, livemode guard, and idempotent
 * settlement under redelivery. No real keys, no network, no money.
 */
import { describe, test, expect, jest } from '@jest/globals';
import * as crypto from 'crypto';

jest.mock('firebase-admin', () => ({
  firestore: {
    FieldValue: {
      serverTimestamp: () => 'TS',
      arrayUnion: (v: any) => ({ __arrayUnion: v }),
    },
    Timestamp: { now: () => 'NOW' },
  },
}));

import { ensureClientInvoiceForDraw } from '../clientInvoice';
import {
  getStripeAchConfig,
  handleStripeWebhookEvent,
  stripeAchChecklist,
  verifyStripeWebhook,
} from '../stripeAch';

// Minimal in-memory Firestore fake (same shape as paymentsCore.test).
function makeDb(seed: Record<string, any> = {}) {
  const store = new Map(Object.entries(seed));
  const docRef = (path: string): any => ({
    id: path.split('/').pop(),
    get: async () => ({
      id: path.split('/').pop(),
      exists: store.has(path),
      data: () => store.get(path),
      ref: docRef(path),
    }),
    create: async (data: any) => {
      if (store.has(path)) throw new Error('already exists');
      store.set(path, data);
    },
    update: async (data: any) => store.set(path, { ...store.get(path), ...data }),
    set: async (data: any) => store.set(path, data),
    collection: (n: string) => colRef(`${path}/${n}`),
  });
  const colRef = (path: string): any => ({
    doc: (id: string) => docRef(`${path}/${id}`),
    get: async () => {
      const docs = Array.from(store.entries())
        .filter(([p]) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes('/'))
        .map(([p, d]) => ({ id: p.split('/').pop(), exists: true, data: () => d, ref: docRef(p) }));
      return { docs, empty: docs.length === 0, size: docs.length };
    },
  });
  return {
    store,
    collection: (n: string) => colRef(n),
    runTransaction: async (fn: any) =>
      fn({
        get: async (ref: any) => ref.get(),
        create: async (ref: any, data: any) => ref.create(data),
        update: async (ref: any, data: any) => ref.update(data),
      }),
  } as any;
}

const DRAW = {
  projectId: 'p1',
  projectName: 'Gardanier',
  drawPeriodId: 'p1-2026-12-A',
  drawNumber: 8,
  periodLabel: 'December 1–15, 2026',
  totalDrawDollars: 1000,
  dueDate: '2026-12-16',
};

const TEST_ENV = {
  STRIPE_ACH_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_SECRETVALUE',
  STRIPE_PUBLISHABLE_KEY: 'pk_test_PUBLICVALUE',
  STRIPE_WEBHOOK_SECRET: 'whsec_WEBHOOKVALUE',
};

describe('config gates: format + mode (fail closed)', () => {
  test('valid test and live configs enable with the right mode', () => {
    expect(getStripeAchConfig(TEST_ENV)).toMatchObject({
      enabled: true, mode: 'test', missing: [], problems: [],
    });
    expect(getStripeAchConfig({
      ...TEST_ENV,
      STRIPE_SECRET_KEY: 'sk_live_x',
      STRIPE_PUBLISHABLE_KEY: 'pk_live_x',
    })).toMatchObject({ enabled: true, mode: 'live' });
    // Restricted keys are a legitimate secret-slot value.
    expect(getStripeAchConfig({ ...TEST_ENV, STRIPE_SECRET_KEY: 'rk_test_x' }).enabled)
      .toBe(true);
  });

  test('flag must be exactly "true" — anything else is off', () => {
    for (const flag of ['TRUE', 'True', '1', 'yes', ' truex', '']) {
      expect(getStripeAchConfig({ ...TEST_ENV, STRIPE_ACH_ENABLED: flag }).enabled)
        .toBe(false);
    }
  });

  test('publishable key pasted into the secret slot disables ACH', () => {
    const cfg = getStripeAchConfig({ ...TEST_ENV, STRIPE_SECRET_KEY: 'pk_test_x' });
    expect(cfg.enabled).toBe(false);
    expect(cfg.problems.join(' ')).toContain('STRIPE_SECRET_KEY');
    expect(cfg.problems.join(' ')).not.toContain('pk_test_x');
  });

  test('secret key in the publishable slot disables ACH', () => {
    const cfg = getStripeAchConfig({ ...TEST_ENV, STRIPE_PUBLISHABLE_KEY: 'sk_test_x' });
    expect(cfg.enabled).toBe(false);
    expect(cfg.problems.join(' ')).toContain('STRIPE_PUBLISHABLE_KEY');
  });

  test('test/live mode mismatch disables ACH in both directions', () => {
    const a = getStripeAchConfig({ ...TEST_ENV, STRIPE_PUBLISHABLE_KEY: 'pk_live_x' });
    expect(a).toMatchObject({ enabled: false, mode: null });
    expect(a.problems.join(' ')).toContain('mode mismatch');
    const b = getStripeAchConfig({
      ...TEST_ENV, STRIPE_SECRET_KEY: 'sk_live_x',
    });
    expect(b).toMatchObject({ enabled: false, mode: null });
  });

  test('webhook secret without whsec_ prefix disables ACH', () => {
    const cfg = getStripeAchConfig({ ...TEST_ENV, STRIPE_WEBHOOK_SECRET: 'sk_test_x' });
    expect(cfg.enabled).toBe(false);
    expect(cfg.problems.join(' ')).toContain('STRIPE_WEBHOOK_SECRET');
  });
});

describe('staff checklist (value-free by construction)', () => {
  test('empty env: everything server-checked fails, manual items stay null', () => {
    const list = stripeAchChecklist({});
    expect(list.enabled).toBe(false);
    expect(list.mode).toBeNull();
    const byId = Object.fromEntries(list.items.map((i) => [i.id, i.ok]));
    expect(byId).toMatchObject({
      secret_key: false,
      publishable_key: false,
      webhook_secret: false,
      mode_match: false,
      feature_flag: false,
      stripe_account: null,
      webhook_endpoint: null,
      ach_limits: null,
      bank_collection_ui: false,
    });
  });

  test('full test config: server items pass, manual items are never auto-claimed', () => {
    const list = stripeAchChecklist(TEST_ENV);
    expect(list).toMatchObject({ enabled: true, mode: 'test', missing: [], problems: [] });
    const manual = list.items.filter((i) => i.ok === null).map((i) => i.id);
    expect(manual).toEqual(['stripe_account', 'webhook_endpoint', 'ach_limits']);
  });

  test('checklist JSON never contains a secret value', () => {
    const json = JSON.stringify(stripeAchChecklist(TEST_ENV));
    expect(json).not.toContain('SECRETVALUE');
    expect(json).not.toContain('WEBHOOKVALUE');
    expect(json).not.toContain('PUBLICVALUE');
  });
});

describe('webhook signature edge cases', () => {
  const secret = 'whsec_test';
  const t = 1_800_000_000;
  const payload = JSON.stringify({ type: 'payment_intent.succeeded', livemode: false });
  const sign = (body: string, ts: number, key = secret) =>
    crypto.createHmac('sha256', key).update(`${ts}.${body}`).digest('hex');

  test('secret rotation: any matching v1 among several passes', () => {
    const header = `t=${t},v1=${'0'.repeat(64)},v1=${sign(payload, t)}`;
    expect(verifyStripeWebhook(payload, header, secret, t).ok).toBe(true);
  });

  test('v0-only header, missing header, and tampered body all reject', () => {
    expect(verifyStripeWebhook(payload, `t=${t},v0=${sign(payload, t)}`, secret, t))
      .toMatchObject({ ok: false, code: 'bad_signature' });
    expect(verifyStripeWebhook(payload, undefined, secret, t))
      .toMatchObject({ ok: false, code: 'bad_signature' });
    const tampered = payload.replace('succeeded', 'processing');
    expect(verifyStripeWebhook(tampered, `t=${t},v1=${sign(payload, t)}`, secret, t))
      .toMatchObject({ ok: false, code: 'bad_signature' });
  });

  test('wrong secret and future timestamps outside tolerance reject', () => {
    expect(verifyStripeWebhook(payload, `t=${t},v1=${sign(payload, t, 'whsec_other')}`, secret, t))
      .toMatchObject({ ok: false, code: 'bad_signature' });
    expect(verifyStripeWebhook(payload, `t=${t + 3600},v1=${sign(payload, t + 3600)}`, secret, t))
      .toMatchObject({ ok: false, code: 'stale' });
  });

  test('signed non-JSON body rejects as bad_payload, never throws', () => {
    const body = 'not json';
    expect(verifyStripeWebhook(body, `t=${t},v1=${sign(body, t)}`, secret, t))
      .toMatchObject({ ok: false, code: 'bad_payload' });
  });
});

describe('webhook handling: livemode guard + idempotency', () => {
  async function seeded() {
    const db = makeDb();
    const ensured = await ensureClientInvoiceForDraw(db, { ...DRAW, emailSent: true });
    const pi = {
      id: 'pi_ach_1', amount: 100000, amount_received: 100000,
      metadata: { projectId: 'p1', invoiceId: ensured.invoiceId },
    };
    return { db, ensured, pi };
  }

  test('test-mode event cannot settle a live-configured invoice (and vice versa)', async () => {
    const { db, ensured, pi } = await seeded();
    const testEvent = { type: 'payment_intent.succeeded', livemode: false, data: { object: pi } };
    const out = await handleStripeWebhookEvent(db, testEvent, { expectedLivemode: true });
    expect(out).toMatchObject({ handled: false, action: 'ignored_livemode_mismatch' });
    const stored = db.store.get(`projects/p1/clientInvoices/${ensured.invoiceId}`);
    expect(stored).toMatchObject({ status: 'sent', amountPaidCents: 0 });

    const liveEvent = { ...testEvent, livemode: true };
    const out2 = await handleStripeWebhookEvent(db, liveEvent, { expectedLivemode: false });
    expect(out2.action).toBe('ignored_livemode_mismatch');
  });

  test('matching mode settles; triple redelivery records exactly once', async () => {
    const { db, ensured, pi } = await seeded();
    const event = { type: 'payment_intent.succeeded', livemode: false, data: { object: pi } };
    const actions: string[] = [];
    for (let i = 0; i < 3; i++) {
      actions.push(
        (await handleStripeWebhookEvent(db, event, { expectedLivemode: false })).action,
      );
    }
    expect(actions).toEqual([
      'payment_recorded', 'payment_already_recorded', 'payment_already_recorded',
    ]);
    const stored = db.store.get(`projects/p1/clientInvoices/${ensured.invoiceId}`);
    expect(stored).toMatchObject({ status: 'paid', amountPaidCents: 100000, balanceCents: 0 });
  });

  test('unknown mode (keys removed, secret kept) still records settlement', async () => {
    const { db, pi } = await seeded();
    const event = { type: 'payment_intent.succeeded', livemode: true, data: { object: pi } };
    const out = await handleStripeWebhookEvent(db, event, { expectedLivemode: null });
    expect(out.action).toBe('payment_recorded');
  });

  test('test-mode settlement is tagged stripe_ach_test in the payment record', async () => {
    const { db, ensured, pi } = await seeded();
    await handleStripeWebhookEvent(db, {
      type: 'payment_intent.succeeded', livemode: false, data: { object: pi },
    }, { expectedLivemode: false });
    const pay = db.store.get(
      `projects/p1/clientInvoices/${ensured.invoiceId}/payments/pi_ach_1`,
    );
    expect(pay).toMatchObject({ source: 'stripe_ach_test', amountCents: 100000 });
  });

  test('metadata mode tag mismatch is ignored even without livemode field', async () => {
    const { db, ensured, pi } = await seeded();
    const out = await handleStripeWebhookEvent(db, {
      type: 'payment_intent.succeeded',
      data: { object: { ...pi, metadata: { ...pi.metadata, mode: 'test' } } },
    }, { expectedLivemode: true });
    expect(out.action).toBe('ignored_livemode_mismatch');
    const stored = db.store.get(`projects/p1/clientInvoices/${ensured.invoiceId}`);
    expect(stored.amountPaidCents).toBe(0);
  });

  test('flag off but keys present: mode still known, settlement still records (rollback)', async () => {
    // Rollback claim in docs/STRIPE_ACH_GO_LIVE.md: flipping
    // STRIPE_ACH_ENABLED off stops new debits but in-flight settlements
    // still record. Mode derives from keys, not the flag.
    const cfg = getStripeAchConfig({
      ...TEST_ENV,
      STRIPE_ACH_ENABLED: 'false',
      STRIPE_SECRET_KEY: 'sk_live_x',
      STRIPE_PUBLISHABLE_KEY: 'pk_live_x',
    });
    expect(cfg).toMatchObject({ enabled: false, mode: 'live' });
    const { db, pi } = await seeded();
    const out = await handleStripeWebhookEvent(db, {
      type: 'payment_intent.succeeded', livemode: true, data: { object: pi },
    }, { expectedLivemode: cfg.mode === 'live' });
    expect(out.action).toBe('payment_recorded');
  });

  test('late failed/processing after succeeded never un-pays the invoice', async () => {
    const { db, ensured, pi } = await seeded();
    await handleStripeWebhookEvent(db, {
      type: 'payment_intent.succeeded', livemode: false, data: { object: pi },
    });
    await handleStripeWebhookEvent(db, {
      type: 'payment_intent.payment_failed', livemode: false,
      data: { object: { ...pi, last_payment_error: { message: 'late return' } } },
    });
    const stored = db.store.get(`projects/p1/clientInvoices/${ensured.invoiceId}`);
    expect(stored).toMatchObject({ status: 'paid', achStatus: 'succeeded', amountPaidCents: 100000 });
  });
  test('dispute recorded once, needs reconciliation, invoice untouched', async () => {
    const { db, ensured, pi } = await seeded();
    await handleStripeWebhookEvent(db, { type: 'payment_intent.succeeded', livemode: false, data: { object: pi } });
    const evt = { id: 'evt_dispute_1', type: 'charge.dispute.created', livemode: false,
      data: { object: { id: 'dp_1', payment_intent: pi.id, charge: 'ch_1', amount: 100000, reason: 'fraudulent', status: 'needs_response' } } };
    const out = await handleStripeWebhookEvent(db, evt);
    expect(out.action).toBe('dispute_recorded_needs_reconciliation');
    const again = await handleStripeWebhookEvent(db, evt);
    expect(again.action).toBe('dispute_already_recorded');
    expect(db.store.get('stripeDisputes/evt_dispute_1')).toMatchObject({ needsReconciliation: true, amountCents: 100000 });
    const stored = db.store.get(`projects/p1/clientInvoices/${ensured.invoiceId}`);
    expect(stored).toMatchObject({ status: 'paid', achStatus: 'succeeded' });
  });
});
