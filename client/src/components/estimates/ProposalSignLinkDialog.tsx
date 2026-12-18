import { useEffect, useState } from 'react';
import { authFetch } from '@/lib/authFetch';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import { useConfirm } from '@/hooks/use-confirm';
import { Check, Copy, FileSignature, Link2Off } from 'lucide-react';
import {
  SIGN_LINK_EXPIRY_OPTIONS,
  apiErrorMessage,
  formatDateMaybe,
} from '@/lib/reviewSign/reviewSign';

/**
 * Staff: create / revoke a proposal sign link for a SENT estimate.
 *
 * POST /api/estimates/:id/sign-link {recipientName?, recipientEmail?,
 * expiresInDays?} → {signUrl, expiresAt}. The link is single-use; creating
 * a new one revokes the old. Nothing is emailed from here — staff copy the
 * link and send it themselves, so no message goes out unapproved.
 * The signature binds to the SAVED proposal: save edits first, or the
 * client signs the old version (and a later change makes signing fail
 * closed until a new link is issued).
 */

export interface SignLinkEstimate {
  id: string;
  title?: string;
  status?: string;
  clientName?: string;
  clientEmail?: string;
}

export function ProposalSignLinkDialog({
  estimate,
  open,
  onClose,
}: {
  estimate: SignLinkEstimate | null;
  open: boolean;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const confirm = useConfirm();
  const [recipientName, setRecipientName] = useState('');
  const [recipientEmail, setRecipientEmail] = useState('');
  const [expiresInDays, setExpiresInDays] = useState<number>(14);
  const [signUrl, setSignUrl] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reset only when the dialog opens for a (different) estimate. Call
  // sites pass an inline estimate object, so depending on its identity
  // would wipe the issued link + typed fields on every parent re-render
  // (Claude check). estimate?.id is the stable key.
  const estimateId = estimate?.id;
  useEffect(() => {
    if (open && estimate) {
      setRecipientName(estimate.clientName ?? '');
      setRecipientEmail(estimate.clientEmail ?? '');
      setExpiresInDays(14);
      setSignUrl(null);
      setExpiresAt(null);
      setCopied(false);
      setError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, estimateId]);

  if (!estimate) return null;

  const create = async () => {
    // Reissue revokes the link already shown — which staff may have
    // already sent. Make that an explicit choice (Claude check).
    if (signUrl) {
      const ok = await confirm({
        title: 'Replace the sign link?',
        description:
          'Creating a new link cancels the current one. If you already sent ' +
          'it to the client, that link will stop working.',
        confirmText: 'Create new link',
      });
      if (!ok) return;
    }
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      const res = await authFetch(`/api/estimates/${estimate.id}/sign-link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipientName: recipientName.trim() || undefined,
          recipientEmail: recipientEmail.trim() || undefined,
          expiresInDays,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(apiErrorMessage(body, res.status, 'Could not create sign link'));
        return;
      }
      setSignUrl(body.signUrl);
      setExpiresAt(body.expiresAt);
    } catch (e: any) {
      setError(e?.message || 'Could not create sign link.');
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await authFetch(`/api/estimates/${estimate.id}/sign-link/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(apiErrorMessage(body, res.status, 'Could not revoke sign link'));
        return;
      }
      setSignUrl(null);
      setExpiresAt(null);
      toast({
        title: body.revoked ? 'Sign link revoked' : 'No live sign link',
        description: body.revoked
          ? 'The old link no longer works.'
          : 'There was no pending link to revoke.',
      });
    } catch (e: any) {
      setError(e?.message || 'Could not revoke sign link.');
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!signUrl) return;
    try {
      await navigator.clipboard.writeText(signUrl);
      setCopied(true);
    } catch {
      // Clipboard blocked — the field is selectable; tell staff plainly.
      toast({ title: 'Copy blocked', description: 'Select the link and copy it manually.' });
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileSignature className="h-5 w-5" /> Proposal sign link
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            {estimate.title ? <strong className="text-foreground">{estimate.title}</strong> : 'This proposal'}{' '}
            — the client opens the link, types their name, and signs. No login
            needed. The link works once, and creating a new one cancels the old.
            Nothing is emailed from here; you send the link yourself.
          </p>
          <p className="text-muted-foreground">
            The link signs the <strong>saved</strong> proposal. Save any edits
            first — if the proposal changes after you send the link, signing
            stops and you will need to issue a new link.
          </p>
          {estimate.status && estimate.status !== 'sent' && (
            <p className="text-amber-700">
              This estimate is “{estimate.status}”, not sent. Send it to the
              client first — a sign link can only be issued for a sent proposal.
            </p>
          )}

          <div className="space-y-1">
            <Label htmlFor="sign-recipient-name">Client name (optional)</Label>
            <Input
              id="sign-recipient-name"
              value={recipientName}
              onChange={(e) => setRecipientName(e.target.value)}
              placeholder="Who will sign"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="sign-recipient-email">Client email (optional, for the record)</Label>
            <Input
              id="sign-recipient-email"
              type="email"
              value={recipientEmail}
              onChange={(e) => setRecipientEmail(e.target.value)}
              placeholder="client@example.com"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="sign-expiry">Link expires in</Label>
            <select
              id="sign-expiry"
              className="border rounded-md p-2 w-full bg-background"
              value={expiresInDays}
              onChange={(e) => setExpiresInDays(Number(e.target.value))}
            >
              {SIGN_LINK_EXPIRY_OPTIONS.map((d) => (
                <option key={d} value={d}>{d} days</option>
              ))}
            </select>
          </div>

          {error && (
            <p className="rounded-md border border-red-300 bg-red-50 p-2 text-red-800">
              {error}
            </p>
          )}

          {signUrl && (
            <div className="space-y-1">
              <Label htmlFor="sign-url">
                Sign link{expiresAt ? ` (expires ${formatDateMaybe(expiresAt)})` : ''}
              </Label>
              <div className="flex gap-2">
                <Input id="sign-url" readOnly value={signUrl} onFocus={(e) => e.target.select()} />
                <Button type="button" variant="outline" onClick={copy}>
                  {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                  {copied ? 'Copied' : 'Copy'}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                Anyone with this link can sign, so send it only to the client.
              </p>
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 flex-wrap">
          <Button type="button" variant="outline" disabled={busy} onClick={revoke}>
            <Link2Off className="h-4 w-4 mr-1.5" /> Revoke link
          </Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            Close
          </Button>
          <Button type="button" disabled={busy} onClick={create}>
            {busy ? 'Working…' : signUrl ? 'Create new link' : 'Create sign link'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
