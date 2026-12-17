/** Draw → client invoice → payment core + Stripe ACH scaffold. */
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

import {
  deriveEffectiveStatus,
  dollarsToCents,
  ensureClientInvoiceForDraw,
  invoiceIdForDraw,
  markClientInvoiceSent,
  recordInvoicePayment,
  setInvoiceAchState,
  voidClientInvoice,
} from '../clientInvoice';
import {
  achIdempotencyKey,
  createAchPaymentIntent,
  getStripeAchConfig,
  handleStripeWebhookEvent,
  verifyStripeWebhook,
} from '../stripeAch';

// ── In-memory Firestore fake (path-keyed store, like voidExpenseDraw.test) ──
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
  totalDrawDollars: 257646.82,
  dueDate: '2026-12-16',
};

describe('money + status derivation', () => {
  test('dollarsToCents rounds to integer cents', () => {
    expect(dollarsToCents(257646.82)).toBe(25764682);
    expect(dollarsToCents(0.005)).toBe(1);
    expect(dollarsToCents(NaN as any)).toBe(0);
  });

  test('overdue is derived only for collectible unpaid invoices past due', () => {
    const base = { balanceCents: 100, dueDate: '2026-12-16' };
    expect(deriveEffectiveStatus({ ...base, status: 'sent' }, '2026-12-17')).toBe('overdue');
    expect(deriveEffectiveStatus({ ...base, status: 'sent' }, '2026-12-16')).toBe('sent');
    expect(deriveEffectiveStatus({ ...base, status: 'partially_paid' }, '2027-01-01')).toBe('overdue');
    expect(deriveEffectiveStatus({ ...base, status: 'paid', balanceCents: 0 }, '2027-01-01')).toBe('paid');
    expect(deriveEffectiveStatus({ ...base, status: 'void' }, '2027-01-01')).toBe('void');
    expect(deriveEffectiveStatus({ status: 'sent', balanceCents: 100, dueDate: null }, '2027-01-01')).toBe('sent');
  });
});

describe('ensureClientInvoiceForDraw', () => {
  test('creates sent invoice in cents from a submitted draw', async () => {
    const db = makeDb();
    const out = await ensureClientInvoiceForDraw(db, { ...DRAW, emailSent: true });
    expect(out.created).toBe(true);
    expect(out.invoiceId).toBe(invoiceIdForDraw(DRAW.drawPeriodId));
    expect(out.invoice).toMatchObject({
      status: 'sent',
      amountDueCents: 25764682,
      amountPaidCents: 0,
      balanceCents: 25764682,
      drawNumber: 8,
    });
  });

  test('re-submit/retry is idempotent and never overwrites amount due', async () => {
    const db = makeDb();
    await ensureClientInvoiceForDraw(db, { ...DRAW, emailSent: true });
    const again = await ensureClientInvoiceForDraw(db, {
      ...DRAW, totalDrawDollars: 999999, emailSent: false,
    });
    expect(again.created).toBe(false);
    expect(again.amountConflict).toBe(true);
    expect(again.invoice.amountDueCents).toBe(25764682);
    expect(again.invoice.status).toBe('sent');
    const invoices = Array.from(db.store.keys()).filter((p: string) => p.includes('/clientInvoices/'));
    expect(invoices).toHaveLength(1);
  });

  test('backfill of an already-paid legacy draw opens paid/partially_paid', async () => {
    const db = makeDb();
    const full = await ensureClientInvoiceForDraw(db, {
      ...DRAW, alreadyPaidDollars: DRAW.totalDrawDollars,
    });
    expect(full.invoice).toMatchObject({ status: 'paid', balanceCents: 0 });

    const db2 = makeDb();
    const partial = await ensureClientInvoiceForDraw(db2, {
      ...DRAW, alreadyPaidDollars: 100000,
    });
    expect(partial.invoice).toMatchObject({
      status: 'partially_paid',
      amountPaidCents: 10000000,
      balanceCents: 15764682,
    });
  });
});

