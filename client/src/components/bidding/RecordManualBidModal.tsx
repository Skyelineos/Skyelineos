// Record Manual Bid Modal
//
// Tyler often receives sub quotes via email (PDF attachment) instead of through
// the magic-link bid portal. This modal is the GC-side affordance that takes
// that emailed quote and writes a proper `bids/{id}` doc so it shows up in the
// leveling matrix alongside portal-submitted bids — same schema, audit-stamped
// with `submissionMethod: 'manual'` so we can tell the source apart later.
//
// Save flow (SKY-003 round 11, Fix 1 — server-side recording):
//   1. POST /api/bids/record-manual — the server validates ownership
//      provenance, creates the bid (status 'pending_review') and flips
//      the vendor row in one batch, and returns the bidId + the
//      computed ownerDisputed stamp. The old direct addDoc stamped
//      ownerDisputed: false for any resolved row, which exposed a
//      competitor's pricing when the row's linkedUserId was an
//      unproven legacy stamp.
//   2. uploadBidAttachment(projectId, bidId, file) — Storage write keyed off
//      the new bidId so the filename is stable
//   3. updateDoc(bid, { attachment, status: 'received' }) — promote to the
//      same status portal-submitted bids land in
//
// If step 2 (upload) fails after step 1 succeeded, we still finalize the
// bid so the GC isn't blocked; the toast surfaces the partial failure
// with actionable copy ("edit the bid later to attach").

import { useState, useRef } from 'react';
import {
  doc, updateDoc,
} from 'firebase/firestore';
import { db, auth } from '@/lib/firebase';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
import { uploadBidAttachment } from '@/lib/bidSubmissions/uploadBidAttachment';
import { uploadBidAttachment as uploadForScan } from '@/lib/bidCompare/uploadBidAttachment';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { FileUp, Loader2, Paperclip, X, AlertCircle, CheckCircle2, ScanLine, Plus, Trash2 } from 'lucide-react';

interface RecordManualBidVendor {
  vendorName: string;
  email?: string;
  phone?: string;
  subContactId?: string;
  linkedUserId?: string;
  bidStatus?: string;
}

interface Props {
  open: boolean;
  onClose: () => void;
  projectId: string;
  projectName?: string;
  bidRequestId: string;
  bidRequestTrade: string;
  vendor: RecordManualBidVendor;
}

const ACCEPT_TYPES = '.pdf,application/pdf,image/*';

