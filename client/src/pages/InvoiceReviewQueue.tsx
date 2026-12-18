import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { collection, getDocs } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { authFetch } from '@/lib/authFetch';
import { AppLayout } from '@/components/layout/AppLayout';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { useToast } from '@/hooks/use-toast';
import { useConfirm } from '@/hooks/use-confirm';
import {
  AlertTriangle,
  CheckCircle2,
  Inbox,
  Pencil,
  RefreshCw,
  Search,
  XCircle,
} from 'lucide-react';
import {
  REVIEW_STATUSES,
  REVIEW_STATUS_LABELS,
  apiErrorMessage,
  buildEditPayload,
  confidenceLabel,
  formatDateMaybe,
  formatMoney,
  itemToEditForm,
  jobLabel,
  matchesReviewSearch,
  sourceLabel,
  validateReviewForm,
  type ReviewEditForm,
  type ReviewItem,
  type ReviewStatus,
} from '@/lib/reviewSign/reviewSign';

/**
 * Invoice review queue — staff only (admin/gc; server enforces the same).
 *
 * AI-read invoices (Gmail scan, bill scan, AI Inbox) land here as
 * pending_review. NOTHING is a payable until a human approves; approving
 * creates an unpaid AP invoice (it does not pay anyone). Rejecting creates
 * nothing. Job unknown stays unknown — pick a job here or assign it later
 * in Accounts Payable; the UI never guesses.
 *
 * API: GET/POST/PATCH /api/ap/review-queue + /:id/approve|reject
 * (functions/src/ap/invoiceReviewQueue.ts), via authFetch.
 */

interface ProjectRef {
  id: string;
  name: string;
}

async function apiJson(path: string, init: RequestInit = {}): Promise<any> {
  const res = await authFetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(apiErrorMessage(body, res.status, 'Request failed'));
  return body;
}