describe('recordInvoicePayment', () => {
  async function seededDb() {
    const db = makeDb();
    await ensureClientInvoiceForDraw(db, { ...DRAW, emailSent: true });
    return db;
  }
  const invId = invoiceIdForDraw(DRAW.drawPeriodId);

  test('partial then full payment walks partially_paid → paid', async () => {
    const db = await seededDb();
    const p1 = await recordInvoicePayment(db, 'p1', invId, {
      paymentId: 'manual-k1', amountCents: 10000000, source: 'manual',
    });
    expect(p1.ok && p1.invoice.status).toBe('partially_paid');
    expect(p1.ok && p1.invoice.balanceCents).toBe(15764682);
    const p2 = await recordInvoicePayment(db, 'p1', invId, {
      paymentId: 'manual-k2', amountCents: 15764682, source: 'manual',
    });
    expect(p2.ok && p2.invoice.status).toBe('paid');
    expect(p2.ok && p2.invoice.balanceCents).toBe(0);
  });

  test('same paymentId never double-counts (webhook retry / double click)', async () => {
    const db = await seededDb();
    await recordInvoicePayment(db, 'p1', invId, {
      paymentId: 'pi_123', amountCents: 500000, source: 'stripe_ach',
    });
    const retry = await recordInvoicePayment(db, 'p1', invId, {
      paymentId: 'pi_123', amountCents: 500000, source: 'stripe_ach',
    });
    expect(retry.ok && retry.alreadyRecorded).toBe(true);
    expect(retry.ok && retry.invoice.amountPaidCents).toBe(500000);
  });

  test('overpayment, paid, void, and invalid amounts are rejected', async () => {
    const db = await seededDb();
    const over = await recordInvoicePayment(db, 'p1', invId, {
      paymentId: 'x1', amountCents: 25764683, source: 'manual',
    });
    expect(over).toMatchObject({ ok: false, code: 'overpayment' });
    const bad = await recordInvoicePayment(db, 'p1', invId, {
      paymentId: 'x2', amountCents: 0, source: 'manual',
    });
    expect(bad).toMatchObject({ ok: false, code: 'invalid_amount' });
    const missing = await recordInvoicePayment(db, 'p1', 'inv-nope', {
      paymentId: 'x3', amountCents: 1, source: 'manual',
    });
    expect(missing).toMatchObject({ ok: false, code: 'not_found' });

    await recordInvoicePayment(db, 'p1', invId, {
      paymentId: 'full', amountCents: 25764682, source: 'manual',
    });
    const afterPaid = await recordInvoicePayment(db, 'p1', invId, {
      paymentId: 'x4', amountCents: 1, source: 'manual',
    });
    expect(afterPaid).toMatchObject({ ok: false, code: 'already_paid' });
  });

  test('void only before money lands; void invoice rejects payment', async () => {
    const db = await seededDb();
    const v = await voidClientInvoice(db, 'p1', invId);
    expect(v.ok && v.invoice.status).toBe('void');
    const pay = await recordInvoicePayment(db, 'p1', invId, {
      paymentId: 'x1', amountCents: 100, source: 'manual',
    });
    expect(pay).toMatchObject({ ok: false, code: 'void' });

    const db2 = await seededDb();
    await recordInvoicePayment(db2, 'p1', invId, {
      paymentId: 'p', amountCents: 100, source: 'manual',
    });
    const v2 = await voidClientInvoice(db2, 'p1', invId);
    expect(v2).toMatchObject({ ok: false, code: 'has_payments' });
  });

  test('mark-sent is idempotent and never un-sends a paid invoice', async () => {
    const db = makeDb();
    await ensureClientInvoiceForDraw(db, { ...DRAW, emailSent: false });
    const sent = await markClientInvoiceSent(db, 'p1', invId);
    expect(sent.ok && sent.invoice.status).toBe('sent');
    await recordInvoicePayment(db, 'p1', invId, {
      paymentId: 'full', amountCents: 25764682, source: 'manual',
    });
    const again = await markClientInvoiceSent(db, 'p1', invId);
    expect(again.ok && again.invoice.status).toBe('paid');
  });
});

