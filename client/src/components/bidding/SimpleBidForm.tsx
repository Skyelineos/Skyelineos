// SimpleBidForm — the one-screen bid submission Tyler asked for (Dec 2026).
//
// Five fields, one optional PDF, one button. That is the whole form.
// Deliberately NOT the full SubBidSubmissionForm: no line items, no pricing
// build-up, no insurance / license / agreement sections. Those are collected
// before AWARD (the D-016 compliance gate lives on /api/bids/award), not at
// submit time — a sub who has to dig up a COI before bidding simply doesn't bid.
//
// Submission path is identical to the full form so nothing downstream changes:
//   1. POST /api/bids/submit (server writes bids/{id} + flips the vendor row
//      on the bid request to 'submitted'). Payload carries
//      submittedViaPortal: true + submissionMethod: 'simple' so the bid
//      shows on both the classic board and the simple board.
//   2. If the API call fails, direct addDoc fallback + fireTrigger, exactly
//      like SubBidSubmissionForm.
// Attachments upload FIRST (before the bid doc exists) under a temp id, so
// no post-submit update is needed — the metadata rides in the submit payload.

import { useState, useRef } from 'react';
import { collection, addDoc, serverTimestamp } from 'firebase/firestore';
import { db, auth as firebaseAuth } from '@/lib/firebase';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { fireTrigger } from '@/lib/notifications';
import { apiRequest } from '@/lib/queryClient';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Send, Paperclip, X, Loader2 } from 'lucide-react';
import type { BidRequest } from './types';
import { uploadBidAttachment } from '@/lib/bidSubmissions/uploadBidAttachment';

