// Client-invoice + Stripe ACH routes.
//
// Authenticated (registered AFTER the /api authMiddleware gate in index.ts):
//   GET  /api/stripe/ach/checklist  (admin/gc ONLY: go-live config checklist,
//        names/status/mode only — never secret values; see stripeAch.ts)
//   GET  /api/projects/:projectId/client-invoices
//   GET  /api/projects/:projectId/client-invoices/ach/config
//        (probe for the portal pay button: { achEnabled, publishableKey }.
//         Never returns secret material or missing-config names.)
//   GET  /api/projects/:projectId/client-invoices/:invoiceId
//   POST /api/projects/:projectId/client-invoices/:invoiceId/record-payment  (finance)
//   POST /api/projects/:projectId/client-invoices/:invoiceId/mark-sent       (finance)
//   POST /api/projects/:projectId/client-invoices/:invoiceId/void            (finance)
//   POST /api/projects/:projectId/client-invoices/:invoiceId/ach/payment-intent
//        (project finance read: GC/admin + the owning homeowner paying their
//         own invoice. Amount derived from invoice balance — body amount, if
//         sent, is ignored. 503 while Stripe ACH is unconfigured.)
//
// Public (registered BEFORE the gate, signature is the auth):
//   POST /api/stripe/webhook
//
// Firestore has no clientInvoices rule, so direct client reads/writes are
// default-denied (same as drawPeriods) — everything goes through here.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { requireFinance, requireProjectFinanceRead } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';
import {
  centsToDollars,
  clientInvoiceRef,
  clientVisibleInvoice,
  markClientInvoiceSent,
  recordInvoicePayment,
  serializeClientInvoice,
  serializeClientInvoiceForClient,
  setInvoiceAchState,
  voidClientInvoice,
  type ClientInvoice,
} from './clientInvoice';
import {
  createAchPaymentIntent,
  getStripeAchConfig,
  handleStripeWebhookEvent,
  stripeAchChecklist,
  verifyStripeWebhook,
} from './stripeAch';

function params(req: any): { projectId: string; invoiceId: string } {
  return {
    projectId: String(req.params.projectId || '').trim(),
    invoiceId: String(req.params.invoiceId || '').trim(),
  };
}

/**
 * True unless the caller is positively GC/admin. requireRole stashes the
 * normalized role on req.userRole; fall back to the raw profile role so the
 * check still holds if middleware order ever changes. Fail CLOSED: only
 * admin/gc get the full record (draft/void, internal fields, missing-config
 * names); the homeowner — and any unexpected role value — gets the
 * allowlist DTO. Project scoping itself is requireProjectAccess's job — a
 * client only ever reaches handlers for a project they own.
 */
function isHomeowner(req: any): boolean {
  const role = String(req.userRole || req.userProfile?.role || '')
    .toLowerCase()
    .replace(/_/g, '');
  return role !== 'admin' && role !== 'gc';
}

/**
 * When an invoice reaches paid-in-full, mirror that onto its draw period:
 * submitted → paid with paidAmount = invoice total. Totals are never touched
 * and a reconciled draw is never mutated — this is the same transition the
 * existing mark-paid route performs, driven by the invoice instead.
 */
async function syncDrawPaidFromInvoice(
  db: admin.firestore.Firestore,
  projectId: string,
  invoice: any,
): Promise<void> {
  if (!invoice || invoice.status !== 'paid' || !invoice.drawPeriodId) return;
  const ref = db
    .collection('projects')
    .doc(projectId)
    .collection('drawPeriods')
    .doc(invoice.drawPeriodId);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const period = snap.data() as any;
    if (period.status !== 'submitted') return; // open/paid/reconciled: leave it
    tx.update(ref, {
      status: 'paid',
      paidAt: FieldValue.serverTimestamp(),
      paidAmount: centsToDollars(invoice.amountDueCents),
      updatedAt: FieldValue.serverTimestamp(),
    });
  });
}