describe('Stripe ACH config gate', () => {
  test('disabled with named missing config until flag + all keys exist', () => {
    expect(getStripeAchConfig({}).enabled).toBe(false);
    expect(getStripeAchConfig({}).missing).toEqual([
      'STRIPE_ACH_ENABLED', 'STRIPE_SECRET_KEY',
      'STRIPE_PUBLISHABLE_KEY', 'STRIPE_WEBHOOK_SECRET',
    ]);
    const partial = getStripeAchConfig({
      STRIPE_ACH_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_x',
    });
    expect(partial.enabled).toBe(false);
    expect(partial.missing).toEqual(['STRIPE_PUBLISHABLE_KEY', 'STRIPE_WEBHOOK_SECRET']);
    const full = getStripeAchConfig({
      STRIPE_ACH_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_x',
      STRIPE_PUBLISHABLE_KEY: 'pk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x',
    });
    expect(full.enabled).toBe(true);
  });

  test('createAchPaymentIntent refuses when unconfigured, derives amount from balance', async () => {
    const invoice: any = {
      id: 'inv-p1-2026-12-A', projectId: 'p1', drawPeriodId: 'p1-2026-12-A',
      drawNumber: 8, balanceCents: 15764682, currency: 'usd', achAttempt: 0,
    };
    await expect(
      createAchPaymentIntent({ config: getStripeAchConfig({}), invoice }),
    ).rejects.toMatchObject({ code: 'stripe_ach_not_configured' });

    const config = getStripeAchConfig({
      STRIPE_ACH_ENABLED: 'true', STRIPE_SECRET_KEY: 'sk_test_x',
      STRIPE_PUBLISHABLE_KEY: 'pk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x',
    });
    let seen: any = null;
    const fetchImpl = async (url: string, init: any) => {
      seen = { url, init };
      return {
        ok: true, status: 200,
        json: async () => ({ id: 'pi_1', client_secret: 'pi_1_secret', status: 'requires_payment_method' }),
      };
    };
    const out = await createAchPaymentIntent({ config, invoice, fetchImpl });
    expect(out).toMatchObject({ paymentIntentId: 'pi_1', amountCents: 15764682 });
    const form = new URLSearchParams(seen.init.body);
    expect(form.get('amount')).toBe('15764682');
    expect(form.get('payment_method_types[]')).toBe('us_bank_account');
    expect(form.get('metadata[invoiceId]')).toBe('inv-p1-2026-12-A');
    expect(seen.init.headers['Idempotency-Key']).toBe(
      achIdempotencyKey('inv-p1-2026-12-A', 15764682),
    );
  });
});

