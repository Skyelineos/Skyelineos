// Homeowner invoice portal — "Your Invoices" in the client Financials tab.
//
// Data: payments core (functions/src/payments/paymentRoutes.ts)
//   GET  /api/projects/:projectId/client-invoices          (owning homeowner)
//   GET  /api/projects/:projectId/client-invoices/ach/config
//   POST /api/projects/:projectId/client-invoices/:id/ach/payment-intent
//
// The server scopes every route to the caller's own project
// (requireProjectFinanceRead + requireProjectAccess) and returns an
// allowlist DTO for homeowners — this panel only ever asks for the project
// it was given, clears its list the moment that project changes, and drops
// stale responses, so one project's invoices can never render under another.
//
// Pay honesty: the bank-pay button is DISABLED with a "coming soon" label
// until the config probe says Stripe ACH is enabled. If the probe fails we
// assume not enabled. Clicking when enabled asks the server to start an ACH
// intent for the invoice balance; a 503 flips the panel back to coming-soon,
// A 200 opens Stripe Elements bank collection; confirming is never
// reported as "paid" — only the server webhook can mark an invoice paid.

import { useCallback, useEffect, useRef, useState } from 'react';
import { authFetch } from '@/lib/authFetch';
import { Button } from '@/components/ui/button';
import {
  AlertTriangle, Banknote, CheckCircle2, Clock, Landmark, Receipt,
} from 'lucide-react';
import BankPayDialog, { type BankPaySession } from './BankPayDialog';
import {
  fmtCents,
  fmtDueDate,
  INVOICE_STATUS_LABEL,
  isPayable,
  normalizePortalInvoices,
  summarizeInvoices,
  type ClientInvoiceStatus,
  type PortalClientInvoice,
} from './clientInvoiceView';

const STATUS_STYLE: Record<
  ClientInvoiceStatus,
  { color: string; bg: string; icon: any }
> = {
  draft: { color: '#6b7280', bg: '#f3f4f6', icon: Clock },
  submitted: { color: '#d97706', bg: '#fffbeb', icon: Clock },
  sent: { color: '#d97706', bg: '#fffbeb', icon: Clock },
  partially_paid: { color: '#2563eb', bg: '#eff6ff', icon: Banknote },
  paid: { color: '#059669', bg: '#ecfdf5', icon: CheckCircle2 },
  overdue: { color: '#dc2626', bg: '#fef2f2', icon: AlertTriangle },
  void: { color: '#6b7280', bg: '#f3f4f6', icon: Clock },
};

type LoadState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; invoices: PortalClientInvoice[] };

