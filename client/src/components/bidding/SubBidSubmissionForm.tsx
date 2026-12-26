import { useState, useEffect, useRef } from 'react';
import {
  collection,
  serverTimestamp,
  query,
  where,
  getDocs,
  doc,
  getDoc,
} from 'firebase/firestore';
import {
  ref as storageRef,
  uploadBytesResumable,
  getDownloadURL,
} from 'firebase/storage';
import { db, storage, auth as firebaseAuth } from '@/lib/firebase';
import { useAuth } from '@/hooks/use-auth';
import { useToast } from '@/hooks/use-toast';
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
import { Badge } from '@/components/ui/badge';
import {
  ChevronLeft,
  FileText,
  Send,
  Trash2,
  Plus,
  Shield,
  Building2,
  AlertCircle,
  ExternalLink,
  Paperclip,
  X,
  Loader2,
  Ruler,
  FileUp,
  ListChecks,
} from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import TakeoffStudio from '@/components/takeoff/TakeoffStudio';
import type {
  BidRequest,
  BidLineItem,
  BidInsurance,
  ContractorLicense,
  BidPricing,
} from './types';
import { computeBidPricing } from '@/lib/bidPricing';
import { validateBidSubmission } from '@/lib/bidding/bidValidation';
import { publishedAddendaForTrades } from '@/lib/ssot/addenda';
import type { Addendum } from '@/lib/ssot/types';
import { SsotFileBrowser } from './SsotFileBrowser';

interface AttachedMeasurement {
  id: string;
  type: 'linear' | 'area' | 'count';
  label: string;
  value: number;
  unit: string;
  takeoffId?: string;
  planName?: string;
  pageNumber?: number;
  scaleVerified?: boolean;
}

const newId = () =>
  Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