describe('Stripe webhook verification + handling', () => {
  const secret = 'whsec_test';
  function signed(payload: string, t: number) {
    const sig = crypto.createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
    return `t=${t},v1=${sig}`;
  }

  test('absent secret rejects; bad signature and stale timestamps reject', () => {
    const payload = JSON.stringify({ type: 'payment_intent.succeeded' });
    const t = 1_800_000_000;
    expect(verifyStripeWebhook(payload, signed(payload, t), null, t))
      .toMatchObject({ ok: false, code: 'not_configured' });
    expect(verifyStripeWebhook(payload, 't=1800000000,v1=deadbeef', secret, t))
      .toMatchObject({ ok: false, code: 'bad_signature' });
    expect(verifyStripeWebhook(payload, signed(payload, t), secret, t + 3600))
      .toMatchObject({ ok: false, code: 'stale' });
    const ok = verifyStripeWebhook(payload, signed(payload, t), secret, t);
    expect(ok.ok && ok.event.type).toBe('payment_intent.succeeded');
  });

  test('processing does not pay; succeeded pays exactly once across redelivery', async () => {
    const db = makeDb();
    const ensured = await ensureClientInvoiceForDraw(db, { ...DRAW, emailSent: true });
    const pi = {
      id: 'pi_ach_1', amount: 25764682, amount_received: 25764682,
      metadata: { projectId: 'p1', invoiceId: ensured.invoiceId, drawPeriodId: DRAW.drawPeriodId },
    };
    const proc = await handleStripeWebhookEvent(db, {
      type: 'payment_intent.processing', data: { object: pi },
    });
    expect(proc.action).toBe('ach_processing');
    let stored = db.store.get(`projects/p1/clientInvoices/${ensured.invoiceId}`);
    expect(stored).toMatchObject({ status: 'sent', amountPaidCents: 0, achStatus: 'processing' });

    const done = await handleStripeWebhookEvent(db, {
      type: 'payment_intent.succeeded', data: { object: pi },
    });
    expect(done.action).toBe('payment_recorded');
    const redelivered = await handleStripeWebhookEvent(db, {
      type: 'payment_intent.succeeded', data: { object: pi },
    });
    expect(redelivered.action).toBe('payment_already_recorded');
    stored = db.store.get(`projects/p1/clientInvoices/${ensured.invoiceId}`);
    expect(stored).toMatchObject({
      status: 'paid', amountPaidCents: 25764682, balanceCents: 0, achStatus: 'succeeded',
    });
  });

  test('failed ACH records error, moves no money; foreign events ignored', async () => {
    const db = makeDb();
    const ensured = await ensureClientInvoiceForDraw(db, { ...DRAW, emailSent: true });
    const failed = await handleStripeWebhookEvent(db, {
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: 'pi_bad', amount: 25764682,
          last_payment_error: { message: 'Insufficient funds' },
          metadata: { projectId: 'p1', invoiceId: ensured.invoiceId },
        },
      },
    });
    expect(failed.action).toBe('ach_failed');
    const stored = db.store.get(`projects/p1/clientInvoices/${ensured.invoiceId}`);
    expect(stored).toMatchObject({
      status: 'sent', amountPaidCents: 0, achStatus: 'failed',
      lastPaymentError: 'Insufficient funds',
    });
    const foreign = await handleStripeWebhookEvent(db, {
      type: 'charge.refunded', data: { object: { id: 'ch_1' } },
    });
    expect(foreign.handled).toBe(false);
  });
});

describe('review fixes: mismatch, ach state ordering, attempt keys', () => {
  const invId = invoiceIdForDraw(DRAW.drawPeriodId);

  test('same paymentId with a different amount is rejected, not deduped', async () => {
    const db = makeDb();
    await ensureClientInvoiceForDraw(db, { ...DRAW, emailSent: true });
    await recordInvoicePayment(db, 'p1', invId, {
      paymentId: 'manual-k1', amountCents: 1000, source: 'manual',
    });
    const mismatch = await recordInvoicePayment(db, 'p1', invId, {
      paymentId: 'manual-k1', amountCents: 2000, source: 'manual',
    });
    expect(mismatch).toMatchObject({ ok: false, code: 'amount_mismatch' });
  });

  test('late processing/failed never downgrades succeeded; failure bumps attempt', async () => {
    const db = makeDb();
    await ensureClientInvoiceForDraw(db, { ...DRAW, emailSent: true });
    await setInvoiceAchState(db, 'p1', invId, 'failed', 'pi_1', 'nsf');
    let stored = db.store.get(`projects/p1/clientInvoices/${invId}`);
    expect(stored).toMatchObject({ achStatus: 'failed', achAttempt: 1 });
    expect(achIdempotencyKey(invId, 100, stored.achAttempt)).not.toBe(
      achIdempotencyKey(invId, 100, 0),
    );
    await setInvoiceAchState(db, 'p1', invId, 'succeeded', 'pi_2');
    await setInvoiceAchState(db, 'p1', invId, 'processing', 'pi_2');
    stored = db.store.get(`projects/p1/clientInvoices/${invId}`);
    expect(stored.achStatus).toBe('succeeded');
  });
});
