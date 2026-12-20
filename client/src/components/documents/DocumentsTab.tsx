import { useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { addDoc, collection, deleteDoc, doc, Timestamp } from 'firebase/firestore';
import { deleteObject, getDownloadURL, ref as storageRef, uploadBytesResumable } from 'firebase/storage';
import { useAuth } from '@/hooks/use-auth';
import { apiRequest } from '@/lib/queryClient';
import { authFetch } from '@/lib/authFetch';
import { db, storage } from '@/lib/firebase';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import {
  CheckCircle, Download, FileCheck, FileText, Paperclip, Plus, Search,
  Send, Trash2, Upload, X, XCircle,
} from 'lucide-react';

/**
 * Project documents — staff surface (admin/gc/PM; clients never render it,
 * see SkyelineClientPortal canOpenStaffDocuments).
 *
 * Wave21 rebuild: the legacy tab called routes that do not exist
 * (POST/PATCH/DELETE /api/purchase-orders, POST /api/documents/upload,
 * POST /api/invoices, /approve, /mark-paid) and faked CO approve/reject.
 * Everything here now rides a canonical surface:
 *   documents  GET /api/documents?projectId= ; upload = Firebase Storage
 *              projects/{id}/documents/* + `documents` doc (same shape as
 *              GlobalDocuments); delete = admin-only deleteDoc (rules).
 *   POs        GET/POST-send /api/projects/:id/purchase-orders[/:poId/send]
 *              (bid-award generates POs; there is no manual create/edit/
 *              delete — those legacy buttons are retired, not faked).
 *   COs        GET /api/projects/:id/change-orders;
 *              PATCH .../:coId/decision (admin/gc decide; PM read-only).
 *   invoices   GET /api/invoices/project/:id (admin/gc only server-side;
 *              PM sees an explicit finance-only note, no 403 query).
 *              Create/approve/pay live in AP, not here.
 */

type DocType = 'build_plan' | 'purchase_order' | 'change_order' | 'invoice';

const CATEGORY: Record<DocType, string> = {
  build_plan: 'drawing',
  purchase_order: 'other',
  change_order: 'other',
  invoice: 'other',
};

const ACCEPT: Record<DocType, string> = {
  build_plan: '.pdf,.jpg,.jpeg,.png,.dwg,.dxf',
  purchase_order: '.pdf,.jpg,.jpeg,.png',
  change_order: '.pdf,.jpg,.jpeg,.png,.doc,.docx',
  invoice: '.pdf,.jpg,.jpeg,.png',
};

function docName(d: any): string {
  return d?.originalFileName || d?.name || d?.fileName || 'Untitled document';
}
function docDate(d: any): string {
  const v = d?.createdAt;
  const date = v?.toDate?.() || (v?.seconds ? new Date(v.seconds * 1000) : v ? new Date(v) : null);
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString() : 'No date';
}
function money(v: unknown): string {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && v !== null && v !== undefined && v !== ''
    ? `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    : 'Amount unknown';
}
function statusBadge(status?: string) {
  const s = String(status || 'unknown');
  const tone = ['signed', 'approved', 'paid', 'completed'].includes(s.toLowerCase())
    ? 'bg-green-100 text-green-800 border-green-300'
    : ['sent', 'pending'].includes(s.toLowerCase())
      ? 'bg-blue-100 text-blue-800 border-blue-300'
      : ['declined', 'rejected', 'void', 'voided', 'cancelled', 'canceled'].includes(s.toLowerCase())
        ? 'bg-red-100 text-red-800 border-red-300'
        : 'bg-gray-100 text-gray-800 border-gray-300';
  return <Badge variant="outline" className={tone}>{s}</Badge>;
}
async function errorFrom(res: Response): Promise<{ message: string; code?: string }> {
  try {
    const body = await res.json();
    return { message: body?.error || `Request failed (${res.status})`, code: body?.code };
  } catch {
    return { message: `Request failed (${res.status})` };
  }
}

export default function DocumentsTab({ projectId }: { projectId: string }) {
  const { user, hasRole } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const isStaff = hasRole(['admin', 'gc', 'projectManager']);
  const isFinance = hasRole(['admin', 'gc']); // invoices + CO decisions
  const isAdmin = hasRole(['admin']); // document delete (firestore.rules)

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadType, setUploadType] = useState<DocType>('build_plan');
  const [targetId, setTargetId] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [description, setDescription] = useState('');
  const [preview, setPreview] = useState<any>(null);
  const [selectedPO, setSelectedPO] = useState<any>(null);

  const documentsQ = useQuery<any[]>({
    queryKey: ['/api/documents', projectId],
    queryFn: () => apiRequest(`/api/documents?projectId=${encodeURIComponent(projectId)}`),
  });
  const posQ = useQuery<any[]>({
    queryKey: ['/api/projects', projectId, 'purchase-orders'],
    queryFn: () => apiRequest(`/api/projects/${encodeURIComponent(projectId)}/purchase-orders`),
  });
  const cosQ = useQuery<any[]>({
    queryKey: ['/api/projects', projectId, 'change-orders'],
    queryFn: () => apiRequest(`/api/projects/${encodeURIComponent(projectId)}/change-orders`),
  });
  const invoicesQ = useQuery<any[]>({
    queryKey: ['/api/invoices/project', projectId],
    queryFn: () => apiRequest(`/api/invoices/project/${encodeURIComponent(projectId)}`),
    enabled: isFinance,
  });

  const documents = Array.isArray(documentsQ.data) ? documentsQ.data : [];
  const purchaseOrders = Array.isArray(posQ.data) ? posQ.data : [];
  const changeOrders = Array.isArray(cosQ.data) ? cosQ.data : [];
  const invoices = Array.isArray(invoicesQ.data) ? invoicesQ.data : [];

  const q = search.trim().toLowerCase();
  const match = (...vals: unknown[]) => !q || vals.some((v) => String(v ?? '').toLowerCase().includes(q));
  const matchStatus = (s?: string) => statusFilter === 'all' || String(s || '').toLowerCase() === statusFilter;

  const buildPlans = useMemo(
    () => documents.filter((d) => (d.documentType === 'build_plan' || d.category === 'drawing') && match(docName(d), d.description)),
    [documents, q],
  );
  const attached = (type: DocType, id: unknown) =>
    documents.filter((d) => d.documentType === type && String(d.targetId ?? '') === String(id ?? ''));

  const invalidateDocs = () => queryClient.invalidateQueries({ queryKey: ['/api/documents', projectId] });

  const uploadMutation = useMutation({
    mutationFn: async () => {
      const uid = String((user as any)?.firebaseUid || user?.id || '');
      if (!uid) throw new Error('Sign in required to upload');
      for (const file of files) {
        const safe = file.name.replace(/[^\w.\- ]+/g, '_');
        const storagePath = `projects/${projectId}/documents/${Date.now()}_${safe}`;
        const task = uploadBytesResumable(storageRef(storage, storagePath), file, {
          customMetadata: { uploaderUid: uid },
          ...(file.type ? { contentType: file.type } : {}),
        });
        await new Promise<void>((resolve, reject) => task.on('state_changed', undefined, reject, resolve));
        const fileUrl = await getDownloadURL(task.snapshot.ref);
        try {
          await addDoc(collection(db, 'documents'), {
          projectId,
          name: file.name.replace(/\.[^.]+$/, ''),
          originalFileName: file.name,
          fileUrl,
          fileType: file.name.split('.').pop()?.toLowerCase() || '',
          fileSize: file.size,
          category: CATEGORY[uploadType],
          documentType: uploadType,
          targetId: targetId || null,
          description: description || '',
          storagePath,
          uploadedBy: uid,
          uploadedByName: user?.name || user?.email || '',
          visibleToClient: false,
          inSsot: false,
            createdAt: Timestamp.now(),
            updatedAt: Timestamp.now(),
          });
        } catch (e) {
          // No orphaned storage file when the doc write fails.
          await deleteObject(storageRef(storage, storagePath)).catch(() => {});
          throw e;
        }
      }
    },
    onSuccess: () => {
      invalidateDocs();
      toast({ title: 'Uploaded', description: `${files.length} file(s) added.` });
      setUploadOpen(false); setFiles([]); setDescription(''); setTargetId(null);
    },
    onError: (e: any) => toast({ title: 'Upload failed', description: e?.message || 'Try again.', variant: 'destructive' }),
  });

  const deleteMutation = useMutation({
    mutationFn: async (d: any) => {
      await deleteDoc(doc(db, 'documents', String(d.id)));
      if (d.storagePath) await deleteObject(storageRef(storage, d.storagePath)).catch(() => {});
    },
    onSuccess: () => { invalidateDocs(); toast({ title: 'Document deleted' }); },
    onError: (e: any) => toast({ title: 'Delete failed', description: e?.message || 'Admin only.', variant: 'destructive' }),
  });

  const sendPOMutation = useMutation({
    mutationFn: async (po: any) => {
      const url = `/api/projects/${encodeURIComponent(projectId)}/purchase-orders/${encodeURIComponent(po.id)}/send`;
      const post = (body: Record<string, unknown>) => authFetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      let res = await post({});
      if (!res.ok) {
        const err = await errorFrom(res.clone());
        // Budget gate: GC/admin may override an over-budget issue with a
        // reason (server stamps it). Never auto-override.
        if (err.code === 'PO_OVER_BUDGET' && isFinance) {
          const reason = window.prompt(`${err.message}\n\nOverride reason (required, recorded on the PO):`)?.trim();
          if (!reason) throw new Error('PO not sent — override cancelled.');
          res = await post({ overrideReason: reason });
        }
      }
      if (!res.ok) throw new Error((await errorFrom(res)).message);
      return res.json().catch(() => ({}));
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ['/api/projects', projectId, 'purchase-orders'] });
      toast({ title: 'PO sent', description: data?.sentTo ? `Sent to ${data.sentTo} for signing.` : 'Sent for signing.' });
    },
    onError: (e: any) => toast({ title: 'PO not sent', description: e?.message || 'Try again.', variant: 'destructive' }),
  });

  const coDecisionMutation = useMutation({
    mutationFn: async ({ co, decision }: { co: any; decision: 'approved' | 'declined' }) => {
      const res = await authFetch(
        `/api/projects/${encodeURIComponent(projectId)}/change-orders/${encodeURIComponent(co.id)}/decision`,
        { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ decision }) },
      );
      if (!res.ok) throw new Error((await errorFrom(res)).message);
      return res.json().catch(() => ({}));
    },
    onSuccess: (_d, vars) => {
      queryClient.invalidateQueries({ queryKey: ['/api/projects', projectId, 'change-orders'] });
      toast({ title: `Change order ${vars.decision}` });
    },
    onError: (e: any) => toast({ title: 'Decision failed', description: e?.message || 'Try again.', variant: 'destructive' }),
  });

  const openUpload = (type: DocType, id?: string) => {
    setUploadType(type); setTargetId(id || null); setFiles([]); setDescription(''); setUploadOpen(true);
  };

  const attachRow = (type: DocType, id: unknown) => {
    const docs = attached(type, id);
    return (
      <div className="flex flex-wrap items-center gap-2">
        {docs.map((d) => (
          <Button key={d.id} size="sm" variant="outline" className="min-h-11 max-w-full"
            onClick={() => window.open(d.fileUrl, '_blank', 'noopener')}>
            <Paperclip className="mr-1 h-4 w-4 shrink-0" />
            <span className="truncate">{docName(d)}</span>
          </Button>
        ))}
        {isStaff && (
          <Button size="sm" variant="ghost" className="min-h-11" onClick={() => openUpload(type, String(id))}>
            <Plus className="mr-1 h-4 w-4" /> Attach
          </Button>
        )}
      </div>
    );
  };

  const queryState = (query: { isLoading: boolean; isError: boolean }, label: string) =>
    query.isLoading ? <div className="py-8 text-center text-sm text-gray-500">Loading {label}…</div>
    : query.isError ? <div className="py-8 text-center text-sm text-red-600">Couldn’t load {label}. Pull to retry or reopen the tab.</div>
    : null;

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
          <div className="relative min-w-0">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
            <Input placeholder="Search documents…" className="min-h-11 w-full pl-10 sm:w-64"
              value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="min-h-11 w-full sm:w-40"><SelectValue placeholder="Status" /></SelectTrigger>
            <SelectContent>
              {['all', 'draft', 'sent', 'signed', 'pending', 'approved', 'declined', 'paid', 'void'].map((s) => (
                <SelectItem key={s} value={s}>{s === 'all' ? 'All status' : s}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {isStaff && (
          <Button className="min-h-11" onClick={() => openUpload('build_plan')}>
            <Plus className="mr-2 h-4 w-4" /> Upload document
          </Button>
        )}
      </div>

      <Tabs defaultValue="build-plans">
        <TabsList className="grid h-auto w-full grid-cols-2 sm:grid-cols-4">
          <TabsTrigger className="min-h-11" value="build-plans">Build plans</TabsTrigger>
          <TabsTrigger className="min-h-11" value="purchase-orders">Purchase orders</TabsTrigger>
          <TabsTrigger className="min-h-11" value="change-orders">Change orders</TabsTrigger>
          <TabsTrigger className="min-h-11" value="invoices">Invoices</TabsTrigger>
        </TabsList>

        <TabsContent value="build-plans">
          <Card><CardHeader><CardTitle className="flex items-center text-base"><FileText className="mr-2 h-5 w-5" />Build plans</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              {queryState(documentsQ, 'documents') || (buildPlans.length === 0
                ? <p className="py-8 text-center text-sm text-gray-500">No build plans yet. Upload PDFs, images, or CAD files.</p>
                : buildPlans.map((d) => (
                  <div key={d.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border p-3">
                    <button type="button" className="min-h-11 min-w-0 text-left" onClick={() => setPreview(d)}>
                      <span className="block break-words font-medium">{docName(d)}</span>
                      <span className="block text-sm text-gray-500">{docDate(d)}{d.description ? ` · ${d.description}` : ''}</span>
                    </button>
                    <div className="flex flex-wrap gap-1">
                      <Button size="sm" variant="outline" className="min-h-11" onClick={() => window.open(d.fileUrl, '_blank', 'noopener')}>
                        <Download className="mr-1 h-4 w-4" /> Open
                      </Button>
                      {isStaff && <Button size="sm" variant="outline" className="min-h-11" onClick={() => openUpload('build_plan', String(d.id))}>Replace</Button>}
                      {isAdmin && (
                        <Button size="sm" variant="outline" className="min-h-11 text-red-600" disabled={deleteMutation.isPending}
                          onClick={() => { if (window.confirm(`Delete ${docName(d)}?`)) deleteMutation.mutate(d); }}>
                          <Trash2 className="mr-1 h-4 w-4" /> Delete
                        </Button>
                      )}
                    </div>
                  </div>
                )))}
            </CardContent></Card>
        </TabsContent>

        <TabsContent value="purchase-orders">
          <Card><CardHeader>
            <CardTitle className="flex items-center text-base"><FileCheck className="mr-2 h-5 w-5" />Purchase orders</CardTitle>
            <p className="text-sm text-muted-foreground">POs are created when a bid is awarded. Send a draft here for vendor signing.</p>
          </CardHeader>
            <CardContent className="space-y-3">
              {queryState(posQ, 'purchase orders') || (
                purchaseOrders.filter((po) => match(po.poNumber, po.trade, po.vendorName, po.description) && matchStatus(po.status)).length === 0
                  ? <p className="py-8 text-center text-sm text-gray-500">No purchase orders on this project yet.</p>
                  : purchaseOrders.filter((po) => match(po.poNumber, po.trade, po.vendorName, po.description) && matchStatus(po.status)).map((po) => (
                    <div key={po.id} className="min-w-0 rounded-lg border p-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <button type="button" className="min-h-11 min-w-0 text-left" onClick={() => setSelectedPO(po)}>
                          <span className="block break-words font-medium">{po.poNumber || 'Purchase order'}</span>
                          <span className="block text-sm text-gray-500">{po.trade || 'Trade unknown'} · {po.vendorName || 'Vendor unknown'} · {money(po.amount)}</span>
                        </button>
                        <div className="flex flex-wrap items-center gap-2">
                          {statusBadge(po.status)}
                          {isStaff && String(po.status || '').toLowerCase() === 'draft' && (
                            <Button size="sm" className="min-h-11" disabled={sendPOMutation.isPending}
                              onClick={() => sendPOMutation.mutate(po)}>
                              <Send className="mr-1 h-4 w-4" /> {sendPOMutation.isPending ? 'Sending…' : 'Send'}
                            </Button>
                          )}
                        </div>
                      </div>
                      <div className="mt-2">{attachRow('purchase_order', po.id)}</div>
                    </div>
                  )))}
            </CardContent></Card>
        </TabsContent>

        <TabsContent value="change-orders">
          <Card><CardHeader><CardTitle className="flex items-center text-base"><FileText className="mr-2 h-5 w-5" />Change orders</CardTitle></CardHeader>
            <CardContent className="space-y-3">
              {queryState(cosQ, 'change orders') || (
                changeOrders.filter((co) => match(co.description, co.changeOrderNumber, co.title) && matchStatus(co.status)).length === 0
                  ? <p className="py-8 text-center text-sm text-gray-500">No change orders found.</p>
                  : changeOrders.filter((co) => match(co.description, co.changeOrderNumber, co.title) && matchStatus(co.status)).map((co) => (
                    <div key={co.id} className="min-w-0 rounded-lg border p-3">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="break-words font-medium">{co.title || `CO ${co.changeOrderNumber || ''}`.trim() || 'Change order'}</p>
                          <p className="break-words text-sm text-gray-600">{co.description || ''}</p>
                          <p className="text-sm">Cost impact: {money(co.costImpact ?? co.totalAmount ?? co.amount)}</p>
                        </div>
                        {statusBadge(co.status)}
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        {attachRow('change_order', co.id)}
                        {isFinance && String(co.status || '').toLowerCase() === 'pending' && (
                          <>
                            <Button size="sm" variant="outline" className="min-h-11 text-green-700" disabled={coDecisionMutation.isPending}
                              onClick={() => { if (window.confirm('Approve this change order?')) coDecisionMutation.mutate({ co, decision: 'approved' }); }}>
                              <CheckCircle className="mr-1 h-4 w-4" /> Approve
                            </Button>
                            <Button size="sm" variant="outline" className="min-h-11 text-red-700" disabled={coDecisionMutation.isPending}
                              onClick={() => { if (window.confirm('Decline this change order?')) coDecisionMutation.mutate({ co, decision: 'declined' }); }}>
                              <XCircle className="mr-1 h-4 w-4" /> Decline
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  )))}
            </CardContent></Card>
        </TabsContent>

        <TabsContent value="invoices">
          <Card><CardHeader>
            <CardTitle className="flex items-center text-base"><FileText className="mr-2 h-5 w-5" />Subcontractor invoices</CardTitle>
            <p className="text-sm text-muted-foreground">Read-only here. Create, approve, and pay invoices in <a className="underline" href="/ap">Accounts Payable</a>.</p>
          </CardHeader>
            <CardContent className="space-y-3">
              {!isFinance
                ? <p className="py-8 text-center text-sm text-gray-500">Invoices are finance-only (admin/GC).</p>
                : queryState(invoicesQ, 'invoices') || (
                  invoices.filter((inv) => match(inv.invoiceNumber, inv.trade, inv.vendorName, inv.description) && matchStatus(inv.status)).length === 0
                    ? <p className="py-8 text-center text-sm text-gray-500">No invoices on this project yet.</p>
                    : invoices.filter((inv) => match(inv.invoiceNumber, inv.trade, inv.vendorName, inv.description) && matchStatus(inv.status)).map((inv) => (
                      <div key={inv.id} className="min-w-0 rounded-lg border p-3">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="break-words font-medium">Invoice {inv.invoiceNumber || inv.id}</p>
                            <p className="text-sm text-gray-600">{inv.trade || 'Trade unknown'} · {inv.vendorName || inv.company || 'Vendor unknown'} · {money(inv.amount)}</p>
                            {inv.description && <p className="break-words text-sm text-gray-600">{inv.description}</p>}
                          </div>
                          {statusBadge(inv.status)}
                        </div>
                        <div className="mt-2">{attachRow('invoice', inv.id)}</div>
                      </div>
                    )))}
            </CardContent></Card>
        </TabsContent>
      </Tabs>

      <Dialog open={uploadOpen} onOpenChange={setUploadOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader><DialogTitle>Upload document</DialogTitle></DialogHeader>
          <div className="space-y-4">
            <div>
              <Label>Document type</Label>
              <Select value={uploadType} onValueChange={(v) => setUploadType(v as DocType)}>
                <SelectTrigger className="min-h-11"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="build_plan">Build plan</SelectItem>
                  <SelectItem value="purchase_order">Purchase order attachment</SelectItem>
                  <SelectItem value="change_order">Change order attachment</SelectItem>
                  <SelectItem value="invoice">Invoice attachment</SelectItem>
                </SelectContent>
              </Select>
              <p className="mt-1 text-sm text-gray-500">Accepted: {ACCEPT[uploadType]}</p>
            </div>
            <div>
              <Label htmlFor="documents-files">Files</Label>
              <button type="button" className="mt-1 flex min-h-24 w-full flex-col items-center justify-center rounded-lg border-2 border-dashed p-4 text-sm text-gray-500"
                onClick={() => fileInputRef.current?.click()}>
                <Upload className="mb-2 h-6 w-6" /> Tap to choose files
              </button>
              <input id="documents-files" ref={fileInputRef} type="file" className="hidden" multiple
                accept={ACCEPT[uploadType]} onChange={(e) => setFiles(Array.from(e.target.files || []))} />
              {files.map((f, i) => (
                <div key={`${f.name}-${i}`} className="mt-2 flex items-center justify-between gap-2 rounded bg-gray-50 p-2 text-sm">
                  <span className="min-w-0 break-words">{f.name}</span>
                  <Button type="button" size="sm" variant="ghost" className="min-h-11" aria-label={`Remove ${f.name}`}
                    onClick={() => setFiles(files.filter((_, j) => j !== i))}><X className="h-4 w-4" /></Button>
                </div>
              ))}
            </div>
            <div>
              <Label htmlFor="documents-description">Description</Label>
              <Textarea id="documents-description" value={description} onChange={(e) => setDescription(e.target.value)}
                placeholder="Optional notes" />
            </div>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" className="min-h-11" onClick={() => setUploadOpen(false)}>Cancel</Button>
              <Button className="min-h-11" disabled={uploadMutation.isPending || files.length === 0}
                onClick={() => uploadMutation.mutate()}>
                {uploadMutation.isPending ? 'Uploading…' : `Upload ${files.length || ''} file(s)`}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={!!preview} onOpenChange={(open) => { if (!open) setPreview(null); }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader><DialogTitle className="break-words">{preview ? docName(preview) : ''}</DialogTitle></DialogHeader>
          {preview && (/\.(png|jpe?g|gif|webp)$/i.test(docName(preview))
            ? <img src={preview.fileUrl} alt={docName(preview)} className="max-h-[65vh] w-full object-contain" />
            : /\.pdf$/i.test(docName(preview))
              ? <iframe title={docName(preview)} src={preview.fileUrl} className="h-[65vh] w-full" />
              : <p className="text-sm text-gray-500">No inline preview for this file type.</p>)}
          {preview && (
            <Button className="min-h-11" onClick={() => window.open(preview.fileUrl, '_blank', 'noopener')}>
              <Download className="mr-2 h-4 w-4" /> Open / download
            </Button>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={!!selectedPO} onOpenChange={(open) => { if (!open) setSelectedPO(null); }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader><DialogTitle className="break-words">{selectedPO?.poNumber || 'Purchase order'}</DialogTitle></DialogHeader>
          {selectedPO && (
            <dl className="space-y-2 text-sm">
              <div><dt className="font-medium">Vendor</dt><dd className="break-words">{selectedPO.vendorName || 'Unknown'}{selectedPO.vendorEmail ? ` · ${selectedPO.vendorEmail}` : ''}</dd></div>
              <div><dt className="font-medium">Trade</dt><dd>{selectedPO.trade || 'Unknown'}</dd></div>
              <div><dt className="font-medium">Amount</dt><dd>{money(selectedPO.amount)}</dd></div>
              <div><dt className="font-medium">Status</dt><dd>{statusBadge(selectedPO.status)}</dd></div>
              {selectedPO.description && <div><dt className="font-medium">Description</dt><dd className="break-words">{selectedPO.description}</dd></div>}
              {selectedPO.termsAndConditions && <div><dt className="font-medium">Terms</dt><dd className="whitespace-pre-wrap break-words">{selectedPO.termsAndConditions}</dd></div>}
              {selectedPO.signedByName && <div><dt className="font-medium">Signed by</dt><dd>{selectedPO.signedByName}</dd></div>}
            </dl>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