export default function ClientInvoicesPanel({
  projectId,
}: {
  projectId: string;
}) {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  // null = probe not answered yet; treat as not enabled for the button.
  const [achEnabled, setAchEnabled] = useState<boolean | null>(null);
  const [publishableKey, setPublishableKey] = useState<string | null>(null);
  const [bankPay, setBankPay] = useState<BankPaySession | null>(null);
  const [payingId, setPayingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [build, setBuild] = useState<any>(null);
  // Guards against a slow response for a previous project overwriting the
  // current project's list (cross-project leak in the UI).
  const requestSeq = useRef(0);

  const load = useCallback(async () => {
    if (!projectId) return;
    const seq = ++requestSeq.current;
    setState({ kind: 'loading' });
    setAchEnabled(null);
    setPublishableKey(null);
    setBankPay(null);
    try {
      authFetch(`/api/projects/${projectId}/invoice-build`)
        .then(async (r) => { if (r.ok) setBuild((await r.json())?.build ?? null); })
        .catch(() => setBuild(null));
      const [listRes, configRes] = await Promise.all([
        authFetch(`/api/projects/${projectId}/client-invoices`),
        authFetch(
          `/api/projects/${projectId}/client-invoices/ach/config`,
        ).catch(() => null),
      ]);
      if (seq !== requestSeq.current) return; // project changed mid-flight

      // Config probe is best-effort: any failure means "not enabled", so
      // the pay button stays disabled rather than promising a payment.
      let enabled = false;
      let key: string | null = null;
      if (configRes && configRes.ok) {
        const cfg = await configRes.json().catch(() => null);
        enabled = cfg?.achEnabled === true && typeof cfg?.publishableKey === 'string' && cfg.publishableKey.startsWith('pk_');
        key = enabled ? cfg.publishableKey : null;
      }
      if (seq !== requestSeq.current) return;
      setAchEnabled(enabled);
      setPublishableKey(key);

      if (!listRes.ok) {
        setState({
          kind: 'error',
          message:
            listRes.status === 403
              ? 'Invoices are not available for this account on this project.'
              : 'We could not load your invoices. Please try again.',
        });
        return;
      }
      const data = await listRes.json().catch(() => null);
      if (seq !== requestSeq.current) return;
      // Defense in depth: never render a row the server tagged with a
      // different project id than the one this panel is showing.
      const invoices = normalizePortalInvoices(data).filter(
        (inv) => !inv.projectId || inv.projectId === projectId,
      );
      setState({ kind: 'ready', invoices });
    } catch {
      if (seq !== requestSeq.current) return;
      setAchEnabled(false);
      setState({
        kind: 'error',
        message: 'We could not load your invoices. Please try again.',
      });
    }
  }, [projectId]);

  useEffect(() => {
    setNotice(null);
    load();
  }, [load]);

  const handlePay = useCallback(
    async (inv: PortalClientInvoice) => {
      if (!projectId || payingId) return;
      setPayingId(inv.id);
      setNotice(null);
      try {
        const res = await authFetch(
          `/api/projects/${projectId}/client-invoices/${inv.id}/ach/payment-intent`,
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
        );
        const body = await res.json().catch(() => null);
        if (res.status === 503 || body?.code === 'stripe_ach_not_configured') {
          // Config flipped off (or probe raced it): back to coming-soon.
          // No payment was started and none is claimed.
          setAchEnabled(false);
          setNotice(
            'Bank pay is not turned on yet, so no payment was started. ' +
              'Your balance above is unchanged.',
          );
          return;
        }
        if (res.status === 409) {
          setNotice(
            body?.code === 'ach_processing'
              ? 'A bank payment for this invoice is already processing. ' +
                  'Please wait for it to finish before paying again.'
              : 'This invoice no longer has a balance to pay. Refreshing your invoices…',
          );
          await load();
          return;
        }
        if (!res.ok) {
          setNotice(
            'We could not start a bank payment. No payment was taken — please try again later.',
          );
          return;
        }
        const clientSecret = typeof body?.clientSecret === 'string' ? body.clientSecret : '';
        const key = typeof body?.publishableKey === 'string' ? body.publishableKey : publishableKey;
        if (!clientSecret || !key?.startsWith('pk_')) {
          setAchEnabled(false);
          setNotice('Bank pay is not fully configured, so no payment was started. Your balance is unchanged.');
          return;
        }
        setBankPay({ invoiceId: inv.id, balanceCents: inv.balanceCents, publishableKey: key, clientSecret });
      } catch {
        setNotice(
          'We could not start a bank payment. No payment was taken — please try again later.',
        );
      } finally {
        setPayingId(null);
      }
    },
    [projectId, payingId, load, publishableKey],
  );

  const summary =
    state.kind === 'ready' ? summarizeInvoices(state.invoices) : null;
  const bankPayOn = achEnabled === true;

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <div>
          <h2 className="text-lg font-bold text-gray-900">Your Invoices</h2>
          <p className="text-xs text-gray-500 mt-0.5">
            What has been billed for your home, what is paid, and what is due
          </p>
        </div>
        {summary && summary.balanceDueCents !== null && summary.balanceDueCents > 0 && (
          <div className="text-right">
            <p className="text-xs text-gray-500 uppercase tracking-wider">Balance due</p>
            <p
              className="text-xl font-bold"
              style={{ color: summary.overdueCount > 0 ? '#dc2626' : '#141414' }}
            >
              {fmtCents(summary.balanceDueCents)}
            </p>
            {summary.overdueCount > 0 && (
              <p className="text-xs text-red-600">
                {fmtCents(summary.overdueCents)} overdue
              </p>
            )}
          </div>
        )}
      </div>

      {build && build.status === 'open' && build.lines?.length > 0 && (
        <div className="mb-4 p-4 bg-white border border-gray-200 rounded-xl">
          <p className="text-sm font-semibold text-gray-900">Next invoice building — Draw #{build.drawNumber}</p>
          <p className="text-xs text-gray-500 mb-2">Work invoiced so far, each with its lien waiver on file. Final total is set when we submit.</p>
          {build.lines.map((l: any, i: number) => (
            <div key={i} className="flex flex-wrap justify-between gap-2 text-sm py-1 border-t border-gray-100">
              <span>{l.vendor} <span className="text-gray-400">{l.trade}</span></span>
              <span className="font-medium">{fmtCents(l.amountCents)}</span>
            </div>
          ))}
          <div className="flex justify-between text-sm font-bold pt-2 border-t border-gray-200">
            <span>So far{build.totals?.feePct !== null && build.totals?.feePct !== undefined ? ` (incl. ${build.totals.feePct}% contract fee)` : ''}</span>
            <span>{fmtCents(build.totals?.totalCents ?? build.totals?.subtotalCents)}</span>
          </div>
        </div>
      )}

      {notice && (
        <div className="flex items-start gap-2 px-4 py-3 mb-3 rounded-lg bg-amber-50 border border-amber-200 text-sm text-amber-800">
          <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" />
          <span>{notice}</span>
        </div>
      )}

      {state.kind === 'loading' && (
        <div className="bg-white border border-gray-200 rounded-xl p-10 text-center">
          <div
            className="animate-spin rounded-full h-8 w-8 border-b-2 mx-auto"
            style={{ borderColor: '#C9A96E' }}
          />
          <p className="text-sm text-gray-400 mt-3">Loading your invoices…</p>
        </div>
      )}

      {state.kind === 'error' && (
        <div className="bg-white border border-gray-200 rounded-xl p-10 text-center">
          <Receipt className="w-10 h-10 text-gray-300 mx-auto mb-3" />
          <p className="text-gray-500 font-medium">{state.message}</p>
          <Button size="sm" variant="outline" className="mt-4" onClick={load}>
            Try again
          </Button>
        </div>
      )}

      {state.kind === 'ready' && state.invoices.length === 0 && (
        <div className="bg-white border-2 border-dashed border-gray-200 rounded-xl p-10 text-center">
          <Receipt className="w-10 h-10 text-gray-300 mx-auto mb-3" />
          <p className="text-gray-500 font-medium">No invoices yet</p>
          <p className="text-sm text-gray-400 mt-1">
            When a draw is billed for your home, the invoice will appear here
            with its balance and due date.
          </p>
        </div>
      )}

      {state.kind === 'ready' && state.invoices.length > 0 && (
        <div className="space-y-3">
          {state.invoices.map((inv) => {
            const cfg = STATUS_STYLE[inv.effectiveStatus];
            const Icon = cfg.icon;
            const payable = isPayable(inv);
            const processing = inv.achStatus === 'processing';
            return (
              <div
                key={inv.id}
                className="flex flex-wrap items-center gap-4 p-4 bg-white border border-gray-200 rounded-xl"
              >
                <div
                  className="w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold flex-shrink-0"
                  style={{ backgroundColor: 'rgba(201,169,110,0.12)', color: '#8a6a3a' }}
                >
                  {inv.drawNumber ?? '—'}
                </div>

                <div className="flex-1 min-w-[160px]">
                  <p className="text-sm font-semibold text-gray-900">
                    Draw {inv.drawNumber !== null ? `#${inv.drawNumber}` : ''} invoice
                  </p>
                  {inv.periodLabel && (
                    <p className="text-xs text-gray-500 truncate">{inv.periodLabel}</p>
                  )}
                  <p
                    className="text-xs mt-0.5"
                    style={{
                      color: inv.effectiveStatus === 'overdue' ? '#dc2626' : '#6b7280',
                    }}
                  >
                    {inv.effectiveStatus === 'paid'
                      ? inv.paidAt
                        ? `Paid ${fmtDueDate(inv.paidAt.slice(0, 10))}`
                        : 'Paid in full'
                      : inv.dueDate
                        ? `Due ${fmtDueDate(inv.dueDate)}`
                        : 'Due date to be set'}
                  </p>
                </div>

                <div className="text-right flex-shrink-0">
                  <p className="text-xs text-gray-400">Balance</p>
                  <p className="text-sm font-bold text-gray-900">
                    {fmtCents(inv.balanceCents)}
                  </p>
                  <p className="text-xs text-gray-400">
                    {fmtCents(inv.amountPaidCents)} paid of {fmtCents(inv.amountDueCents)}
                  </p>
                </div>

                <span
                  className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1 rounded-full flex-shrink-0"
                  style={{ backgroundColor: cfg.bg, color: cfg.color }}
                >
                  <Icon className="w-3 h-3" />
                  {INVOICE_STATUS_LABEL[inv.effectiveStatus]}
                </span>

                {(payable || processing) && (
                  <div className="flex flex-col items-end gap-1 flex-shrink-0">
                    {processing ? (
                      <Button size="sm" disabled>
                        <Landmark className="w-3.5 h-3.5 mr-1.5" />
                        Bank payment processing…
                      </Button>
                    ) : bankPayOn ? (
                      <Button
                        size="sm"
                        style={{ backgroundColor: '#059669', color: '#fff' }}
                        disabled={payingId !== null}
                        onClick={() => handlePay(inv)}
                      >
                        <Landmark className="w-3.5 h-3.5 mr-1.5" />
                        {payingId === inv.id ? 'Starting…' : 'Pay by bank'}
                      </Button>
                    ) : (
                      <Button size="sm" disabled aria-disabled="true">
                        <Landmark className="w-3.5 h-3.5 mr-1.5" />
                        Pay by bank — coming soon
                      </Button>
                    )}
                    {!bankPayOn && !processing && (
                      <p className="text-[11px] text-gray-400 max-w-[220px] text-right">
                        Bank pay coming soon — online bank payment is not
                        turned on yet.
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {summary && summary.unknownBalanceCount > 0 && (
            <p className="text-xs text-gray-400">
              {summary.unknownBalanceCount} invoice
              {summary.unknownBalanceCount > 1 ? 's have' : ' has'} an amount
              we could not read, so the balance due above may be incomplete.
            </p>
          )}
        </div>
      )}
      <BankPayDialog
        session={bankPay}
        onClose={() => setBankPay(null)}
        onDone={(msg) => { setNotice(msg); load(); }}
      />
    </div>
  );
}