export function SubBidSubmissionForm({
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
  const coiInputRef = useRef<HTMLInputElement>(null);

  const subId = user?.id?.toString() || user?.email || '';
  // Firebase UID — used as the canonical `subId` field that the portal queries on.
  const firebaseUid = (user as any)?.firebaseUid || user?.id?.toString() || '';

  // Compliance status — loaded for the advisory banner, but per D-016 it is
  // NOT a gate on bid submission. The submit button works for any signed-in
  // sub. Compliance is enforced server-side at AWARD time only.
  const [compliance, setCompliance] = useState<{
    w9Filed?: boolean;
    insuranceCurrent?: boolean;
    agreementSigned?: boolean;
    contractorLicenseNumber?: string;
  }>({});
  useEffect(() => {
    if (!(user as any)?.firebaseUid && !user?.id) return;
    const uid = (user as any)?.firebaseUid || user?.id?.toString();
    if (!uid) return;
    (async () => {
      try {
        const snap = await getDoc(doc(db, 'users', uid));
        if (snap.exists()) {
          const d = snap.data() as any;
          setCompliance({
            w9Filed: !!d.w9Filed,
            insuranceCurrent: !!d.insuranceCurrent,
            agreementSigned: !!d.agreementSigned,
            contractorLicenseNumber:
              typeof d.contractorLicenseNumber === 'string'
                ? d.contractorLicenseNumber.trim()
                : undefined,
          });
        }
      } catch {
        /* ignore */
      }
    })();
  }, [user]);
  const complianceMissing: string[] = [
    !compliance.w9Filed && 'W-9',
    !compliance.insuranceCurrent && 'Insurance',
    !compliance.agreementSigned && 'Subcontractor agreement',
    !compliance.contractorLicenseNumber && 'Contractor license number',
  ].filter(Boolean) as string[];
  // Kept for the banner only — never used to disable the submit button.
  const complianceComplete = complianceMissing.length === 0;

  // Submission path: build line items inside the form, or upload a finished PDF quote.
  const [bidMode, setBidMode] = useState<'lineItems' | 'pdfQuote'>('lineItems');

  // Line items
  const [lines, setLines] = useState<BidLineItem[]>([
    {
      id: newId(),
      description: '',
      qty: 1,
      unit: 'lump sum',
      unitCost: 0,
      total: 0,
    },
  ]);
  const [notes, setNotes] = useState('');

  // Line-item build-up: the sub can layer overhead %, profit (markup) %, and
  // tax % on top of raw line costs to reach their bid number. All default to
  // 0, so a sub who just enters line totals still bids exactly the subtotal.
  const [pricing, setPricing] = useState<BidPricing>({
    markupPct: 0,
    overheadPct: 0,
    taxPct: 0,
  });

  // PDF quote path
  const [quoteFile, setQuoteFile] = useState<{
    name: string;
    url: string;
    storagePath: string;
  } | null>(null);
  const [quoteTotal, setQuoteTotal] = useState<number>(0);
  const [quoteUploading, setQuoteUploading] = useState(false);
  const [quoteProgress, setQuoteProgress] = useState(0);
  const quoteInputRef = useRef<HTMLInputElement>(null);

  // Estimated duration — "a close guess is fine". Required so the GC has a
  // schedulable number when comparing bids. Stored as integer business days.
  const [daysToComplete, setDaysToComplete] = useState<number>(0);

  // Project documents (read-only) — anything attached to the project that subs
  // invited to a bid can reference. Loaded when the form mounts.
  const [projectDocs, setProjectDocs] = useState<
    { id: string; name: string; fileUrl: string; category?: string }[]
  >([]);

  // IA-audit gap #3 — client selections attached to THIS trade by the GC
  // when sending the package. Renders inline so subs bid against the exact
  // brand/finish/spec the client picked instead of guessing. Loaded from
  // projects/{projectId}/selections/{id} using the IDs persisted on the
  // bidRequest doc.
  interface AttachedSelection {
    id: string;
    category?: string;
    productName?: string;
    vendor?: string;
    description?: string;
    imageUrl?: string;
    productUrl?: string;
  }
  const [attachedSelections, setAttachedSelections] = useState<
    AttachedSelection[]
  >([]);

  // Project-level context — address, sqft, scope statement, special
  // considerations. The bid request doc itself only carries the per-trade
  // scope; without these the sub can't really "review as a project" — they
  // just see one trade in isolation.
  const [projectContext, setProjectContext] = useState<{
    address?: string;
    squareFootage?: number;
    estimatedBudget?: number;
    startDate?: string;
    targetCompletion?: string;
    scopeStatement?: string;
    specialConsiderations?: string;
    finishTier?: string;
  } | null>(null);

  // Compliance
  const [insurance, setInsurance] = useState<BidInsurance>({
    carrier: '',
    policyNumber: '',
    expiration: '',
  });
  const [license, setLicense] = useState<ContractorLicense>({
    number: '',
    state: 'UT',
    type: '',
    expiration: '',
  });
  const [agreementAcknowledged, setAgreementAcknowledged] = useState(false);

  const [coiUploading, setCoiUploading] = useState(false);
  const [coiProgress, setCoiProgress] = useState(0);

  const [attachments, setAttachments] = useState<
    { name: string; url: string; storagePath: string }[]
  >([]);
  const [attachUploading, setAttachUploading] = useState(false);
  const [attachProgress, setAttachProgress] = useState(0);

  const [submitting, setSubmitting] = useState(false);

  // SSOT deviations (Addenda) affecting THIS trade. Published-only; the sub must
  // acknowledge them before submitting so a plan-vs-design change can't slip
  // through unpriced (docs/single-source-of-truth-design.md §5).
  const [addenda, setAddenda] = useState<Addendum[]>([]);
  const [addendaAcknowledged, setAddendaAcknowledged] = useState(false);
  useEffect(() => {
    if (!request.projectId || !request.trade) return;
    let cancelled = false;
    (async () => {
      try {
        const found = await publishedAddendaForTrades(request.projectId, [
          request.trade as string,
        ]);
        if (!cancelled) setAddenda(found);
      } catch (e) {
        console.warn('[bid] failed to load addenda', e);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [request.projectId, request.trade]);

  // Takeoff: optional measurements the sub takes against the project's plans
  // and chooses to attach to this bid.
  const [takeoffOpen, setTakeoffOpen] = useState(false);
  const [attachedMeasurements, setAttachedMeasurements] = useState<
    AttachedMeasurement[]
  >([]);

  // Pre-fill from sub's contact profile if available
  useEffect(() => {
    if (!subId) return;
    (async () => {
      try {
        const snap = await getDoc(doc(db, 'contacts', subId));
        if (snap.exists()) {
          const c = snap.data() as any;
          if (c.insurance) setInsurance(c.insurance);
          if (c.contractorLicense) setLicense(c.contractorLicense);
        }
      } catch {
        /* ignore — soft-fail, form still works without pre-fill */
      }
    })();
  }, [subId]);

  // Load all project documents the sub can reference for this bid.
  useEffect(() => {
    if (!request.projectId) return;
    (async () => {
      try {
        const snap = await getDocs(
          query(
            collection(db, 'documents'),
            where('projectId', '==', request.projectId)
          )
        );
        setProjectDocs(
          snap.docs
            .map((d) => {
              const data = d.data() as any;
              return {
                id: d.id,
                name: String(data.name || data.fileName || 'Document'),
                fileUrl: String(data.fileUrl || ''),
                category: data.category,
              };
            })
            .filter((d) => d.fileUrl)
        );
      } catch {
        // Permission errors here just mean the sub can't see project docs;
        // they can still use the plans attached directly to the bid request.
      }
    })();
  }, [request.projectId]);

  // Load attached selections for this trade — uses the bidRequest's
  // attachedSelectionIds array (written by SendBidPackageModal) to fetch each
  // matching projects/{projectId}/selections/{id} doc and flatten the first
  // item's product data for display.
  useEffect(() => {
    if (!request.projectId) return;
    const ids: string[] = Array.isArray((request as any).attachedSelectionIds)
      ? ((request as any).attachedSelectionIds as any[]).filter(
          (x) => typeof x === 'string'
        )
      : [];
    if (ids.length === 0) {
      setAttachedSelections([]);
      return;
    }
    (async () => {
      try {
        // Internal split (Dec 16 2026): subs have no direct selection
        // read — fetch spec-only rows from the API and pick the attached
        // ids. (A sub only receives inSsot rows; unpromoted attached
        // selections simply don't display, same soft-fail as before.)
        const { authFetch } = await import('@/lib/authFetch');
        const res = await authFetch(`/api/projects/${request.projectId}/selections`);
        const rows: any[] = res.ok ? await res.json() : [];
        const byId = new Map(rows.map((r) => [r.id, r]));
        const fetches = ids.map(async (id) => {
          const d = byId.get(id);
          if (!d) return null;
          const items: any[] = Array.isArray(d.items) ? d.items : [];
          const firstItem =
            items.find((i) => i && i.status !== 'removed') || items[0] || {};
          const parts: string[] = [];
          if (firstItem.size) parts.push(String(firstItem.size));
          if (firstItem.tileLayout)
            parts.push(`Layout: ${firstItem.tileLayout}`);
          if (firstItem.grout) parts.push(`Grout: ${firstItem.grout}`);
          if (d.area) parts.push(String(d.area));
          if (d.room) parts.push(String(d.room));
          const sel: AttachedSelection = {
            id,
            category: typeof d.category === 'string' ? d.category : undefined,
            productName:
              typeof firstItem.productName === 'string'
                ? firstItem.productName
                : undefined,
            vendor:
              typeof firstItem.vendor === 'string'
                ? firstItem.vendor
                : undefined,
            description: parts.length > 0 ? parts.join(' · ') : undefined,
            imageUrl:
              Array.isArray(firstItem.imageUrls) && firstItem.imageUrls[0]
                ? String(firstItem.imageUrls[0])
                : undefined,
            productUrl:
              typeof firstItem.productUrl === 'string'
                ? firstItem.productUrl
                : undefined,
          };
          return sel;
        });
        const out = (await Promise.all(fetches)).filter(
          (s): s is AttachedSelection => !!s
        );
        setAttachedSelections(out);
      } catch (e) {
        console.warn('[sub-bid-form] attached selections load failed', e);
      }
    })();
  }, [request.projectId, (request as any).attachedSelectionIds]);

  // Load project-level context (address, sqft, scope statement, special
  // considerations). Without this the sub only sees the per-trade scope —
  // they can't meaningfully bid because they don't know what the *project*
  // is. Soft-fails on permission denial so a sub with read access only to
  // bidRequests still gets the form (just without the project banner).
  useEffect(() => {
    if (!request.projectId) return;
    (async () => {
      try {
        const snap = await getDoc(doc(db, 'projects', request.projectId));
        if (snap.exists()) {
          const d = snap.data() as any;
          setProjectContext({
            address: d.address,
            squareFootage: d.squareFootage,
            estimatedBudget: d.estimatedBudget,
            startDate: d.startDate,
            targetCompletion: d.targetCompletion,
            scopeStatement: d.scopeStatement,
            specialConsiderations: d.specialConsiderations,
            finishTier: d.finishTier,
          });
        }
      } catch (e) {
        console.warn(
          '[sub-bid-form] project context load failed (permission?)',
          e
        );
      }
    })();
  }, [request.projectId]);

  const addLine = () =>
    setLines((l) => [
      ...l,
      {
        id: newId(),
        description: '',
        qty: 1,
        unit: 'lump sum',
        unitCost: 0,
        total: 0,
      },
    ]);
  const removeLine = (id: string) =>
    setLines((l) => l.filter((x) => x.id !== id));
  const updateLine = (id: string, patch: Partial<BidLineItem>) => {
    setLines((l) =>
      l.map((x) => {
        if (x.id !== id) return x;
        const next = { ...x, ...patch };
        next.total = (next.qty || 0) * (next.unitCost || 0);
        return next;
      })
    );
  };

  const subtotal = lines.reduce((s, l) => s + (l.total || 0), 0);
  // Live build-up preview. Mirrors what the server recomputes at submit time
  // (functions/src/bids/bidPricing.ts) so the number shown here IS the bid.
  const pricingSnapshot = computeBidPricing(lines, pricing);
  const hasBuildUp =
    pricing.overheadPct > 0 || pricing.markupPct > 0 || pricing.taxPct > 0;
  const money = (n: number) =>
    n.toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

  const handleCoiUpload = async (file: File) => {
    if (!user) return;
    setCoiUploading(true);
    setCoiProgress(0);
    try {
      const path = `bids/${request.projectId}/${subId}/coi-${Date.now()}-${file.name}`;
      const sref = storageRef(storage, path);
      const task = uploadBytesResumable(sref, file);
      await new Promise<void>((resolve, reject) => {
        task.on(
          'state_changed',
          (snap) =>
            setCoiProgress((snap.bytesTransferred / snap.totalBytes) * 100),
          reject,
          () => resolve()
        );
      });
      const url = await getDownloadURL(sref);
      setInsurance((i) => ({
        ...i,
        certificateUrl: url,
        certificateStoragePath: path,
      }));
      toast({ title: 'Insurance certificate uploaded' });
    } catch (e: any) {
      toast({
        title: 'Upload failed',
        description: e.message,
        variant: 'destructive',
      });
    } finally {
      setCoiUploading(false);
    }
  };

  const handleQuoteUpload = async (file: File) => {
    if (!user) return;
    setQuoteUploading(true);
    setQuoteProgress(0);
    try {
      const path = `bids/${request.projectId}/${subId}/quote-${Date.now()}-${file.name}`;
      const sref = storageRef(storage, path);
      const task = uploadBytesResumable(sref, file);
      await new Promise<void>((resolve, reject) => {
        task.on(
          'state_changed',
          (snap) =>
            setQuoteProgress((snap.bytesTransferred / snap.totalBytes) * 100),
          reject,
          () => resolve()
        );
      });
      const url = await getDownloadURL(sref);
      setQuoteFile({ name: file.name, url, storagePath: path });
      toast({ title: 'Quote PDF uploaded' });
    } catch (e: any) {
      toast({
        title: 'Upload failed',
        description: e.message,
        variant: 'destructive',
      });
    } finally {
      setQuoteUploading(false);
    }
  };

  const handleAttachUpload = async (file: File) => {
    if (!user) return;
    setAttachUploading(true);
    setAttachProgress(0);
    try {
      const path = `bids/${request.projectId}/${subId}/${Date.now()}-${file.name}`;
      const sref = storageRef(storage, path);
      const task = uploadBytesResumable(sref, file);
      await new Promise<void>((resolve, reject) => {
        task.on(
          'state_changed',
          (snap) =>
            setAttachProgress((snap.bytesTransferred / snap.totalBytes) * 100),
          reject,
          () => resolve()
        );
      });
      const url = await getDownloadURL(sref);
      setAttachments((a) => [
        ...a,
        { name: file.name, url, storagePath: path },
      ]);
    } catch (e: any) {
      toast({
        title: 'Upload failed',
        description: e.message,
        variant: 'destructive',
      });
    } finally {
      setAttachUploading(false);
    }
  };

  // Insurance / W-9 / license are NOT validated here — paperwork is an
  // award-time gate (Tyler Dec 16; server enforces it in awardBidRoute).
  // The fields below stay as optional uploads for subs who have them handy.
  const validate = (): string | null =>
    validateBidSubmission({
      bidMode,
      lineDescriptions: lines.map((l) => l.description),
      hasQuoteFile: !!quoteFile,
      quoteTotal,
      daysToComplete,
      agreementAcknowledged,
      addendaCount: addenda.length,
      addendaAcknowledged,
    });

  const handleSubmit = async () => {
    if (!user) return;
    // Per D-016 the compliance gate moved from bid-submit to bid-award. Subs
    // can submit bids any time; Skyeline simply can't AWARD an incomplete sub.
    // (The /api/bids/award endpoint enforces the four-item check server-side.)
    const err = validate();
    if (err) {
      toast({ title: err, variant: 'destructive' });
      return;
    }
    setSubmitting(true);
    try {
      const validLines =
        bidMode === 'lineItems'
          ? lines.filter((l) => l.description.trim())
          : [];
      // Line-item bids get the full build-up (overhead + profit + tax); the
      // server recomputes this from the persisted lines and is authoritative.
      const snapshot = computeBidPricing(validLines, pricing);
      const total = bidMode === 'lineItems' ? snapshot.total : quoteTotal;

      const bidPayload: Record<string, any> = {
        bidRequestId: request.id,
        projectId: request.projectId,
        projectName: request.projectName || '',
        trade: request.trade,
        subContactId: subId,
        // `subUserId` is queried by the sub portal's My Bids tab
        // (onSnapshot where('subUserId','==', effectiveUid)) and is the
        // one authoritative owner the rules + award route trust. Write it
        // as the Firebase UID. `subId` carries the same uid as the legacy
        // owner field (the award route consults it after subUserId).
        subId: firebaseUid,
        // T0-3 DEPENDENCY: `user.id` is the Firebase Auth uid at runtime
        // (see client/src/hooks/use-auth.ts). Before the T0-3 fix this wrote
        // literal "0" for every sub. Downstream (bid match, award emails)
        // expects an opaque uid — keep `.toString()` so the contract is
        // explicit even if the BackendUser.id type ever tightens.
        subUserId: user.id?.toString() || '',
        subName: user.name || 'Unknown',
        subCompany: '',
        subEmail: user.email || '',
        bidMode,
        lineItems: validLines,
        // Raw cost of the lines, before build-up. For pdfQuote mode there are
        // no lines, so subtotal collapses to the flat quote total.
        subtotal: bidMode === 'lineItems' ? snapshot.baseSubtotal : total,
        taxAmount: bidMode === 'lineItems' ? snapshot.taxAmt : 0,
        totalAmount: total,
        // Sub-declared build-up + client-side preview snapshot. The server
        // overwrites pricingSnapshot with its own recompute (immutable record).
        pricing: bidMode === 'lineItems' ? pricing : null,
        pricingSnapshot: bidMode === 'lineItems' ? snapshot : null,
        // Estimated business days from start to finish (sub's best guess —
        // gives the GC a schedulable number when comparing bids).
        daysToComplete: Math.round(daysToComplete),
        notes: notes.trim(),
        attachments,
        attachedMeasurements,
        insurance,
        contractorLicense: license,
        agreementAcknowledged: true,
        agreementAcknowledgedAt: serverTimestamp(),
        // Which plan deviations (Addenda) this bid is confirmed to cover.
        addendaAcknowledged: addenda.map((a) => ({
          addendumId: a.id,
          number: a.number,
        })),
        status: 'received',
        submittedViaPortal: true,
        // Default visibility off — GC must explicitly toggle on for client.
        visibleToClient: false,
        submittedAt: serverTimestamp(),
      };
      if (bidMode === 'pdfQuote' && quoteFile) {
        bidPayload.quoteFile = quoteFile;
      }

      // Primary path: server endpoint that writes the bid AND flips the
      // parent bidRequest.vendors[i].bidStatus — closing the loop so
      // Tyler's dashboard shows accurate per-vendor status. We strip
      // serverTimestamp() sentinels because they can't cross the JSON wire;
      // the server stamps its own submittedAt.
      const apiPayload = { ...bidPayload };
      delete (apiPayload as any).submittedAt;
      delete (apiPayload as any).agreementAcknowledgedAt;

      // SKY-003 round 8 (API-only submission, ChatGPT seventh review,
      // Issue 1): bids are submitted ONLY through /api/bids/submit.
      // The old fallback wrote the bid directly to Firestore when the
      // API was unreachable or rejected the submission — and apiRequest
      // throws on ANY non-2xx response, so an API 403 (unproven
      // invitation) fell through to a direct write whose weaker
      // invitedSubIds check then let the bid in. There is no direct
      // fallback anymore: a failed submission shows an error and the
      // form stays open for retry. Nothing is half-recorded.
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
        console.warn('[SubBidSubmissionForm] /api/bids/submit failed:', apiErr);
      }

      if (!serverWroteIt) {
        throw new Error(
          'Bid could not be submitted — the server could not be reached or rejected the submission. Check your connection and try again. Your bid was not saved.',
        );
      }

      toast({
        title: 'Bid submitted',
        description: `Total: $${total.toLocaleString()}`,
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

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="sm" onClick={onClose} className="gap-1.5">
          <ChevronLeft className="w-4 h-4" /> All requests
        </Button>
      </div>

      {/* Required-field legend */}
      <p className="text-xs text-gray-500">
        Fields marked with <span className="text-red-500 font-bold">*</span> are
        required.
      </p>

      {alreadySubmitted && (
        <Card className="bg-green-50 border-green-200">
          <CardContent className="p-3 text-sm text-green-900 flex items-center gap-2">
            <Shield className="w-4 h-4" />
            You've already submitted a bid for this request. Submitting again
            will create a revised bid.
          </CardContent>
        </Card>
      )}

      {/* Deviations from the base plans (SSOT Addenda) affecting this trade.
          The sub cannot submit until they confirm their bid covers them — this
          is the guard against bidding the plans while a design change is missed. */}
      {addenda.length > 0 && (
        <Card className="border-amber-300 bg-amber-50">
          <CardHeader className="pb-2">
            <CardTitle className="text-base flex items-center gap-2 text-amber-900">
              <AlertCircle className="w-4 h-4" />
              Changes to the plans for {request.trade} — read before bidding
            </CardTitle>
            <CardDescription className="text-amber-800">
              These approved changes affect your scope. Your bid must account
              for them.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            {addenda.map((a) => (
              <div
                key={a.id}
                className="rounded border border-amber-200 bg-white p-2"
              >
                <div className="flex items-center gap-2">
                  <Badge variant="outline" className="text-[10px] shrink-0">
                    Addendum {a.number}
                  </Badge>
                  <span className="font-medium text-sm text-gray-900">
                    {a.title}
                  </span>
                  {a.pricingImpact && (
                    <Badge className="bg-amber-200 text-amber-900 text-[10px] shrink-0">
                      Affects pricing
                    </Badge>
                  )}
                </div>
                {a.description && (
                  <p className="text-xs text-gray-600 mt-1 whitespace-pre-wrap">
                    {a.description}
                  </p>
                )}
              </div>
            ))}
            <label className="flex items-start gap-2 cursor-pointer pt-1 text-sm text-amber-900">
              <input
                type="checkbox"
                className="mt-1"
                checked={addendaAcknowledged}
                onChange={(e) => setAddendaAcknowledged(e.target.checked)}
              />
              <span>
                I’ve reviewed{' '}
                {addenda.length === 1
                  ? 'this change'
                  : `these ${addenda.length} changes`}{' '}
                and my bid includes the revised scope.{' '}
                <span className="text-red-500 font-bold">*</span>
              </span>
            </label>
          </CardContent>
        </Card>
      )}

      {/* Read-only SSOT browser — the current plans/design/selections to bid to. */}
      <SsotFileBrowser projectId={request.projectId} />

      {/* Project context — top-of-form summary so the sub reads this as
          "a project I'm bidding on" not just "one trade in isolation".
          Pulled live from the project doc; soft-fails if the sub can't
          read projects/* (just hides the banner). */}
      {projectContext && (
        <Card className="border-[#C9A96E]/40 bg-[#FFF8E7]/40">
          <CardHeader className="pb-2">
            <CardTitle className="text-base flex items-center gap-2">
              <Building2 className="w-4 h-4 text-[#C9A96E]" />
              {request.projectName || 'Project context'}
            </CardTitle>
            {projectContext.address && (
              <CardDescription className="text-sm">
                {projectContext.address}
              </CardDescription>
            )}
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex flex-wrap gap-x-6 gap-y-1.5 text-xs">
              {projectContext.squareFootage ? (
                <span>
                  <span className="text-gray-500">Size:</span>{' '}
                  <strong>
                    {projectContext.squareFootage.toLocaleString()} sqft
                  </strong>
                </span>
              ) : null}
              {projectContext.estimatedBudget ? (
                <span>
                  <span className="text-gray-500">Budget:</span>{' '}
                  <strong>
                    ${projectContext.estimatedBudget.toLocaleString()}
                  </strong>
                </span>
              ) : null}
              {projectContext.finishTier ? (
                <span>
                  <span className="text-gray-500">Tier:</span>{' '}
                  <strong>{projectContext.finishTier}</strong>
                </span>
              ) : null}
              {projectContext.startDate ? (
                <span>
                  <span className="text-gray-500">Starts:</span>{' '}
                  <strong>{projectContext.startDate}</strong>
                </span>
              ) : null}
              {projectContext.targetCompletion ? (
                <span>
                  <span className="text-gray-500">Target finish:</span>{' '}
                  <strong>{projectContext.targetCompletion}</strong>
                </span>
              ) : null}
            </div>
            {projectContext.scopeStatement && (
              <div>
                <Label className="text-xs uppercase tracking-wide text-gray-500">
                  Project description
                </Label>
                <p className="text-sm text-gray-800 whitespace-pre-wrap mt-0.5">
                  {projectContext.scopeStatement}
                </p>
              </div>
            )}
            {projectContext.specialConsiderations && (
              <div className="bg-amber-50 border border-amber-200 rounded p-2.5">
                <Label className="text-xs uppercase tracking-wide text-amber-700">
                  Special considerations
                </Label>
                <p className="text-sm text-amber-900 whitespace-pre-wrap mt-0.5">
                  {projectContext.specialConsiderations}
                </p>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* Request details */}
      <Card>
        <CardHeader>
          <div className="flex items-start justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2">
                {request.trade}
                <Badge variant="outline">{request.projectName}</Badge>
              </CardTitle>
              <CardDescription>
                Due {request.dueDate} · From {request.invitedByName}
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div>
            <Label className="text-xs uppercase tracking-wide text-gray-500">
              Scope of Work
            </Label>
            <p className="text-sm text-gray-800 whitespace-pre-wrap">
              {request.scope}
            </p>
          </div>
          {request.callouts && (
            <div className="bg-amber-50 border border-amber-200 rounded p-2.5">
              <Label className="text-xs uppercase tracking-wide text-amber-700">
                Special Notes / Callouts
              </Label>
              <p className="text-sm text-amber-900 whitespace-pre-wrap mt-0.5">
                {request.callouts}
              </p>
            </div>
          )}
          {request.plans?.length > 0 && (
            <div>
              <Label className="text-xs uppercase tracking-wide text-gray-500">
                Plans
              </Label>
              <div className="flex flex-wrap gap-1.5 mt-1">
                {request.plans.map((p, i) => (
                  <a
                    key={i}
                    href={p.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-sm text-[#C9A96E] hover:underline border border-[#C9A96E]/30 rounded px-2 py-1 bg-[#FFF8E7]"
                  >
                    <FileText className="w-3.5 h-3.5" />
                    {p.name}
                    <ExternalLink className="w-3 h-3" />
                  </a>
                ))}
              </div>
            </div>
          )}
          {projectDocs.length > 0 && (
            <div>
              <Label className="text-xs uppercase tracking-wide text-gray-500">
                Project Files
              </Label>
              <p className="text-[11px] text-gray-500 mb-1">
                All documents attached to this project — read-only.
              </p>
              <div className="flex flex-wrap gap-1.5">
                {projectDocs.map((d) => (
                  <a
                    key={d.id}
                    href={d.fileUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-sm text-gray-700 hover:text-gray-900 border border-gray-300 rounded px-2 py-1 bg-white"
                  >
                    <FileText className="w-3.5 h-3.5 text-gray-400" />
                    {d.name}
                    {d.category && (
                      <Badge variant="outline" className="text-[10px]">
                        {d.category}
                      </Badge>
                    )}
                    <ExternalLink className="w-3 h-3" />
                  </a>
                ))}
              </div>
            </div>
          )}

          {/* Project Selections for this trade — yellow card mirroring the
              callouts/instructions visual weight. Bidding against the actual
              brand + spec the client picked is what makes the bid useful. */}
          {attachedSelections.length > 0 && (
            <div className="rounded-md border border-amber-200 bg-amber-50/70 p-3">
              <Label className="text-xs uppercase tracking-wide text-amber-700">
                Project Selections for {request.trade} (
                {attachedSelections.length})
              </Label>
              <p className="text-[11px] text-amber-900/80 mb-2">
                Match these brands + specs in your pricing, or call out
                alternates in your notes.
              </p>
              <div className="space-y-2">
                {attachedSelections.map((s) => (
                  <div
                    key={s.id}
                    className="flex items-start gap-3 rounded border border-amber-200/60 bg-white p-2"
                  >
                    {s.imageUrl ? (
                      <img
                        src={s.imageUrl}
                        alt={s.productName || s.category || 'Selection'}
                        className="w-12 h-12 rounded object-cover border border-stone-200 shrink-0"
                      />
                    ) : (
                      <div className="w-12 h-12 rounded bg-stone-100 border border-stone-200 shrink-0" />
                    )}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-medium text-gray-900">
                          {s.productName || s.category || 'Selection'}
                        </span>
                        {s.category && (
                          <Badge variant="outline" className="text-[10px]">
                            {s.category}
                          </Badge>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-xs text-gray-600 mt-0.5">
                        {s.vendor && (
                          <span>
                            <strong>{s.vendor}</strong>
                          </span>
                        )}
                        {s.description && <span>{s.description}</span>}
                      </div>
                      {s.productUrl && (
                        <a
                          href={s.productUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-xs text-amber-800 hover:underline inline-flex items-center gap-1 mt-1"
                        >
                          View product <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Optional: takeoff tool — sub does their own measurements and can
          attach selected ones to this bid. */}
      <Card className="border-[#C9A96E]/40 bg-[#FFF8E7]/30">
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <Ruler className="w-4 h-4 text-[#C9A96E]" />
            Takeoff (Optional)
          </CardTitle>
          <CardDescription>
            Use the takeoff tool to measure on the plans. Anything you measure
            can be attached to your bid so the GC sees the same numbers you used
            to price.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Button
            variant="outline"
            onClick={() => setTakeoffOpen(true)}
            className="border-[#C9A96E] text-[#141414]"
          >
            <Ruler className="w-4 h-4 mr-2" />
            Open Takeoff Tool
          </Button>
          {attachedMeasurements.length > 0 && (
            <div className="border border-[#C9A96E]/30 rounded-lg p-3 bg-white">
              <p className="text-xs uppercase tracking-wide text-gray-500 mb-2">
                Attached to this bid · {attachedMeasurements.length}
              </p>
              <div className="space-y-1.5">
                {attachedMeasurements.map((m, i) => (
                  <div
                    key={m.id}
                    className="flex items-center justify-between gap-2 text-sm"
                  >
                    <span className="truncate text-gray-800">{m.label}</span>
                    <div className="flex items-center gap-2 flex-shrink-0">
                      <Badge variant="secondary" className="font-mono text-xs">
                        {m.value.toLocaleString()} {m.unit}
                      </Badge>
                      <button
                        onClick={() =>
                          setAttachedMeasurements((list) =>
                            list.filter((_, j) => j !== i)
                          )
                        }
                        className="text-gray-400 hover:text-red-600"
                        title="Remove"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Takeoff dialog — full-screen modal hosting the sub-scoped TakeoffStudio */}
      <Dialog open={takeoffOpen} onOpenChange={setTakeoffOpen}>
        <DialogContent className="max-w-7xl w-[calc(100vw-2rem)] h-[90vh] flex flex-col p-0">
          <DialogHeader className="px-4 pt-3 pb-2 border-b">
            <DialogTitle className="flex items-center gap-2">
              <Ruler className="w-4 h-4 text-[#C9A96E]" />
              My Takeoff — {request.trade} · {request.projectName || ''}
            </DialogTitle>
          </DialogHeader>
          <div className="flex-1 overflow-hidden">
            <TakeoffStudio
              projectId={request.projectId}
              projectName={request.projectName}
              scope={{ kind: 'sub', bidRequestId: request.id }}
              seedPlans={[
                ...(request.plans || []).map(p => ({ name: p.name, url: p.url })),
                ...projectDocs
                  .filter(d => /\.pdf($|\?)/i.test(d.name) || /\.pdf($|\?)/i.test(d.fileUrl))
                  .map(d => ({ name: d.name, url: d.fileUrl })),
              ].filter((p, i, arr) => p.url && arr.findIndex(x => x.url === p.url) === i)}
              onAttachToBid={(selected) => {
                // De-dupe by id so attaching twice doesn't double-add.
                setAttachedMeasurements((prev) => {
                  const merged = [...prev];
                  selected.forEach((m) => {
                    const idx = merged.findIndex((p) => p.id === m.id);
                    if (idx >= 0) merged[idx] = m;
                    else merged.push(m);
                  });
                  return merged;
                });
                setTakeoffOpen(false);
              }}
            />
          </div>
        </DialogContent>
      </Dialog>

      {/* Bid input — choose path */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Your Bid</CardTitle>
          <CardDescription>
            Either upload a finished quote PDF or build a line-item bid here.
            Pick whichever fits how you already estimate.
          </CardDescription>
          <div className="flex gap-2 mt-3">
            <Button
              type="button"
              variant={bidMode === 'lineItems' ? 'default' : 'outline'}
              size="sm"
              onClick={() => setBidMode('lineItems')}
              className="gap-1.5"
              style={
                bidMode === 'lineItems'
                  ? { backgroundColor: '#C9A96E', color: '#141414' }
                  : {}
              }
            >
              <ListChecks className="w-4 h-4" />
              Build Estimate
            </Button>
            <Button
              type="button"
              variant={bidMode === 'pdfQuote' ? 'default' : 'outline'}
              size="sm"
              onClick={() => setBidMode('pdfQuote')}
              className="gap-1.5"
              style={
                bidMode === 'pdfQuote'
                  ? { backgroundColor: '#C9A96E', color: '#141414' }
                  : {}
              }
            >
              <FileUp className="w-4 h-4" />
              Upload PDF Quote
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {bidMode === 'pdfQuote' ? (
            <div className="space-y-3">
              <div>
                <Label htmlFor="quote-file">
                  Quote PDF <span className="text-red-500 font-bold">*</span>
                </Label>
                {quoteFile ? (
                  <div className="flex items-center gap-2 mt-1.5 border rounded p-2 bg-gray-50">
                    <FileText className="w-4 h-4 text-gray-500" />
                    <span className="text-sm font-medium flex-1 truncate">
                      {quoteFile.name}
                    </span>
                    <a
                      href={quoteFile.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-xs text-[#C9A96E] hover:underline"
                    >
                      View
                    </a>
                    <button
                      onClick={() => setQuoteFile(null)}
                      className="text-gray-400 hover:text-red-500"
                      title="Remove"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  </div>
                ) : (
                  <div className="mt-1.5">
                    <input
                      ref={quoteInputRef}
                      type="file"
                      accept="application/pdf"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) handleQuoteUpload(f);
                      }}
                    />
                    <Button
                      variant="outline"
                      onClick={() => quoteInputRef.current?.click()}
                      disabled={quoteUploading}
                      className="gap-1.5"
                    >
                      <FileUp className="w-4 h-4" />
                      {quoteUploading
                        ? `Uploading… ${Math.round(quoteProgress)}%`
                        : 'Upload quote PDF'}
                    </Button>
                  </div>
                )}
              </div>
              <div className="max-w-xs">
                <Label htmlFor="quote-total">
                  Total Bid Amount{' '}
                  <span className="text-red-500 font-bold">*</span>
                </Label>
                <div className="relative mt-1.5">
                  <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 text-sm">
                    $
                  </span>
                  <Input
                    id="quote-total"
                    type="number"
                    value={quoteTotal || ''}
                    onChange={(e) =>
                      setQuoteTotal(parseFloat(e.target.value) || 0)
                    }
                    placeholder="0.00"
                    className="pl-6"
                  />
                </div>
                <p className="text-[11px] text-gray-500 mt-1">
                  This is what shows in the GC's bid comparison. Detail lives in
                  the PDF.
                </p>
              </div>
            </div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left border-b text-xs text-gray-500 uppercase">
                      <th className="py-2 pr-2">Description</th>
                      <th className="py-2 pr-2 w-16">Qty</th>
                      <th className="py-2 pr-2 w-24">Unit</th>
                      <th className="py-2 pr-2 w-24 text-right">Unit Cost</th>
                      <th className="py-2 pr-2 w-28 text-right">Total</th>
                      <th className="py-2 w-8"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {lines.map((l) => (
                      <tr key={l.id} className="border-b last:border-0">
                        <td className="py-2 pr-2">
                          <Input
                            value={l.description}
                            onChange={(e) =>
                              updateLine(l.id, { description: e.target.value })
                            }
                            placeholder="Labor / Material / Service"
                            className="h-8 text-sm"
                          />
                        </td>
                        <td className="py-2 pr-2">
                          <Input
                            type="number"
                            value={l.qty || ''}
                            onChange={(e) =>
                              updateLine(l.id, {
                                qty: parseFloat(e.target.value) || 0,
                              })
                            }
                            className="h-8 text-sm"
                          />
                        </td>
                        <td className="py-2 pr-2">
                          <Input
                            value={l.unit}
                            onChange={(e) =>
                              updateLine(l.id, { unit: e.target.value })
                            }
                            className="h-8 text-sm"
                          />
                        </td>
                        <td className="py-2 pr-2">
                          <Input
                            type="number"
                            value={l.unitCost || ''}
                            onChange={(e) =>
                              updateLine(l.id, {
                                unitCost: parseFloat(e.target.value) || 0,
                              })
                            }
                            className="h-8 text-sm text-right"
                          />
                        </td>
                        <td className="py-2 pr-2 text-right font-mono text-gray-700">
                          $
                          {l.total.toLocaleString(undefined, {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })}
                        </td>
                        <td className="py-2">
                          <button
                            onClick={() => removeLine(l.id)}
                            className="text-gray-300 hover:text-red-500"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2">
                      <td colSpan={4} className="py-2 text-right font-semibold">
                        Total
                      </td>
                      <td className="py-2 text-right font-bold text-lg font-mono">
                        $
                        {subtotal.toLocaleString(undefined, {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2,
                        })}
                      </td>
                      <td></td>
                    </tr>
                  </tfoot>
                </table>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={addLine}
                className="mt-2 gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" /> Add line
              </Button>

              {/* Markup / overhead / tax build-up. Optional — leave at 0 to
                  bid the raw subtotal. The GC only ever sees your final total. */}
              <div className="mt-4 rounded-lg border border-[#C9A96E]/40 bg-[#FFF8E7]/40 p-3">
                <p className="text-xs uppercase tracking-wide text-[#8a6a2c] font-semibold mb-2">
                  Markup &amp; Tax (optional)
                </p>
                <p className="text-[11px] text-gray-500 mb-3">
                  Add your overhead, profit, and tax on top of the line costs.
                  Everything shows as one bid total to Skyeline — your rates
                  stay private.
                </p>
                <div className="grid grid-cols-1 min-[480px]:grid-cols-3 gap-3">
                  <div>
                    <Label htmlFor="overhead-pct" className="text-xs">
                      Overhead %
                    </Label>
                    <Input
                      id="overhead-pct"
                      type="number"
                      min={0}
                      step="0.1"
                      value={pricing.overheadPct || ''}
                      onChange={(e) =>
                        setPricing((p) => ({
                          ...p,
                          overheadPct: parseFloat(e.target.value) || 0,
                        }))
                      }
                      placeholder="0"
                      className="h-8 text-sm mt-1"
                    />
                  </div>
                  <div>
                    <Label htmlFor="markup-pct" className="text-xs">
                      Profit / Markup %
                    </Label>
                    <Input
                      id="markup-pct"
                      type="number"
                      min={0}
                      step="0.1"
                      value={pricing.markupPct || ''}
                      onChange={(e) =>
                        setPricing((p) => ({
                          ...p,
                          markupPct: parseFloat(e.target.value) || 0,
                        }))
                      }
                      placeholder="0"
                      className="h-8 text-sm mt-1"
                    />
                  </div>
                  <div>
                    <Label htmlFor="tax-pct" className="text-xs">
                      Tax %
                    </Label>
                    <Input
                      id="tax-pct"
                      type="number"
                      min={0}
                      step="0.01"
                      value={pricing.taxPct || ''}
                      onChange={(e) =>
                        setPricing((p) => ({
                          ...p,
                          taxPct: parseFloat(e.target.value) || 0,
                        }))
                      }
                      placeholder="0"
                      className="h-8 text-sm mt-1"
                    />
                  </div>
                </div>

                <div className="mt-3 border-t border-[#C9A96E]/30 pt-2 space-y-1 text-sm">
                  <div className="flex justify-between text-gray-600">
                    <span>Subtotal (line costs)</span>
                    <span className="font-mono">
                      ${money(pricingSnapshot.baseSubtotal)}
                    </span>
                  </div>
                  {hasBuildUp && (
                    <>
                      {pricing.overheadPct > 0 && (
                        <div className="flex justify-between text-gray-600">
                          <span>Overhead ({pricing.overheadPct}%)</span>
                          <span className="font-mono">
                            ${money(pricingSnapshot.overheadAmt)}
                          </span>
                        </div>
                      )}
                      {pricing.markupPct > 0 && (
                        <div className="flex justify-between text-gray-600">
                          <span>Profit / Markup ({pricing.markupPct}%)</span>
                          <span className="font-mono">
                            ${money(pricingSnapshot.markupAmt)}
                          </span>
                        </div>
                      )}
                      {pricing.taxPct > 0 && (
                        <div className="flex justify-between text-gray-600">
                          <span>Tax ({pricing.taxPct}%)</span>
                          <span className="font-mono">
                            ${money(pricingSnapshot.taxAmt)}
                          </span>
                        </div>
                      )}
                    </>
                  )}
                  <div className="flex justify-between border-t pt-1.5 mt-1.5 font-bold text-[#141414]">
                    <span>Your bid total</span>
                    <span className="font-mono text-lg">
                      ${money(pricingSnapshot.total)}
                    </span>
                  </div>
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Timeline + notes + attachments */}
      <Card>
        <CardContent className="pt-6 space-y-3">
          <div className="max-w-xs">
            <Label htmlFor="days-to-complete">
              Estimated business days from start to finish{' '}
              <span className="text-red-500 font-bold">*</span>
            </Label>
            <Input
              id="days-to-complete"
              type="number"
              min={1}
              step={1}
              value={daysToComplete || ''}
              onChange={(e) =>
                setDaysToComplete(parseInt(e.target.value, 10) || 0)
              }
              placeholder="e.g. 10"
              className="mt-1.5"
            />
            <p className="text-[11px] text-gray-500 mt-1">
              A close guess is fine — the GC uses this to slot your work into
              the schedule.
            </p>
          </div>
          <div>
            <Label htmlFor="notes">
              What's included, what's not (optional)
            </Label>
            <Textarea
              id="notes"
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Anything excluded, conditions, alternates, or assumptions"
            />
          </div>
          <div>
            <Label>Attachments</Label>
            <div className="flex flex-wrap gap-1.5 mb-2">
              {attachments.map((a, i) => (
                <Badge key={i} variant="secondary" className="gap-1">
                  <FileText className="w-3 h-3" /> {a.name}
                  <button
                    onClick={() =>
                      setAttachments((arr) => arr.filter((_, j) => j !== i))
                    }
                  >
                    <X className="w-3 h-3" />
                  </button>
                </Badge>
              ))}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleAttachUpload(f);
              }}
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() => fileInputRef.current?.click()}
              disabled={attachUploading}
              className="gap-1.5"
            >
              <Paperclip className="w-3.5 h-3.5" />
              {attachUploading
                ? `${Math.round(attachProgress)}%`
                : 'Attach file'}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Insurance */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <Shield className="w-4 h-4 text-blue-500" />
            Insurance <span className="text-xs font-normal text-muted-foreground">(optional now)</span>
          </CardTitle>
          <CardDescription className="text-xs">
            Not needed to submit a bid. Skyeline will ask for a current
            Certificate of Insurance only if your bid is awarded — add it now
            if you have it handy.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="ins-carrier">
                Carrier
              </Label>
              <Input
                id="ins-carrier"
                value={insurance.carrier}
                onChange={(e) =>
                  setInsurance((i) => ({ ...i, carrier: e.target.value }))
                }
              />
            </div>
            <div>
              <Label htmlFor="ins-policy">
                Policy #
              </Label>
              <Input
                id="ins-policy"
                value={insurance.policyNumber}
                onChange={(e) =>
                  setInsurance((i) => ({ ...i, policyNumber: e.target.value }))
                }
              />
            </div>
            <div>
              <Label htmlFor="ins-exp">
                Expiration
              </Label>
              <Input
                id="ins-exp"
                type="date"
                value={insurance.expiration}
                onChange={(e) =>
                  setInsurance((i) => ({ ...i, expiration: e.target.value }))
                }
              />
            </div>
            <div>
              <Label>Certificate (COI)</Label>
              <input
                ref={coiInputRef}
                type="file"
                accept="application/pdf,image/*"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleCoiUpload(f);
                }}
              />
              {insurance.certificateUrl ? (
                <div className="flex items-center gap-2 mt-1.5">
                  <Badge variant="secondary" className="gap-1">
                    <FileText className="w-3 h-3" /> Uploaded
                  </Badge>
                  <a
                    href={insurance.certificateUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs text-[#C9A96E] hover:underline"
                  >
                    view
                  </a>
                </div>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => coiInputRef.current?.click()}
                  disabled={coiUploading}
                  className="gap-1.5 mt-1"
                >
                  <Paperclip className="w-3.5 h-3.5" />
                  {coiUploading ? `${Math.round(coiProgress)}%` : 'Upload COI'}
                </Button>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* License */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <Building2 className="w-4 h-4 text-purple-500" />
            Contractor License <span className="text-xs font-normal text-muted-foreground">(optional now)</span>
          </CardTitle>
          <CardDescription className="text-xs">
            Not needed to submit a bid — required before awarded work begins.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 min-[480px]:grid-cols-3 gap-3">
            <div className="col-span-1">
              <Label htmlFor="lic-num">
                License #
              </Label>
              <Input
                id="lic-num"
                value={license.number}
                onChange={(e) =>
                  setLicense((l) => ({ ...l, number: e.target.value }))
                }
              />
            </div>
            <div className="col-span-1">
              <Label htmlFor="lic-state">
                State
              </Label>
              <Input
                id="lic-state"
                value={license.state}
                onChange={(e) =>
                  setLicense((l) => ({ ...l, state: e.target.value }))
                }
              />
            </div>
            <div className="col-span-1">
              <Label htmlFor="lic-exp">Expiration</Label>
              <Input
                id="lic-exp"
                type="date"
                value={license.expiration || ''}
                onChange={(e) =>
                  setLicense((l) => ({ ...l, expiration: e.target.value }))
                }
              />
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Agreement acknowledgment */}
      <Card className="border-amber-300 bg-amber-50">
        <CardContent className="pt-5">
          {/* Use a div+label pair to satisfy jsx-a11y: the visible heading text
              is the accessible label for the checkbox. */}
          <div className="flex items-start gap-3 cursor-pointer">
            <input
              id="agreement-acknowledged-checkbox"
              type="checkbox"
              checked={agreementAcknowledged}
              onChange={(e) => setAgreementAcknowledged(e.target.checked)}
              className="mt-1"
            />
            <label
              htmlFor="agreement-acknowledged-checkbox"
              className="flex-1 cursor-pointer"
            >
              <p className="text-sm font-semibold text-amber-900 flex items-center gap-1.5">
                <AlertCircle className="w-4 h-4" />
                Subcontractor Agreement Acknowledgment
              </p>
              <p className="text-xs text-amber-800 mt-1">
                I acknowledge that <strong>if this bid is awarded</strong>, I
                will be required to sign Skyeline Homes' standard subcontractor
                agreement, provide a current Certificate of Insurance, and meet
                all license and safety requirements
                <strong> before any work begins on site</strong>.
              </p>
            </label>
          </div>
        </CardContent>
      </Card>

      {/* Compliance gate banner — shown when any required doc is missing.
          Submit button is disabled to enforce the policy on the client side;
          server validation should mirror this in a Cloud Function for now. */}
      {/* Advisory banner only — submission is no longer gated on compliance.
          Per D-016 the gate runs server-side at AWARD time instead. */}
      {!complianceComplete && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-amber-700 flex-shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-amber-900">
              Verification needed before Skyeline can award this work
            </p>
            <p className="text-xs text-amber-800 mt-0.5">
              You can submit your bid now. Skyeline can't award the job until
              these are on file: {complianceMissing.join(', ')}.
            </p>
            <a
              href="/subcontractor-portal/compliance"
              className="inline-flex items-center gap-1 text-xs font-semibold text-amber-900 mt-2 hover:underline"
            >
              Open compliance profile <ExternalLink className="w-3 h-3" />
            </a>
          </div>
        </div>
      )}

      {/* Submit */}
      <div className="flex justify-end gap-2 pt-2">
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button
          onClick={handleSubmit}
          disabled={submitting}
          className="gap-2 text-white"
          style={{ backgroundColor: '#22c55e' }}
        >
          {submitting ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Send className="w-4 h-4" />
          )}
          {submitting ? 'Submitting…' : 'Submit Bid'}
        </Button>
      </div>
    </div>
  );
}