export default function InvoiceReviewQueue() {
  const { toast } = useToast();
  const confirm = useConfirm();
  const [status, setStatus] = useState<ReviewStatus>('pending_review');
  const [items, setItems] = useState<ReviewItem[]>([]);
  const [projects, setProjects] = useState<ProjectRef[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<ReviewEditForm | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  // Sequence guard: fast tab switches must not let a slower earlier
  // response overwrite the active tab's rows (Claude check).
  const loadSeq = useRef(0);
  const load = useCallback(async (s: ReviewStatus) => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setLoadError(null);
    try {
      const body = await apiJson(`/api/ap/review-queue?status=${s}&limit=200`);
      if (seq !== loadSeq.current) return;
      setItems(Array.isArray(body.items) ? body.items : []);
    } catch (e: any) {
      if (seq !== loadSeq.current) return;
      setItems([]);
      setLoadError(e?.message || 'Could not load the review queue.');
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    load(status);
    setEditingId(null);
    setForm(null);
    setRejectingId(null);
  }, [status, load]);

  // Project picker options (name shape mirrors the server's project refs).
  // Failure is non-fatal: job can stay unknown and be assigned later.
  useEffect(() => {
    getDocs(collection(db, 'projects'))
      .then((snap) => {
        const refs = snap.docs
          .map((d) => {
            const data = d.data() as any;
            return { id: d.id, name: String(data?.name || data?.projectName || '') };
          })
          .filter((p) => p.name)
          .sort((a, b) => a.name.localeCompare(b.name));
        setProjects(refs);
      })
      .catch(() => setProjects([]));
  }, []);

  const visible = useMemo(
    () => items.filter((i) => matchesReviewSearch(i, search)),
    [items, search],
  );
  const pendingTotal = useMemo(
    () =>
      status === 'pending_review'
        ? items.reduce((sum, i) => sum + (i.amount ?? 0), 0)
        : null,
    [items, status],
  );

  const startEdit = (item: ReviewItem) => {
    setEditingId(item.id);
    setForm(itemToEditForm(item));
    setRejectingId(null);
  };

  const setField = (key: keyof ReviewEditForm, value: string) =>
    setForm((f) => (f ? { ...f, [key]: value } : f));

  /** Current edits for an item: the open form if editing it, else stored. */
  const formFor = (item: ReviewItem): ReviewEditForm =>
    editingId === item.id && form ? form : itemToEditForm(item);

  const saveEdits = async (item: ReviewItem) => {
    const f = formFor(item);
    const errors = validateReviewForm(f, { forApprove: false });
    if (errors.length) {
      toast({ title: errors[0], variant: 'destructive' });
      return;
    }
    setBusyId(item.id);
    try {
      const body = await apiJson(`/api/ap/review-queue/${item.id}`, {
        method: 'PATCH',
        body: JSON.stringify(buildEditPayload(f)),
      });
      setItems((prev) => prev.map((i) => (i.id === item.id ? body.item : i)));
      setEditingId(null);
      setForm(null);
      toast({ title: 'Edits saved', description: 'Still pending — not a payable yet.' });
    } catch (e: any) {
      toast({ title: 'Could not save edits', description: e.message, variant: 'destructive' });
    } finally {
      setBusyId(null);
    }
  };

  const approve = async (item: ReviewItem) => {
    const f = formFor(item);
    const errors = validateReviewForm(f, { forApprove: true });
    if (errors.length) {
      toast({ title: errors[0], variant: 'destructive' });
      if (editingId !== item.id) startEdit(item);
      return;
    }
    const payload = buildEditPayload(f);
    // Honest job line: with no project picked, a job name that exactly
    // matches one project is stamped by the server; otherwise unknown.
    const jobLine = payload.projectId
      ? f.jobName || 'assigned'
      : payload.jobName
        ? `“${payload.jobName}” as read — assigned only if it exactly matches one job, otherwise unknown`
        : 'unknown (assign later in Accounts Payable)';
    const ok = await confirm({
      title: 'Approve this invoice?',
      description:
        `${payload.vendor} — ${formatMoney(payload.amount)}` +
        `${payload.invoiceNumber ? ` · #${payload.invoiceNumber}` : ''}\n` +
        `Job: ${jobLine}\n\n` +
        'This creates an unpaid AP invoice. It does not pay the vendor.',
      confirmText: 'Approve',
    });
    if (!ok) return;
    setBusyId(item.id);
    try {
      const body = await apiJson(`/api/ap/review-queue/${item.id}/approve`, {
        method: 'POST',
        body: JSON.stringify({ edits: payload }),
      });
      setItems((prev) => prev.filter((i) => i.id !== item.id));
      setEditingId(null);
      setForm(null);
      toast({
        title: body.alreadyApproved ? 'Already approved' : 'Approved',
        description: 'Now an unpaid invoice in Accounts Payable.',
      });
    } catch (e: any) {
      toast({ title: 'Could not approve', description: e.message, variant: 'destructive' });
    } finally {
      setBusyId(null);
    }
  };

  const reject = async (item: ReviewItem) => {
    setBusyId(item.id);
    try {
      await apiJson(`/api/ap/review-queue/${item.id}/reject`, {
        method: 'POST',
        body: JSON.stringify({ reason: rejectReason.trim() || undefined }),
      });
      setItems((prev) => prev.filter((i) => i.id !== item.id));
      setRejectingId(null);
      setRejectReason('');
      toast({ title: 'Rejected', description: 'Nothing was created.' });
    } catch (e: any) {
      toast({ title: 'Could not reject', description: e.message, variant: 'destructive' });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <AppLayout>
      <div className="p-3 sm:p-6 space-y-4 max-w-5xl mx-auto">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <h1 className="text-2xl font-bold flex items-center gap-2">
              <Inbox className="h-6 w-6" /> Invoice Review
            </h1>
            <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
              Invoices read by AI wait here for a human. Approving creates an{' '}
              <strong>unpaid</strong> invoice in Accounts Payable — it does not
              pay anyone. Rejecting creates nothing. If the job is unknown,
              leave it unknown and assign it later; never guess.
            </p>
          </div>
          <Button variant="outline" onClick={() => load(status)} disabled={loading}>
            <RefreshCw className={`h-4 w-4 mr-1.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
        </div>

        <div className="flex gap-2 flex-wrap items-center">
          {REVIEW_STATUSES.map((s) => (
            <Button
              key={s}
              variant={status === s ? 'default' : 'outline'}
              onClick={() => setStatus(s)}
            >
              {REVIEW_STATUS_LABELS[s]}
              {s === status && !loading ? ` (${items.length})` : ''}
            </Button>
          ))}
          <div className="relative flex-1 min-w-48">
            <Search className="h-4 w-4 absolute left-2.5 top-2.5 text-muted-foreground" />
            <Input
              className="pl-8"
              placeholder="Search vendor, invoice #, job…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Search review queue"
            />
          </div>
        </div>

        {pendingTotal != null && items.length > 0 && (
          <p className="text-sm text-muted-foreground">
            {items.length} waiting · {formatMoney(pendingTotal)} total read by AI
            (not owed until you approve each one)
            {items.length >= 200 ? ' · showing the newest 200 — clear some to see older ones' : ''}
          </p>
        )}

        {loadError && (
          <Card className="border-red-300">
            <CardContent className="p-4 flex gap-2 items-start text-sm">
              <AlertTriangle className="h-4 w-4 text-red-600 mt-0.5 shrink-0" />
              <span>
                {loadError}{' '}
                <button className="underline" onClick={() => load(status)}>
                  Try again
                </button>
              </span>
            </CardContent>
          </Card>
        )}

        {loading ? (
          <p className="text-sm text-muted-foreground py-8 text-center">Loading…</p>
        ) : visible.length === 0 && !loadError ? (
          <Card>
            <CardContent className="p-8 text-center text-sm text-muted-foreground">
              {search
                ? 'Nothing matches that search.'
                : status === 'pending_review'
                  ? 'Nothing waiting. New AI-read invoices will show up here.'
                  : `No ${REVIEW_STATUS_LABELS[status].toLowerCase()} invoices.`}
            </CardContent>
          </Card>
        ) : (
          visible.map((item) => {
            const editing = editingId === item.id && form;
            const busy = busyId === item.id;
            const unknownJob = !item.projectId;
            return (
              <Card key={item.id}>
                <CardContent className="p-4 space-y-3">
                  <div className="flex items-start justify-between gap-3 flex-wrap">
                    <div className="min-w-0">
                      <div className="font-semibold text-base">
                        {item.vendor || <span className="text-red-600">Vendor not read</span>}
                        {item.invoiceNumber && (
                          <span className="text-muted-foreground font-normal">
                            {' '}· #{item.invoiceNumber}
                          </span>
                        )}
                      </div>
                      <div className="text-sm text-muted-foreground">
                        {jobLabel(item)}
                        {item.trade ? ` · ${item.trade}` : ''}
                        {item.invoiceDate ? ` · invoiced ${item.invoiceDate}` : ''}
                        {item.dueDate ? ` · due ${item.dueDate}` : ''}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-lg font-bold">
                        {item.amount == null ? (
                          <span className="text-red-600 text-base">Amount not read</span>
                        ) : (
                          formatMoney(item.amount)
                        )}
                      </div>
                      <div className="flex gap-1 justify-end flex-wrap mt-1">
                        <Badge variant={item.confidence === 'high' ? 'default' : 'outline'}>
                          {confidenceLabel(item.confidence)}
                        </Badge>
                        <Badge variant="outline">{sourceLabel(item.source)}</Badge>
                        {unknownJob && status === 'pending_review' && (
                          <Badge variant="outline" className="border-amber-400 text-amber-700">
                            Job unknown
                          </Badge>
                        )}
                      </div>
                    </div>
                  </div>

                  {(item.description || item.aiNotes || item.subject) && (
                    <div className="text-sm space-y-1">
                      {item.description && <p>{item.description}</p>}
                      {item.aiNotes && (
                        <p className="text-muted-foreground">AI notes: {item.aiNotes}</p>
                      )}
                      {item.subject && (
                        <p className="text-muted-foreground truncate">
                          From: {item.fromName || item.fromEmail || 'email'} — “{item.subject}”
                        </p>
                      )}
                    </div>
                  )}

                  {Array.isArray(item.lineItems) && item.lineItems.length > 0 && (
                    <details className="text-sm">
                      <summary className="cursor-pointer text-muted-foreground">
                        {item.lineItems.length} line item{item.lineItems.length !== 1 ? 's' : ''} read
                      </summary>
                      <ul className="mt-1 space-y-0.5 text-muted-foreground">
                        {item.lineItems.slice(0, 20).map((li, idx) => (
                          <li key={idx}>
                            {String(li.description || li.name || 'Line')}
                            {li.amount != null || li.total != null
                              ? ` — ${formatMoney(Number(li.amount ?? li.total))}`
                              : ''}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}

                  {Array.isArray(item.attachmentPaths) && item.attachmentPaths.length > 0 && (
                    <p className="text-xs text-muted-foreground">
                      Attachments on file: {item.attachmentPaths.length} (open the
                      original email/document to view)
                    </p>
                  )}

                  {status !== 'pending_review' && (
                    <p className="text-xs text-muted-foreground">
                      {REVIEW_STATUS_LABELS[item.status]}
                      {item.reviewedAt ? ` · ${formatDateMaybe(item.reviewedAt)}` : ''}
                      {item.status === 'rejected' && item.rejectReason
                        ? ` · Reason: ${item.rejectReason}`
                        : ''}
                      {item.status === 'approved' && item.apInvoiceId
                        ? ' · In Accounts Payable (unpaid until paid there)'
                        : ''}
                    </p>
                  )}

                  {editing && (
                    <div className="grid sm:grid-cols-2 gap-3 border-t pt-3">
                      <div className="space-y-1">
                        <Label htmlFor={`vendor-${item.id}`}>Vendor *</Label>
                        <Input id={`vendor-${item.id}`} value={form.vendor}
                          onChange={(e) => setField('vendor', e.target.value)} />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`inv-${item.id}`}>Invoice #</Label>
                        <Input id={`inv-${item.id}`} value={form.invoiceNumber}
                          onChange={(e) => setField('invoiceNumber', e.target.value)} />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`amt-${item.id}`}>Amount *</Label>
                        <Input id={`amt-${item.id}`} inputMode="decimal" value={form.amount}
                          onChange={(e) => setField('amount', e.target.value)} placeholder="0.00" />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`trade-${item.id}`}>Trade</Label>
                        <Input id={`trade-${item.id}`} value={form.trade}
                          onChange={(e) => setField('trade', e.target.value)} />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`idate-${item.id}`}>Invoice date</Label>
                        <Input id={`idate-${item.id}`} type="date" value={form.invoiceDate}
                          onChange={(e) => setField('invoiceDate', e.target.value)} />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`ddate-${item.id}`}>Due date</Label>
                        <Input id={`ddate-${item.id}`} type="date" value={form.dueDate}
                          onChange={(e) => setField('dueDate', e.target.value)} />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`job-${item.id}`}>Job</Label>
                        <select
                          id={`job-${item.id}`}
                          className="border rounded-md p-2 w-full bg-background text-sm"
                          value={form.projectId}
                          onChange={(e) => {
                            const picked = projects.find((p) => p.id === e.target.value);
                            setForm((f) => {
                              if (!f) return f;
                              if (picked) {
                                return { ...f, projectId: picked.id, jobName: picked.name };
                              }
                              // Explicit "Unknown" must stay unknown: if the
                              // job name came from a picked project, clear it
                              // or the server's exact-name rule would re-stamp
                              // the job just rejected (Claude check). An
                              // as-read name that matches no project is kept.
                              const fromPick = projects.some((p) => p.name === f.jobName);
                              return {
                                ...f,
                                projectId: '',
                                jobName: fromPick ? '' : f.jobName,
                              };
                            });
                          }}
                        >
                          <option value="">Unknown — assign later</option>
                          {form.projectId &&
                            !projects.some((p) => p.id === form.projectId) && (
                              <option value={form.projectId}>
                                {form.jobName || 'Assigned job'}
                              </option>
                            )}
                          {projects.map((p) => (
                            <option key={p.id} value={p.id}>{p.name}</option>
                          ))}
                        </select>
                        <p className="text-xs text-muted-foreground">
                          Only pick a job you are sure of. Unknown is fine.
                        </p>
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`jobname-${item.id}`}>Job name as read</Label>
                        <Input id={`jobname-${item.id}`} value={form.jobName}
                          onChange={(e) => setField('jobName', e.target.value)} />
                        <p className="text-xs text-muted-foreground">
                          If this exactly matches one job name, the server assigns
                          that job; otherwise it stays unknown.
                        </p>
                      </div>
                      <div className="space-y-1 sm:col-span-2">
                        <Label htmlFor={`desc-${item.id}`}>Description</Label>
                        <Textarea id={`desc-${item.id}`} rows={2} value={form.description}
                          onChange={(e) => setField('description', e.target.value)} />
                      </div>
                    </div>
                  )}

                  {rejectingId === item.id && (
                    <div className="border-t pt-3 space-y-2">
                      <Label htmlFor={`reason-${item.id}`}>
                        Why reject? (optional — creates nothing either way)
                      </Label>
                      <Input
                        id={`reason-${item.id}`}
                        value={rejectReason}
                        onChange={(e) => setRejectReason(e.target.value)}
                        placeholder="e.g. duplicate, not ours, bad read"
                      />
                      <div className="flex gap-2">
                        <Button variant="destructive" disabled={busy} onClick={() => reject(item)}>
                          Reject invoice
                        </Button>
                        <Button variant="outline" disabled={busy}
                          onClick={() => setRejectingId(null)}>
                          Cancel
                        </Button>
                      </div>
                    </div>
                  )}

                  {status === 'pending_review' && rejectingId !== item.id && (
                    <div className="flex gap-2 flex-wrap border-t pt-3">
                      <Button disabled={busy} onClick={() => approve(item)}>
                        <CheckCircle2 className="h-4 w-4 mr-1.5" />
                        {editing ? 'Approve with edits' : 'Approve'}
                      </Button>
                      {editing ? (
                        <>
                          <Button variant="outline" disabled={busy} onClick={() => saveEdits(item)}>
                            Save edits only
                          </Button>
                          <Button variant="ghost" disabled={busy}
                            onClick={() => { setEditingId(null); setForm(null); }}>
                            Cancel edit
                          </Button>
                        </>
                      ) : (
                        <Button variant="outline" disabled={busy} onClick={() => startEdit(item)}>
                          <Pencil className="h-4 w-4 mr-1.5" /> Edit
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        className="text-red-600"
                        disabled={busy}
                        onClick={() => { setRejectingId(item.id); setRejectReason(''); }}
                      >
                        <XCircle className="h-4 w-4 mr-1.5" /> Reject
                      </Button>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })
        )}
      </div>
    </AppLayout>
  );
}