export function RecordManualBidModal({
  open,
  onClose,
  projectId,
  projectName,
  bidRequestId,
  bidRequestTrade,
  vendor,
}: Props) {
  const { user } = useAuth();
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [file, setFile] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [totalAmountStr, setTotalAmountStr] = useState('');
  const [inclusions, setInclusions] = useState('');
  const [exclusions, setExclusions] = useState('');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // PDF-import (Dec 16, 2026): AI-extracted fields, staff-reviewed before save.
  const [companyName, setCompanyName] = useState('');
  const [companyAddress, setCompanyAddress] = useState('');
  const [contactEmail, setContactEmail] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [scopeSummary, setScopeSummary] = useState('');
  const [lineItems, setLineItems] = useState<Array<{ description: string; totalStr: string }>>([]);
  const [scanning, setScanning] = useState(false);
  const [scanMeta, setScanMeta] = useState<{ confidence?: string; fileName: string } | null>(null);
  const [scannedUpload, setScannedUpload] = useState<{ file: File; name: string; url: string; storagePath: string; sizeBytes: number; mimeType: string } | null>(null);

  // Hard guard - if the portal beat us to it, refuse to open. We still render
  // the Dialog shell so the user gets clear feedback rather than a silent
  // no-op; the body short-circuits to an "already submitted" hint.
  const alreadySubmitted = vendor.bidStatus === 'submitted';

  const reset = () => {
    setFile(null);
    setDragActive(false);
    setTotalAmountStr('');
    setInclusions('');
    setExclusions('');
    setNotes('');
    setSubmitting(false);
    setCompanyName('');
    setCompanyAddress('');
    setContactEmail('');
    setContactPhone('');
    setScopeSummary('');
    setLineItems([]);
    setScanning(false);
    setScanMeta(null);
    setScannedUpload(null);
  };

  const handleClose = () => {
    if (submitting) return;
    reset();
    onClose();
  };

  const onPickFile = (f: File | null) => {
    if (!f) {
      setFile(null);
      return;
    }
    // 25MB cap matches the storage rule's max + keeps mobile uploads sane.
    if (f.size > 25 * 1024 * 1024) {
      toast({
        title: 'File too large',
        description: 'Max 25 MB - try compressing the PDF or attaching a photo instead.',
        variant: 'destructive',
      });
      return;
    }
    setFile(f);
  };

  const onDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    const f = e.dataTransfer.files?.[0];
    if (f) onPickFile(f);
  };

  const onDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(true);
  };

  const onDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
  };

  const parseAmount = (raw: string): number | null => {
    // Strip commas, $ signs, spaces; allow plain decimal.
    const cleaned = raw.replace(/[$,\s]/g, '');
    if (!cleaned) return null;
    const n = Number(cleaned);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n;
  };

  const lineItemsSum = lineItems.reduce((sum, li) => sum + (parseAmount(li.totalStr) ?? 0), 0);
  const parsedTotal = parseAmount(totalAmountStr);
  const totalMismatch =
    lineItems.length > 0 && parsedTotal != null &&
    Math.abs(lineItemsSum - parsedTotal) > Math.max(1, parsedTotal * 0.005);

  // Upload the quote to the project's bid-compare folder and run the
  // existing AI extraction route, then prefill the form for staff
  // review. Any failure (including AI not configured server-side)
  // falls back to plain manual entry — the file stays attached.
  const handleScan = async () => {
    if (!file || scanning) return;
    setScanning(true);
    try {
      const idToken = await auth.currentUser?.getIdToken();
      if (!idToken) throw new Error('Sign in required');
      const uploaded = await uploadForScan(projectId, file, 'bid');
      setScannedUpload({
        file,
        name: uploaded.fileName,
        url: uploaded.url,
        storagePath: uploaded.storagePath,
        sizeBytes: uploaded.sizeBytes,
        mimeType: uploaded.mimeType,
      });
      const res = await fetch('/api/bid-compare/extract-bid', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
        body: JSON.stringify({ projectId, storagePath: uploaded.storagePath, mimeType: uploaded.mimeType }),
      });
      const data = await res.json().catch(() => ({} as any));
      if (!res.ok || !data?.bid) throw new Error(data?.error || 'AI scan failed');
      const bid = data.bid;
      if (bid.vendor_name) setCompanyName(bid.vendor_name);
      if (bid.vendor_address) setCompanyAddress(bid.vendor_address);
      if (bid.vendor_email) setContactEmail(bid.vendor_email);
      if (bid.vendor_phone) setContactPhone(bid.vendor_phone);
      if (bid.scope_summary) setScopeSummary(bid.scope_summary);
      if (typeof bid.base_bid_total === 'number' && bid.base_bid_total > 0) {
        setTotalAmountStr(String(bid.base_bid_total));
      }
      if (Array.isArray(bid.inclusions) && bid.inclusions.length) {
        setInclusions(bid.inclusions.join('\n'));
      }
      if (Array.isArray(bid.exclusions) && bid.exclusions.length) {
        setExclusions(bid.exclusions.join('\n'));
      }
      if (Array.isArray(bid.line_items) && bid.line_items.length) {
        setLineItems(bid.line_items.map((li: any) => ({
          description: li.description || '',
          totalStr: li.total != null ? String(li.total) : '',
        })));
      }
      const extraNotes = [bid.bid_validity ? `Bid validity: ${bid.bid_validity}` : '',
        bid.payment_terms ? `Payment terms: ${bid.payment_terms}` : '',
        bid.lead_time ? `Lead time: ${bid.lead_time}` : '',
        bid.notes || ''].filter(Boolean).join('\n');
      if (extraNotes) setNotes(extraNotes);
      setScanMeta({ confidence: bid.confidence, fileName: file.name });
      toast({
        title: 'PDF scanned — review the fields',
        description: `Extracted ${bid.vendor_name || 'bid'}${bid.base_bid_total ? ` at $${Number(bid.base_bid_total).toLocaleString()}` : ''}. Correct anything wrong before saving.`,
      });
    } catch (e: any) {
      toast({
        title: 'AI scan unavailable — enter manually',
        description: `${e?.message || 'Scan failed'}. The file is still attached; fill the fields by hand.`,
        variant: 'destructive',
      });
    } finally {
      setScanning(false);
    }
  };

  const handleSubmit = async () => {
    if (!user) {
      toast({ title: 'Sign in required', variant: 'destructive' });
      return;
    }
    const total = parseAmount(totalAmountStr);
    if (total == null) {
      toast({ title: 'Enter a valid total amount', variant: 'destructive' });
      return;
    }

    setSubmitting(true);

    // Step 1 - record the bid server-side (SKY-003 round 11, Fix 1).
    // POST /api/bids/record-manual validates ownership provenance,
    // creates the bid (status 'pending_review') and flips the vendor
    // row in one batch. It returns the bidId — the stable key for the
    // attachment filename — and the computed ownerDisputed stamp, so
    // the modal can tell the GC when a bid was held as disputed.
    let bidId: string | null = null;
    let ownerDisputed = false;
    try {
      const idToken = await auth.currentUser?.getIdToken();
      if (!idToken) {
        toast({ title: 'Sign in required', variant: 'destructive' });
        setSubmitting(false);
        return;
      }
      const recordRes = await fetch('/api/bids/record-manual', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          bidRequestId,
          projectId,
          projectName: projectName || '',
          trade: bidRequestTrade,
          vendor: {
            subContactId: vendor.subContactId || '',
            linkedUserId: vendor.linkedUserId || '',
            vendorName: vendor.vendorName || 'Unknown',
            email: contactEmail.trim() || vendor.email || '',
            phone: contactPhone.trim() || vendor.phone || '',
          },
          companyName: companyName.trim(),
          companyAddress: companyAddress.trim(),
          scopeSummary: scopeSummary.trim(),
          lineItems: lineItems
            .filter(li => li.description.trim())
            .map(li => ({
              description: li.description.trim(),
              qty: 1,
              unit: 'lump sum',
              unitCost: parseAmount(li.totalStr) ?? 0,
              total: parseAmount(li.totalStr) ?? 0,
            })),
          ...(scanMeta ? { extraction: { source: 'pdf_ai', confidence: scanMeta.confidence, fileName: scanMeta.fileName } } : {}),
          totalAmount: total,
          notes: notes.trim(),
          inclusions: inclusions.trim(),
          exclusions: exclusions.trim(),
        }),
      });
      const recordData = await recordRes.json().catch(() => ({} as any));
      if (!recordRes.ok || !recordData?.ok || !recordData?.bidId) {
        throw new Error(recordData?.error || 'Could not record bid');
      }
      bidId = recordData.bidId;
      ownerDisputed = recordData.ownerDisputed === true;
      // From this point bidId is guaranteed non-null; capture it in a const
      // so TS narrowing survives across await points.
      const newBidId: string = recordData.bidId;

      // Step 2 - upload file (if any). Failure here is recoverable: we still
      // promote the bid to 'received' and flip the vendor status; the GC can
      // edit the bid later to attach the missing file.
      let uploadOk = true;
      let uploadErr: any = null;
      let attachment: Record<string, any> | null = null;
      if (file && scannedUpload && scannedUpload.file === file) {
        attachment = {
          name: scannedUpload.name,
          url: scannedUpload.url,
          storagePath: scannedUpload.storagePath,
          sizeBytes: scannedUpload.sizeBytes,
          mimeType: scannedUpload.mimeType,
        };
      } else if (file) {
        try {
          const meta = await uploadBidAttachment(projectId, newBidId, file);
          attachment = {
            name: meta.fileName,
            url: meta.downloadUrl,
            storagePath: meta.storagePath,
            sizeBytes: meta.sizeBytes,
            mimeType: meta.mimeType,
          };
        } catch (e) {
          uploadOk = false;
          uploadErr = e;
          // eslint-disable-next-line no-console
          console.error('[RecordManualBidModal] attachment upload failed', e);
        }
      }

      // Step 3 - finalize the bid doc. Always run, even on upload failure,
      // so the GC can see the bid total in the matrix.
      const finalPatch: Record<string, any> = {
        status: 'received',
      };
      if (attachment) {
        finalPatch.attachment = attachment;
        finalPatch.attachments = [attachment];
        finalPatch.quoteFile = attachment;
      }
      await updateDoc(doc(db, 'bids', newBidId), finalPatch);

      // (Step 4 — the vendor-row flip — now happens server-side in
      // /api/bids/record-manual, in the same batch as the bid create.)

      if (!uploadOk) {
        toast({
          title: 'Bid saved, file upload failed',
          description: `${vendor.vendorName}'s bid was recorded but the attachment didn't upload. You can edit the bid later to attach the file. (${uploadErr?.message || 'Unknown error'})`,
          variant: 'destructive',
        });
      } else if (ownerDisputed) {
        // SKY-003 round 11 (Fix 1): the vendor's ownership could not
        // be verified, so the server held the bid as staff-only. Say
        // so plainly — the GC needs to reconcile it before it can be
        // leveled or awarded.
        toast({
          title: 'Bid recorded — held for staff review',
          description: `${vendor.vendorName} - $${total.toLocaleString()}${file ? ' - file attached' : ''} — the vendor's ownership couldn't be verified, so the bid is staff-only until reconciled.`,
        });
      } else {
        toast({
          title: 'Bid recorded',
          description: `${vendor.vendorName} - $${total.toLocaleString()}${file ? ' - file attached' : ''}`,
        });
      }
      reset();
      onClose();
    } catch (e: any) {
      toast({
        title: 'Could not record bid',
        description: e?.message || String(e),
        variant: 'destructive',
      });
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={o => { if (!o) handleClose(); }}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileUp className="w-5 h-5 text-[#C9A96E]" />
            Record bid manually
          </DialogTitle>
          <DialogDescription>
            Recording bid from <strong>{vendor.vendorName}</strong> for{' '}
            <strong>{bidRequestTrade}</strong>
            {projectName ? <> on <strong>{projectName}</strong></> : null}.
          </DialogDescription>
        </DialogHeader>

        {alreadySubmitted ? (
          <div className="flex items-start gap-2 p-3 rounded border border-green-200 bg-green-50 text-sm text-green-900">
            <CheckCircle2 className="w-4 h-4 flex-shrink-0 mt-0.5" />
            <div>
              <p className="font-medium">This sub has already submitted a bid</p>
              <p className="text-xs mt-0.5">
                {vendor.vendorName} responded via the portal. Recording manually would create a
                duplicate - open the existing bid in the leveling matrix to view or edit it.
              </p>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {/* File upload - drag-drop + click-to-pick */}
            <div>
              <Label className="text-sm">Quote file (PDF or photo)</Label>
              <div
                onDrop={onDrop}
                onDragOver={onDragOver}
                onDragLeave={onDragLeave}
                onClick={() => fileInputRef.current?.click()}
                className={`mt-1.5 rounded-md border-2 border-dashed p-4 text-center cursor-pointer transition-colors ${
                  dragActive
                    ? 'border-[#C9A96E] bg-amber-50/50'
                    : file
                    ? 'border-green-400 bg-green-50/40'
                    : 'border-gray-300 hover:border-[#C9A96E] hover:bg-amber-50/30'
                }`}
              >
                {file ? (
                  <div className="flex items-center justify-center gap-2 text-sm">
                    <Paperclip className="w-4 h-4 text-green-600" />
                    <span className="font-medium text-gray-900 truncate max-w-[260px]">{file.name}</span>
                    <span className="text-xs text-gray-500">({(file.size / 1024).toFixed(0)} KB)</span>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); onPickFile(null); }}
                      className="text-gray-400 hover:text-red-600"
                      aria-label="Remove file"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ) : (
                  <div className="space-y-1">
                    <FileUp className="w-6 h-6 mx-auto text-gray-400" />
                    <p className="text-sm text-gray-600">
                      Drop the quote PDF or photo here, or <span className="text-[#C9A96E] font-medium">browse</span>
                    </p>
                    <p className="text-[11px] text-gray-400">.pdf or any image - up to 25 MB</p>
                  </div>
                )}
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept={ACCEPT_TYPES}
                className="hidden"
                onChange={e => onPickFile(e.target.files?.[0] || null)}
              />
            </div>


            {/* AI scan */}
            {file && (
              <Button
                type="button"
                variant="outline"
                onClick={handleScan}
                disabled={scanning || submitting}
                className="w-full gap-1.5"
              >
                {scanning ? <Loader2 className="w-4 h-4 animate-spin" /> : <ScanLine className="w-4 h-4" />}
                {scanning ? 'Scanning PDF…' : scanMeta ? 'Re-scan PDF with AI' : 'Scan PDF with AI — auto-fill fields'}
              </Button>
            )}
            {scanMeta && (
              <p className="text-xs text-green-700">
                Scanned {scanMeta.fileName}{scanMeta.confidence ? ` (confidence: ${scanMeta.confidence})` : ''} — review and correct below before saving.
              </p>
            )}

            {/* Total amount */}
            <div>
              <Label htmlFor="manual-bid-total" className="text-sm">
                Total amount <span className="text-red-500">*</span>
              </Label>
              <div className="relative mt-1.5">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 text-sm">$</span>
                <Input
                  id="manual-bid-total"
                  type="text"
                  inputMode="decimal"
                  placeholder="125,000"
                  value={totalAmountStr}
                  onChange={e => setTotalAmountStr(e.target.value)}
                  className="pl-7"
                />
              </div>
            </div>


            {/* Company / contact (from PDF scan or typed) */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="manual-bid-company" className="text-sm">Company</Label>
                <Input id="manual-bid-company" value={companyName} onChange={e => setCompanyName(e.target.value)} placeholder="Company on the quote" className="mt-1.5" />
              </div>
              <div>
                <Label htmlFor="manual-bid-company-address" className="text-sm">Company address</Label>
                <Input id="manual-bid-company-address" value={companyAddress} onChange={e => setCompanyAddress(e.target.value)} placeholder="Address on letterhead" className="mt-1.5" />
              </div>
              <div>
                <Label htmlFor="manual-bid-contact-email" className="text-sm">Contact email</Label>
                <Input id="manual-bid-contact-email" value={contactEmail} onChange={e => setContactEmail(e.target.value)} placeholder={vendor.email || 'email'} className="mt-1.5" />
              </div>
              <div>
                <Label htmlFor="manual-bid-contact-phone" className="text-sm">Contact phone</Label>
                <Input id="manual-bid-contact-phone" value={contactPhone} onChange={e => setContactPhone(e.target.value)} placeholder={vendor.phone || 'phone'} className="mt-1.5" />
              </div>
            </div>

            {/* Scope summary */}
            <div>
              <Label htmlFor="manual-bid-scope" className="text-sm">Scope summary</Label>
              <Textarea
                id="manual-bid-scope"
                placeholder="What this bid covers, in a sentence or two"
                value={scopeSummary}
                onChange={e => setScopeSummary(e.target.value)}
                rows={2}
                className="mt-1.5"
              />
            </div>

            {/* Line items for apples-to-apples leveling */}
            <div>
              <div className="flex items-center justify-between">
                <Label className="text-sm">Line items (for side-by-side comparison)</Label>
                <Button type="button" variant="ghost" size="sm" className="gap-1 h-7"
                  onClick={() => setLineItems([...lineItems, { description: '', totalStr: '' }])}>
                  <Plus className="w-3.5 h-3.5" /> Add line
                </Button>
              </div>
              {lineItems.length === 0 && (
                <p className="text-xs text-gray-400 mt-1">No line items — scan the PDF or add lines so this bid levels against the others.</p>
              )}
              <div className="space-y-2 mt-1.5">
                {lineItems.map((li, i) => (
                  <div key={i} className="flex gap-2">
                    <Input
                      value={li.description}
                      placeholder="Description"
                      onChange={e => setLineItems(lineItems.map((x, j) => j === i ? { ...x, description: e.target.value } : x))}
                      className="flex-1"
                    />
                    <div className="relative w-36">
                      <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-500 text-sm">$</span>
                      <Input
                        value={li.totalStr}
                        inputMode="decimal"
                        placeholder="0"
                        onChange={e => setLineItems(lineItems.map((x, j) => j === i ? { ...x, totalStr: e.target.value } : x))}
                        className="pl-6"
                      />
                    </div>
                    <button type="button" aria-label="Remove line"
                      onClick={() => setLineItems(lineItems.filter((_, j) => j !== i))}
                      className="text-gray-400 hover:text-red-600">
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
              {lineItems.length > 0 && (
                <p className={`text-xs mt-1.5 ${totalMismatch ? 'text-red-600 font-medium' : 'text-gray-500'}`}>
                  Line items add up to ${lineItemsSum.toLocaleString()}
                  {parsedTotal != null && totalMismatch
                    ? ` — that does NOT match the $${parsedTotal.toLocaleString()} total. Check for a missed line, tax, or a misread number before saving.`
                    : parsedTotal != null ? ' — matches the total.' : '.'}
                </p>
              )}
            </div>

            {/* Inclusions */}
            <div>
              <Label htmlFor="manual-bid-inclusions" className="text-sm">Inclusions</Label>
              <Textarea
                id="manual-bid-inclusions"
                placeholder="What's covered in this number (materials, labor, specific scope items...)"
                value={inclusions}
                onChange={e => setInclusions(e.target.value)}
                rows={3}
                className="mt-1.5"
              />
            </div>

            {/* Exclusions */}
            <div>
              <Label htmlFor="manual-bid-exclusions" className="text-sm">Exclusions</Label>
              <Textarea
                id="manual-bid-exclusions"
                placeholder="What's NOT in this number (permits, finishes, allowances...)"
                value={exclusions}
                onChange={e => setExclusions(e.target.value)}
                rows={3}
                className="mt-1.5"
              />
            </div>

            {/* Notes */}
            <div>
              <Label htmlFor="manual-bid-notes" className="text-sm">Notes</Label>
              <Textarea
                id="manual-bid-notes"
                placeholder="Anything else worth saving with the bid"
                value={notes}
                onChange={e => setNotes(e.target.value)}
                rows={2}
                className="mt-1.5"
              />
            </div>

            <div className="flex items-start gap-2 p-2.5 rounded border border-amber-200 bg-amber-50 text-amber-900 text-xs">
              <AlertCircle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
              <span>
                This bid will be saved as if {vendor.vendorName} had submitted it via the portal,
                with an audit stamp showing you recorded it manually.
              </span>
            </div>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={handleClose} disabled={submitting}>
            {alreadySubmitted ? 'Close' : 'Cancel'}
          </Button>
          {!alreadySubmitted && (
            <Button
              onClick={handleSubmit}
              disabled={submitting}
              className="gap-1.5 text-white"
              style={{ backgroundColor: '#C9A96E' }}
            >
              {submitting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FileUp className="w-3.5 h-3.5" />}
              Save bid
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
