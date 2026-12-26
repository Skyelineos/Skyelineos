/**
 * Stripe Elements bank collection for ACH. Fail-closed: rendered only
 * after server returns enabled config + publishable key + clientSecret.
 * Confirming can start processing; it never marks invoice paid here.
 * Webhook success is the only paid signal.
 */
import { useMemo, useState } from 'react';
import { loadStripe } from '@stripe/stripe-js';
import { Elements, PaymentElement, useElements, useStripe } from '@stripe/react-stripe-js';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { fmtCents } from './clientInvoiceView';

export interface BankPaySession {
  invoiceId: string;
  balanceCents: number | null;
  publishableKey: string;
  clientSecret: string;
}

function BankPayForm({ session, onDone, onClose }: { session: BankPaySession; onDone: (msg: string) => void; onClose: () => void }) {
  const stripe = useStripe();
  const elements = useElements();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authorized, setAuthorized] = useState(false);

  async function submit() {
    if (!stripe || !elements || busy || !authorized) return;
    setBusy(true); setError(null);
    const result = await stripe.confirmPayment({
      elements,
      clientSecret: session.clientSecret,
      confirmParams: { return_url: window.location.href },
      redirect: 'if_required',
    });
    setBusy(false);
    if (result.error) {
      setError(result.error.message || 'Bank payment could not be started. No payment was taken.');
      return;
    }
    const status = result.paymentIntent?.status;
    onDone(status === 'processing'
      ? 'Bank payment submitted and processing. It can take up to 4 business days; invoice updates only after bank confirms.'
      : 'Bank payment submitted. Invoice updates only after bank confirms — not paid yet.');
    onClose();
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600">
        Pay {fmtCents(session.balanceCents)} by bank. Bank details go directly to Stripe, never to SkyelineOS.
        Processing can take up to 4 business days.
      </p>
      <PaymentElement options={{ layout: 'tabs' }} />
      <label className="flex items-start gap-2 text-sm text-gray-700">
        <input type="checkbox" className="mt-1" checked={authorized} onChange={(e) => setAuthorized(e.target.checked)} />
        <span>I authorize this one-time ACH debit for the amount above from the bank account I enter.</span>
      </label>
      {error && <p role="alert" className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
      <DialogFooter className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button onClick={submit} disabled={!stripe || !elements || busy || !authorized}>
          {busy ? 'Submitting…' : `Authorize ${fmtCents(session.balanceCents)} bank payment`}
        </Button>
      </DialogFooter>
    </div>
  );
}

export default function BankPayDialog({ session, onDone, onClose }: {
  session: BankPaySession | null;
  onDone: (msg: string) => void;
  onClose: () => void;
}) {
  const stripePromise = useMemo(
    () => (session?.publishableKey ? loadStripe(session.publishableKey) : null),
    [session?.publishableKey],
  );
  if (!session || !stripePromise) return null;
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-lg max-h-[92dvh] overflow-y-auto">
        <DialogHeader><DialogTitle>Pay by bank</DialogTitle><DialogDescription>Secure ACH bank payment through Stripe.</DialogDescription></DialogHeader>
        <Elements stripe={stripePromise} options={{ clientSecret: session.clientSecret, appearance: { theme: 'stripe' } }}>
          <BankPayForm session={session} onDone={onDone} onClose={onClose} />
        </Elements>
      </DialogContent>
    </Dialog>
  );
}
