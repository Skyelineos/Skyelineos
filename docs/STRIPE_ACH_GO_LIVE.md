# Stripe ACH — Tyler's exact go-live steps

Homeowners paying a draw by bank account (ACH Direct Debit, Stripe's
`us_bank_account`). This is **not** card payments: no 2.9% card fee. Stripe's
US ACH price is **0.8% capped at $5.00 per payment** (so a $250,000 draw
costs $5), plus $4 if a debit fails and $15 if the homeowner disputes it
through their bank. Money takes **up to 4 business days** to settle; the
invoice only flips to paid when Stripe confirms success, never when the
homeowner clicks pay.

**Today: OFF, on purpose.** No Stripe account, no keys, no money can move.
The server, webhook, invoice recording, and staff checklist are built and
tested. One build slice remains before a homeowner can actually pay:
**bank-detail collection in the portal (Stripe Elements)** — the "Pay by
bank" button can create a payment but cannot yet collect bank details, so
it honestly says so. Do the test-mode steps below in parallel with that
slice; do not flip live until it is built and proven in test mode.

Check status any time: **Settings → Integrations → "Stripe ACH" card**
(admin/gc only). It shows OFF / TEST / LIVE and exactly which items pass.
It never shows key values, and there is no place in the app to type a key —
that is deliberate. Keys only ever go into Google Secret Manager (below),
never into chat, email, the repo, or a `.env` file.

---

## Step 1 — Create + activate the Stripe account (Tyler, ~30 min)

1. https://dashboard.stripe.com → create account for Skyeline Homes LLC.
2. Complete activation: legal business name, EIN, business address, owner
   info, and the **payout bank account** (where draw money lands — use the
   business operating account; decide with your CPA which one).
3. Settings → Payments → payment methods → enable **ACH Direct Debit**
   (`us_bank_account`). Leave cards off unless you decide otherwise.
4. Ask Stripe support to raise your **ACH debit limit** before the first
   real draw. New accounts start low (per-transaction and weekly caps);
   a six-figure draw will be declined until the limit covers it. Tell them
   your typical draw size. This can take days — start early.

## Step 2 — Test mode first (no real money)

Stay in **test mode** (toggle in the Stripe dashboard) for all of Step 2–4.

1. Developers → API keys: copy the **test** publishable key (`pk_test_…`)
   and **test** secret key (`sk_test_…`). Prefer a **restricted key**
   (`rk_test_…`) with only PaymentIntents write permission if you are
   comfortable creating one; the server accepts either.
2. Developers → Webhooks → Add endpoint:
   - URL: `https://skyelineos.web.app/api/stripe/webhook`
   - Events (exactly these four): `payment_intent.processing`,
     `payment_intent.succeeded`, `payment_intent.payment_failed`,
     `payment_intent.canceled`
   - Copy the endpoint's **signing secret** (`whsec_…`). Note: `whsec_`
     values look the same in test and live — always copy from the mode you
     are configuring, or every webhook will fail signature checks.
3. Put the three values in Secret Manager. Run each command and paste the
   value at the prompt (it is not echoed, and never goes in shell history
   this way):

   ```bash
   firebase functions:secrets:set STRIPE_SECRET_KEY --project skyelineos
   firebase functions:secrets:set STRIPE_PUBLISHABLE_KEY --project skyelineos
   firebase functions:secrets:set STRIPE_WEBHOOK_SECRET --project skyelineos
   firebase functions:secrets:set STRIPE_ACH_ENABLED --project skyelineos
   # enter: false   (flag stays OFF until Step 4)
   ```

4. Bind the secrets to the `api` function. In `functions/src/index.ts`,
   find the commented Stripe block in the `secrets: [...]` list (search
   `STRIPE_ACH_ENABLED`) and uncomment/add exactly:

   ```ts
   'STRIPE_SECRET_KEY',
   'STRIPE_PUBLISHABLE_KEY',
   'STRIPE_WEBHOOK_SECRET',
   'STRIPE_ACH_ENABLED',
   ```

   This code change must happen **after** Step 3 — binding a secret that
   does not exist breaks the deploy. It goes through the normal
   Claude-check → merge → deploy path, not a hand deploy.
5. After deploy, open Settings → Integrations. Expect: badge **OFF**,
   secret/publishable/webhook/mode items green, flag item red (still off),
   manual items "confirm manually". If any key item is red, read its
   detail line — it names the exact problem (wrong slot, test/live mix).

## Step 3 — Prove it in test mode

1. Set the flag on for test mode:
   `firebase functions:secrets:set STRIPE_ACH_ENABLED --project skyelineos`
   → enter `true`, then redeploy functions (secret changes need a deploy
   to take effect).