export function registerPaymentRoutes(
  app: Express,
  db: admin.firestore.Firestore,
): void {
  // GET stripe/ach/checklist — STAFF ONLY (admin/gc, the finance roles).
  // PM/client/sub/designer get 403 from requireFinance; the homeowner-facing
  // ach/config probe below stays the only config surface they can reach,
  // and it reveals nothing but on/off. Response is names/status/mode only
  // (stripeAchChecklist is value-free by construction).
  app.get('/api/stripe/ach/checklist', requireFinance, (_req: any, res: any) => {
    res.json(stripeAchChecklist());
  });

  // GET list — GC/admin + owning homeowner.
  app.get(
    '/api/projects/:projectId/client-invoices',
    requireProjectFinanceRead,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId } = params(req);
        const snap = await db
          .collection('projects')
          .doc(projectId)
          .collection('clientInvoices')
          .orderBy('drawNumber', 'desc')
          .get();
        if (isHomeowner(req)) {
          res.json(
            snap.docs
              .filter((d) => clientVisibleInvoice(d.data()))
              .map((d) => serializeClientInvoiceForClient(d.id, d.data())),
          );
          return;
        }
        res.json(snap.docs.map((d) => serializeClientInvoice(d.id, d.data())));
      } catch (err: any) {
        console.error('[client-invoices/list] error:', err);
        res.status(500).json({ error: err.message || 'Failed to list client invoices' });
      }
    },
  );

  // GET ach/config — probe so the portal can render the pay button honestly
  // (disabled "bank pay coming soon" while ACH is unconfigured) without
  // creating a PaymentIntent just to find out. Same gate as the invoice
  // list: GC/admin + the owning homeowner, scoped to this project. Returns
  // only whether ACH is on and, when it is, the publishable key (public by
  // design). Missing-config names and secrets never leave the server here.
  app.get(
    '/api/projects/:projectId/client-invoices/ach/config',
    requireProjectFinanceRead,
    requireProjectAccess,
    async (req: any, res: any) => {
      const config = getStripeAchConfig();
      // Test mode is staff-testing only: a homeowner must never be able to
      // "pay" a real invoice with fake test money (it would mark the real
      // invoice paid). Homeowners see bank pay as off until LIVE mode.
      const usable =
        config.enabled && (config.mode === 'live' || !isHomeowner(req));
      res.json({
        achEnabled: usable,
        publishableKey: usable ? config.publishableKey : null,
      });
    },
  );

  // GET one.
  app.get(
    '/api/projects/:projectId/client-invoices/:invoiceId',
    requireProjectFinanceRead,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId, invoiceId } = params(req);
        const snap = await clientInvoiceRef(db, projectId, invoiceId).get();
        if (!snap.exists) {
          res.status(404).json({ error: 'Client invoice not found' });
          return;
        }
        if (isHomeowner(req)) {
          // Draft/void are staff-only; answer 404 so their existence (and
          // amount) is not confirmed to the homeowner.
          if (!clientVisibleInvoice(snap.data())) {
            res.status(404).json({ error: 'Client invoice not found' });
            return;
          }
          res.json(serializeClientInvoiceForClient(snap.id, snap.data()));
          return;
        }
        res.json(serializeClientInvoice(snap.id, snap.data()));
      } catch (err: any) {
        console.error('[client-invoices/get] error:', err);
        res.status(500).json({ error: err.message || 'Failed to load client invoice' });
      }
    },
  );

  // POST record-payment — manual money (check/wire/cash). Finance only.
  // Body: { amountCents: int, idempotencyKey: string, reference?: string }
  app.post(
    '/api/projects/:projectId/client-invoices/:invoiceId/record-payment',
    requireFinance,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId, invoiceId } = params(req);
        const amountCents = Number(req.body?.amountCents);
        const idempotencyKey = String(req.body?.idempotencyKey || '').trim();
        if (!Number.isInteger(amountCents) || amountCents <= 0) {
          res.status(400).json({ error: 'amountCents must be a positive integer (cents)' });
          return;
        }
        if (!idempotencyKey) {
          res.status(400).json({ error: 'idempotencyKey is required' });
          return;
        }
        const outcome = await recordInvoicePayment(db, projectId, invoiceId, {
          paymentId: `manual-${idempotencyKey}`,
          amountCents,
          source: 'manual',
          reference: String(req.body?.reference || '').trim() || null,
          recordedByUid: req.user?.uid || null,
        });
        if (!outcome.ok) {
          const status = outcome.code === 'not_found' ? 404 : 409;
          res.status(status).json({ error: outcome.error, code: outcome.code });
          return;
        }
        await syncDrawPaidFromInvoice(db, projectId, outcome.invoice);
        res.json({ invoice: outcome.invoice, alreadyRecorded: outcome.alreadyRecorded });
      } catch (err: any) {
        console.error('[client-invoices/record-payment] error:', err);
        res.status(500).json({ error: err.message || 'Failed to record payment' });
      }
    },
  );

  // POST mark-sent — finance only, idempotent.
  app.post(
    '/api/projects/:projectId/client-invoices/:invoiceId/mark-sent',
    requireFinance,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId, invoiceId } = params(req);
        const out = await markClientInvoiceSent(db, projectId, invoiceId);
        if (!out.ok) {
          res.status(404).json({ error: out.error });
          return;
        }
        res.json({ invoice: out.invoice });
      } catch (err: any) {
        console.error('[client-invoices/mark-sent] error:', err);
        res.status(500).json({ error: err.message || 'Failed to mark invoice sent' });
      }
    },
  );

  // POST void — finance only; refused once any payment has landed.
  app.post(
    '/api/projects/:projectId/client-invoices/:invoiceId/void',
    requireFinance,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId, invoiceId } = params(req);
        const out = await voidClientInvoice(db, projectId, invoiceId);
        if (!out.ok) {
          res
            .status(out.code === 'not_found' ? 404 : 409)
            .json({ error: out.error, code: out.code });
          return;
        }
        res.json({ invoice: out.invoice });
      } catch (err: any) {
        console.error('[client-invoices/void] error:', err);
        res.status(500).json({ error: err.message || 'Failed to void invoice' });
      }
    },
  );

  // POST ach/payment-intent — start an ACH debit for the full balance.
  // Build-only until Stripe config exists: 503 with the missing NAMES.
  app.post(
    '/api/projects/:projectId/client-invoices/:invoiceId/ach/payment-intent',
    requireProjectFinanceRead,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId, invoiceId } = params(req);
        const config = getStripeAchConfig();
        if (config.enabled && config.mode === 'test' && isHomeowner(req)) {
          // Same test-mode guard as the config probe, enforced server-side
          // even if a homeowner calls the route directly.
          res.status(503).json({
            error: 'Bank payments are not turned on yet.',
            code: 'stripe_ach_not_configured',
          });
          return;
        }
        if (!config.enabled) {
          // Staff get the missing config NAMES (never values) so they can
          // finish setup; the homeowner only learns bank pay isn't on yet.
          const homeowner = isHomeowner(req);
          res.status(503).json({
            error: homeowner
              ? 'Bank payments are not turned on yet.'
              : 'Stripe ACH payments are not configured yet. ' +
                [
                  config.missing.length
                    ? `Missing: ${config.missing.join(', ')}.`
                    : '',
                  ...config.problems.map((p) => `${p}.`),
                ]
                  .filter(Boolean)
                  .join(' '),
            code: 'stripe_ach_not_configured',
            ...(homeowner
              ? {}
              : { missing: config.missing, problems: config.problems }),
          });
          return;
        }
        const snap = await clientInvoiceRef(db, projectId, invoiceId).get();
        if (!snap.exists) {
          res.status(404).json({ error: 'Client invoice not found' });
          return;
        }
        const invoice = { ...(snap.data() as ClientInvoice), id: snap.id };
        if (invoice.status === 'draft') {
          // Not billed yet — no debit may start against it. Invoice ids are
          // deterministic (inv-{drawPeriodId}), so a homeowner probing a
          // guessed draft id gets the same 404 as the GET route.
          if (isHomeowner(req)) {
            res.status(404).json({ error: 'Client invoice not found' });
          } else {
            res.status(409).json({ error: 'Invoice is still a draft', code: 'draft' });
          }
          return;
        }
        if (invoice.status === 'void') {
          // Same hidden-invoice rule as draft: homeowners get 404, not a
          // confirmation that a void invoice exists at a guessed id.
          if (isHomeowner(req)) {
            res.status(404).json({ error: 'Client invoice not found' });
          } else {
            res.status(409).json({ error: 'Invoice is void', code: 'void' });
          }
          return;
        }
        if (invoice.balanceCents <= 0 || invoice.status === 'paid') {
          res.status(409).json({ error: 'Invoice is already paid in full', code: 'already_paid' });
          return;
        }
        if (invoice.achStatus === 'processing') {
          // A debit is already in flight for this invoice; starting a second
          // one risks double-collecting when both settle.
          res.status(409).json({
            error: 'An ACH payment is already processing for this invoice',
            code: 'ach_processing',
          });
          return;
        }
        // NOTE: req.body.amount is deliberately never read. The amount is the
        // invoice balance, full stop.
        const intent = await createAchPaymentIntent({ config, invoice });
        await setInvoiceAchState(
          db, projectId, invoiceId, 'none', intent.paymentIntentId,
        );
        res.json({
          paymentIntentId: intent.paymentIntentId,
          clientSecret: intent.clientSecret,
          publishableKey: config.publishableKey,
          amountCents: intent.amountCents,
          currency: invoice.currency,
          status: intent.status,
        });
      } catch (err: any) {
        if (err?.code === 'stripe_ach_not_configured') {
          const homeowner = isHomeowner(req);
          res.status(503).json({
            error: homeowner
              ? 'Bank payments are not turned on yet.'
              : 'Stripe ACH payments are not configured yet.',
            code: err.code,
            ...(homeowner ? {} : { missing: err.missing || [] }),
          });
          return;
        }
        console.error('[client-invoices/ach] error:', err);
        res.status(502).json({
          error: err.message || 'Failed to create ACH payment',
          code: err?.code || 'stripe_error',
        });
      }
    },
  );
}