export function SimpleBidForm({
  request,
  onClose,
  alreadySubmitted,
  onSubmitSuccess,
}: {
  request: BidRequest;
  onClose: () => void;
  alreadySubmitted: boolean;
  /** Called after a successful submit (in addition to onClose). Lets the
   *  magic-link portal page show a dedicated success screen instead of
   *  navigating away to the portal. */
  onSubmitSuccess?: () => void;
}) {
  const { user } = useAuth();
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [company, setCompany] = useState('');
  const [name, setName] = useState(user?.name || '');
  const [email, setEmail] = useState(user?.email || '');
  const [totalStr, setTotalStr] = useState('');
  const [notes, setNotes] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const parseAmount = (raw: string): number | null => {
    const n = Number(raw.replace(/[$,\s]/g, ''));
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  const handleSubmit = async () => {
    const total = parseAmount(totalStr);
    if (!company.trim() || !name.trim() || !email.trim()) {
      toast({
        title: 'Company, name, and email are required',
        variant: 'destructive',
      });
      return;
    }
    if (total == null) {
      toast({
        title: 'Enter a valid total amount',
        description: 'A number greater than zero, e.g. 48500.',
        variant: 'destructive',
      });
      return;
    }

    setSubmitting(true);
    try {
      // Upload the quote PDF first (temp id as the filename pivot) so the
      // attachment metadata can ride in the submit payload — no post-submit
      // update needed. Upload failure is recoverable: the bid still goes in.
      let attachment: Record<string, any> | null = null;
      let uploadOk = true;
      if (file) {
        try {
          const tempId = crypto.randomUUID();
          const meta = await uploadBidAttachment(
            request.projectId,
            tempId,
            file,
          );
          attachment = {
            name: meta.fileName,
            url: meta.downloadUrl,
            storagePath: meta.storagePath,
            sizeBytes: meta.sizeBytes,
            mimeType: meta.mimeType,
          };
        } catch (e) {
          uploadOk = false;
          console.error('[SimpleBidForm] attachment upload failed', e);
        }
      }

      // pdfQuote shape, mirroring RecordManualBidModal: flat total, no lines.
      const bidPayload: Record<string, any> = {
        bidRequestId: request.id,
        projectId: request.projectId,
        projectName: request.projectName || '',
        trade: request.trade,
        subContactId: request.invitedSubIds?.[0] || '',
        subId: user?.id?.toString() || '',
        subUserId: user?.id?.toString() || '',
        subName: name.trim(),
        subCompany: company.trim(),
        subEmail: email.trim(),
        bidMode: 'pdfQuote',
        lineItems: [],
        subtotal: total,
        totalAmount: total,
        notes: notes.trim(),
        attachments: attachment ? [attachment] : [],
        // Compliance is collected before award, not at submit time (D-016).
        insurance: {},
        contractorLicense: {},
        agreementAcknowledged: false,
        status: 'received',
        submittedViaPortal: true,
        submissionMethod: 'simple',
        visibleToClient: false,
        submittedAt: serverTimestamp(),
      };
      if (attachment) bidPayload.quoteFile = attachment;

      // Primary path: server endpoint writes the bid AND flips the vendor
      // row on the bid request. Strip the serverTimestamp sentinel — it
      // can't cross the JSON wire; the server stamps its own submittedAt.
      const apiPayload = { ...bidPayload };
      delete (apiPayload as any).submittedAt;

      let serverWroteIt = false;
      try {
        if (firebaseAuth.currentUser) {
          const resp = await apiRequest('/api/bids/submit', {
            method: 'POST',
            body: JSON.stringify({
              bidRequestId: request.id,
              projectId: request.projectId,
              bid: apiPayload,
            }),
          });
          if (resp && (resp as any).ok) serverWroteIt = true;
        }
      } catch (apiErr) {
        console.warn(
          '[SimpleBidForm] /api/bids/submit failed, falling back to direct Firestore:',
          apiErr,
        );
      }

      if (!serverWroteIt) {
        // Fallback path: original behavior. The bidRequest vendor row won't
        // flip, but the bid is at least captured and the GC is notified.
        await addDoc(collection(db, 'bids'), bidPayload);
        await fireTrigger({
          kind: 'bid_received',
          projectId: request.projectId,
          targetUserIds: [request.invitedByUserId],
          payload: {
            subName: name.trim(),
            trade: request.trade,
            total: total.toLocaleString(),
            projectName: request.projectName || '',
            link: `/projects/${request.projectId}/bids`,
            bidRequestId: request.id,
          },
        });
      }

      toast({
        title: 'Bid submitted',
        description: `${request.trade} — $${total.toLocaleString()}${
          uploadOk ? '' : ' (quote file did not upload — you can send it separately)'
        }`,
      });
      onSubmitSuccess?.();
      onClose();
    } catch (e: any) {
      toast({
        title: 'Submit failed',
        description: e.message,
        variant: 'destructive',
      });
    } finally {
      setSubmitting(false);
    }
  };

  if (alreadySubmitted) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Bid already submitted</CardTitle>
          <CardDescription>
            You have already submitted a bid for {request.trade} on{' '}
            {request.projectName || 'this project'}. If anything changed,
            contact the GC — they can update your bid.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Submit your bid</CardTitle>
        <CardDescription>
          {request.trade} — {request.projectName || 'Project'}
          {request.dueDate ? ` · Due ${request.dueDate}` : ''}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="simple-bid-company">Company</Label>
          <Input
            id="simple-bid-company"
            value={company}
            onChange={(e) => setCompany(e.target.value)}
            placeholder="Your company name"
          />
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-2">
            <Label htmlFor="simple-bid-name">Your name</Label>
            <Input
              id="simple-bid-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="First and last name"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="simple-bid-email">Email</Label>
            <Input
              id="simple-bid-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@company.com"
            />
          </div>
        </div>
        <div className="space-y-2">
          <Label htmlFor="simple-bid-total">Total bid amount ($)</Label>
          <Input
            id="simple-bid-total"
            inputMode="decimal"
            value={totalStr}
            onChange={(e) => setTotalStr(e.target.value)}
            placeholder="48500"
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="simple-bid-notes">Notes (optional)</Label>
          <Textarea
            id="simple-bid-notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Anything the GC should know — exclusions, lead time, etc."
            rows={3}
          />
        </div>
        <div className="space-y-2">
          <Label>Quote PDF (optional)</Label>
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.jpg,.jpeg,.png,.heic,.webp"
            className="hidden"
            onChange={(e) => setFile(e.target.files?.[0] || null)}
          />
          {file ? (
            <div className="flex items-center gap-2 text-sm">
              <Paperclip className="h-4 w-4 text-gray-500" />
              <span className="truncate">{file.name}</span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                onClick={() => setFile(null)}
                aria-label="Remove file"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="outline"
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip className="h-4 w-4 mr-2" />
              Attach quote PDF
            </Button>
          )}
        </div>
        <p className="text-xs text-gray-500">
          No insurance, license, or agreement needed to submit — those are
          collected before award, not now.
        </p>
        <Button
          onClick={handleSubmit}
          disabled={submitting}
          className="w-full"
        >
          {submitting ? (
            <Loader2 className="h-4 w-4 mr-2 animate-spin" />
          ) : (
            <Send className="h-4 w-4 mr-2" />
          )}
          Submit bid
        </Button>
      </CardContent>
    </Card>
  );
}
