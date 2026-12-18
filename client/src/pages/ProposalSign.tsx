import { useEffect, useState } from 'react';
import { useParams } from 'wouter';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { AlertTriangle, CheckCircle2, FileSignature, Loader2 } from 'lucide-react';
import {
  apiErrorMessage,
  buildSignPayload,
  emptySignForm,
  formatDateMaybe,
  formatMoney,
  validateSignForm,
  type ProposalView,
  type SignForm,
} from '@/lib/reviewSign/reviewSign';

/**
 * Public proposal e-sign page — /proposals/sign/:token (alias /sign/:token).
 *
 * No login: the single-use token in the link is the auth, exactly like
 * /bid/respond/:token. Plain fetch (not authFetch) so a client with no
 * account can sign. The server binds the signature to a hash of the
 * proposal as issued; if it changed, signing fails closed with its message.
 *
 * API: GET/POST /api/proposals/sign/:token
 * (functions/src/estimates/proposalSignRoutes.ts). Typed name = signature;
 * consent checkbox required; email optional.
 */

type Phase = 'loading' | 'error' | 'form' | 'signed';

export default function ProposalSign() {
  const params = useParams<{ token: string }>();
  const token = params?.token ?? '';
  const [phase, setPhase] = useState<Phase>('loading');
  const [proposal, setProposal] = useState<ProposalView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<SignForm>(emptySignForm());
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [signedTotal, setSignedTotal] = useState<number | null>(null);

  useEffect(() => {
    if (!token) {
      setError('This sign link is missing its code. Ask Skyeline Homes for a new link.');
      setPhase('error');
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`/api/proposals/sign/${encodeURIComponent(token)}`);
        const body = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) {
          setError(apiErrorMessage(body, res.status, 'Could not load this proposal'));
          setPhase('error');
          return;
        }
        setProposal(body.proposal as ProposalView);
        setForm(emptySignForm(body.proposal?.recipientName));
        setPhase('form');
      } catch {
        if (cancelled) return;
        setError('Could not reach Skyeline Homes. Check your connection and reopen the link.');
        setPhase('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token]);

  const setField = <K extends keyof SignForm>(key: K, value: SignForm[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  const submit = async () => {
    const errors = validateSignForm(form);
    setFormErrors(errors);
    if (errors.length) return;
    setSubmitting(true);
    try {
      const res = await fetch(`/api/proposals/sign/${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(buildSignPayload(form)),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        // Server is the authority (expired/revoked/changed/already signed).
        setFormErrors([apiErrorMessage(body, res.status, 'Could not sign')]);
        return;
      }
      setSignedTotal(typeof body.totalAmount === 'number' ? body.totalAmount : null);
      setPhase('signed');
    } catch {
      setFormErrors(['Could not reach Skyeline Homes. Check your connection and try again.']);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-muted/40 flex items-start sm:items-center justify-center p-4">
      <Card className="w-full max-w-lg">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileSignature className="h-5 w-5" /> Skyeline Homes proposal
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {phase === 'loading' && (
            <p className="flex items-center gap-2 text-sm text-muted-foreground py-6">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading your proposal…
            </p>
          )}

          {phase === 'error' && (
            <div className="flex gap-2 items-start text-sm py-2">
              <AlertTriangle className="h-5 w-5 text-amber-600 shrink-0" />
              <p>{error}</p>
            </div>
          )}

          {phase === 'signed' && (
            <div className="text-center space-y-2 py-4">
              <CheckCircle2 className="h-10 w-10 text-green-600 mx-auto" />
              <p className="font-semibold text-lg">Signed — thank you, {form.signerName.trim()}.</p>
              <p className="text-sm text-muted-foreground">
                {proposal?.title}
                {signedTotal != null ? ` · ${formatMoney(signedTotal)}` : ''} is now
                accepted. Skyeline Homes has your signature on file and will be in touch
                with next steps. You can close this page.
              </p>
            </div>
          )}

          {phase === 'form' && proposal && (
            <>
              <div className="rounded-md border p-3 space-y-1">
                <p className="font-semibold">{proposal.title}</p>
                {proposal.projectName && (
                  <p className="text-sm text-muted-foreground">{proposal.projectName}</p>
                )}
                <p className="text-2xl font-bold">{formatMoney(proposal.totalAmount)}</p>
                <p className="text-xs text-muted-foreground">
                  Please review the full proposal Skyeline Homes sent you before
                  signing. This link expires {formatDateMaybe(proposal.expiresAt)} and
                  can be used once.
                </p>
              </div>

              <div className="space-y-1">
                <Label htmlFor="signer-name">Your full name</Label>
                <Input
                  id="signer-name"
                  autoComplete="name"
                  value={form.signerName}
                  onChange={(e) => setField('signerName', e.target.value)}
                  placeholder="e.g. Steve Gardanier"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="typed-signature">
                  Type your full name again — this is your signature
                </Label>
                <Input
                  id="typed-signature"
                  autoComplete="off"
                  className="text-lg italic"
                  value={form.typedSignature}
                  onChange={(e) => setField('typedSignature', e.target.value)}
                  placeholder="Type your full name"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor="signer-email">Email (optional)</Label>
                <Input
                  id="signer-email"
                  type="email"
                  autoComplete="email"
                  value={form.signerEmail}
                  onChange={(e) => setField('signerEmail', e.target.value)}
                  placeholder="you@example.com"
                />
              </div>

              <label className="flex gap-2 items-start text-sm cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={form.consent}
                  onChange={(e) => setField('consent', e.target.checked)}
                />
                <span>
                  I agree to sign this proposal electronically. I understand my typed
                  name above is my signature, that it accepts the proposal total of{' '}
                  {formatMoney(proposal.totalAmount)}, and that Skyeline Homes will
                  record my name, the date and time, and this proposal as signed.
                </span>
              </label>

              {formErrors.length > 0 && (
                <div className="rounded-md border border-red-300 bg-red-50 p-3 text-sm text-red-800 space-y-1">
                  {formErrors.map((e) => (
                    <p key={e}>{e}</p>
                  ))}
                </div>
              )}

              <Button
                className="w-full"
                size="lg"
                disabled={submitting}
                onClick={submit}
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> Signing…
                  </>
                ) : (
                  'Sign proposal'
                )}
              </Button>
              <p className="text-xs text-muted-foreground text-center">
                Not ready, or something looks wrong? Don’t sign — contact Skyeline
                Homes and ask for a corrected proposal.
              </p>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