2. Checklist badge should now read **TEST mode — staff testing only**.
3. On a **throwaway test project with a throwaway invoice — never a real
   client's invoice** — pay by bank using Stripe's test bank account:
   routing `110000000`, account `000123456789` (Stripe's documented
   success account; `000111111116` simulates a failure). Requires the
   Elements collection slice to be built. ⚠️ A test payment marks that
   invoice **paid in the real database** (tagged `stripe_ach_test` in the
   payment record) even though no money moved — that is why the invoice
   must be throwaway, and why homeowners cannot start bank payments in
   test mode at all (their button stays "coming soon" until live).
4. Verify all of: invoice shows processing → paid; the draw mirrors to
   paid; Stripe dashboard shows the test payment; a duplicate webhook
   delivery (Developers → Webhooks → resend) does **not** double-record.
5. Turn the flag back off (`false` + redeploy) until go-live day.

## Step 4 — Go live (Tyler's call, one sitting)

1. In Stripe, switch to **live mode**. Repeat Step 2.2 for a **live**
   webhook endpoint (same URL, same four events) and copy the **live**
   `whsec_…`. Copy live keys (`pk_live_…`, `sk_live_…`/`rk_live_…`).
2. Overwrite the three secrets with the live values (same three
   `secrets:set` commands). Keep `STRIPE_ACH_ENABLED` = `false`.
3. Redeploy functions. Checklist: badge **OFF**, mode item says
   "Both keys are live mode". If it says test, or mode mismatch, stop —
   a wrong-mode key is in a slot.
4. Confirm the manual items for real: account activated, ACH enabled,
   payout bank correct, live webhook endpoint registered, ACH limit
   covers a full draw.
5. Flip the flag last: `STRIPE_ACH_ENABLED` → `true`, redeploy.
   Badge must read **LIVE — real money**.
6. First real payment: use a small real invoice first if one exists, or
   watch the first homeowner draw payment end to end (processing →
   succeeded, ~4 business days, payout to the business account). Tell the
   homeowner bank pay takes days to clear, so "processing" is normal.

## Turning it off / rollback

- **Stop new debits instantly:** set `STRIPE_ACH_ENABLED` to `false`
  (anything except exactly `true` is off) and redeploy functions. The
  portal button returns to "coming soon".
- Payments already processing still record when they settle — that is
  intentional; the money is real either way. Do not delete
  `STRIPE_WEBHOOK_SECRET` while any ACH payment is in flight.
- Once live keys are configured, test-mode events are ignored by the
  webhook (mode checked against the configured keys + the mode tagged on
  each PaymentIntent). The reverse caveat is Step 3: while test keys are
  configured, a staff test payment DOES mark its (throwaway) invoice paid.

## Money rules already enforced in code

- Amount always comes from the invoice balance on the server. Anything
  the browser sends as an amount is ignored.
- One live debit per invoice: a second attempt while one is processing
  is refused; retries reuse a deterministic Stripe idempotency key. A
  PaymentIntent that is created but never confirmed does not block the
  invoice — the next attempt reuses the same intent.
- `processing` never marks paid. Only `payment_intent.succeeded` records
  money, deduped by PaymentIntent id across webhook redeliveries.
- Webhooks are HMAC-verified (5-minute tolerance). No signing secret →
  every webhook is rejected. Bad/mismatched keys → ACH disables itself.
- Draft/void invoices cannot be paid; homeowners only ever see their own
  project's invoices and an on/off probe — never config details.

## Known gaps / manual processes (read before live)

1. **Bank-detail collection UI (Elements) is not built yet.** Until it
   ships and passes Step 3, homeowners cannot complete a bank payment
   even with live keys. This is the remaining build slice.
2. **ACH returns/disputes after success are manual.** A homeowner can
   dispute a debit through their bank for up to 60 days (consumer
   accounts). Stripe emails you and charges $15; the invoice will still
   show paid until a human reconciles it. Watch Stripe dispute emails
   and reconcile in SkyelineOS + QuickBooks by hand. Automated reversal
   handling is a future slice.
3. **Refunds are manual** in the Stripe dashboard (sent as a separate
   bank credit, up to ~3 business days), then recorded by hand.
4. **QuickBooks:** Stripe payouts land as bank deposits; match them to
   the draw/invoice there until the QuickBooks exit. The $5 ACH fee
   shows as a separate Stripe fee line.
5. **No in-app undo for an accidental test payment.** If staff test-pays
   a real invoice, it stays marked paid (tagged `stripe_ach_test`) until
   a reversal tool is built. Prevention is the gate: throwaway invoices
   only, homeowners blocked in test mode.
6. **Mandate/authorization language** shown to the homeowner at bank
   collection time comes with the Elements slice — have it reviewed
   before live (Nacha authorization requirements).