/**
 * POST /api/stripe/webhook — MUST be registered before the /api auth gate
 * (Stripe cannot send a Firebase token; the HMAC signature is the auth).
 * Rejects with 503 while STRIPE_WEBHOOK_SECRET is absent.
 */
export function registerStripeWebhookRoute(
  app: Express,
  db: admin.firestore.Firestore,
): void {
  app.post('/api/stripe/webhook', async (req: any, res: any) => {
    const config = getStripeAchConfig();
    const verified = verifyStripeWebhook(
      req.rawBody,
      req.headers['stripe-signature'],
      config.webhookSecret,
    );
    if (!verified.ok) {
      const status = verified.code === 'not_configured' ? 503 : 400;
      res.status(status).json({ error: verified.error, code: verified.code });
      return;
    }
    try {
      const result = await handleStripeWebhookEvent(db, verified.event, {
        // Test events must never settle live invoices (and vice versa).
        expectedLivemode: config.mode ? config.mode === 'live' : null,
      });
      // After a settled ACH payment the draw mirrors to paid, same as manual.
      // Sync on already-recorded too: if the first delivery recorded the
      // payment but died before the draw sync, the Stripe retry lands here
      // as payment_already_recorded and must still finish the sync.
      if (
        (result.action === 'payment_recorded' ||
          result.action === 'payment_already_recorded') &&
        result.invoiceId
      ) {
        const projectId = String(
          verified.event?.data?.object?.metadata?.projectId || '',
        );
        if (projectId) {
          const snap = await clientInvoiceRef(db, projectId, result.invoiceId).get();
          if (snap.exists) {
            await syncDrawPaidFromInvoice(
              db, projectId, serializeClientInvoice(snap.id, snap.data()),
            );
          }
        }
      }
      res.json({ received: true, ...result });
    } catch (err: any) {
      // 500 → Stripe retries with backoff; payment recording is idempotent,
      // so a retry after a partial failure is safe.
      console.error('[stripe/webhook] error:', err);
      res.status(500).json({ error: 'Webhook handling failed' });
    }
  });
}
