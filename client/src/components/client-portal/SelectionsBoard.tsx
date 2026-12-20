import { logDecision } from '@/lib/decisions/logDecision';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { collection, getDocs, orderBy, query as fsQuery } from 'firebase/firestore';
import { authFetch } from '@/lib/authFetch';
import { auth, db } from '@/lib/firebase';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { useToast } from '@/hooks/use-toast';
import {
  ChevronDown, ChevronRight, CheckCircle2, Clock, AlertTriangle,
  ExternalLink, Image as ImageIcon, FileText, Package, Lock, PenLine, XCircle
} from 'lucide-react';
import type { Selection, FloorLevel, ClientApprovalStatus } from '@/types/selections';
import { FLOOR_LEVELS } from '@/types/selections';

const APPROVAL_COLORS: Record<ClientApprovalStatus, string> = {
  'Pending Options':       'bg-gray-100 text-gray-500',
  'Checking w/ Client':    'bg-blue-100 text-blue-700',
  'Checking w/ Builder':   'bg-purple-100 text-purple-700',
  'Approved':              'bg-green-100 text-green-700',
};

const ORDER_COLORS: Record<string, string> = {
  'Not Ordered': 'bg-gray-100 text-gray-400',
  'In Progress': 'bg-amber-100 text-amber-700',
  'Ordered':     'bg-blue-100 text-blue-700',
  'Delivered':   'bg-teal-100 text-teal-700',
  'Installed':   'bg-green-100 text-green-700',
};


// ── Selection approval proposals (e-sign) ────────────────────────────────────
// Expected API (contract in docs/materio-vs-skyelineos.md; backend may not be
// deployed yet, so every read is defensive and a 404/501 hides the section
// instead of breaking the board):
//   GET  /api/projects/:projectId/selection-proposals
//   POST /api/projects/:projectId/selection-proposals        (designer side,
//        {title, items:[{selectionId, optionId?}], idempotencyKey}, <=50 items,
//        selections must already be awaiting the client)
//   POST /api/projects/:projectId/selection-proposals/:proposalId/decision
//        { decision:'approve'|'reject', comment, exceptions, signature,
//          consent, intentAcknowledged, consentVersion, idempotencyKey }
//        (signatureType/signatureData also sent additively per original spec)

export interface ProposalItem {
  id: string; label: string; detail: string; amount: number | null;
  imageUrl: string | null;
}
export interface SelectionProposal {
  id: string; title: string; status: string; items: ProposalItem[];
  totalAmount: number | null; createdAt: string | null;
  signedAt: string | null; decision: string | null; comment: string | null;
  consentVersion: string | null; consentText: string | null; expiresAt: string | null;
  commentCount: number; lastCommentAt: string | null;
  requiredSigners: number; signaturesReceived: number;
  signerNames: string[]; awaitingSecondSignature: boolean;
  version: number; pendingExceptionIds: string[];
}

function asArray(v: any): any[] { return Array.isArray(v) ? v : []; }
function numOrNull(v: any): number | null {
  const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null;
}
function isoOrNull(v: any): string | null {
  if (!v) return null;
  if (typeof v === 'string') return v;
  if (typeof v?.toDate === 'function') return v.toDate().toISOString();
  if (typeof v?.seconds === 'number') return new Date(v.seconds * 1000).toISOString();
  return null;
}

export function normalizeProposals(payload: any): SelectionProposal[] {
  const list = asArray(payload?.proposals ?? payload?.data ?? payload);
  return list.flatMap((raw: any) => {
    const id = raw?.id ?? raw?.proposalId;
    if (!id) return [];
    const rawItems = asArray(raw.items ?? raw.lines ?? raw.selections);
    const items: ProposalItem[] = rawItems.length
      ? rawItems.map((it: any, i: number) => ({
          id: String(it?.selectionId ?? it?.id ?? i),
          label: String(it?.itemName ?? it?.label ?? it?.name ?? it?.category ?? `Item ${i + 1}`),
          detail: [it?.room, it?.area, it?.category, it?.optionName, it?.vendor,
            it?.manufacturer, it?.sku ? `SKU ${it.sku}` : null,
            it?.finish, it?.dimensions ?? it?.size].filter(Boolean).join(' · '),
          amount: numOrNull(it?.selectedAmount ?? it?.amount ?? it?.totalCost ?? it?.price),
          imageUrl: typeof (it?.imageUrl ?? it?.imageUrls?.[0]) === 'string'
            ? (it.imageUrl ?? it.imageUrls[0]) : null,
        }))
      : asArray(raw.selectionIds).map((sid: any, i: number) => ({
          id: String(sid), label: `Selection ${i + 1}`, detail: '', amount: null, imageUrl: null,
        }));
    const status = String(raw.status ?? (raw.signedAt || raw.decision ? 'signed' : 'pending'));
    return [{
      id: String(id),
      title: String(raw.title ?? raw.name ?? 'Selections for approval'),
      status,
      items,
      totalAmount: numOrNull(raw.totalSelectedAmount ?? raw.totalAmount ?? raw.total ?? raw.amount) ??
        (items.some((i) => i.amount !== null)
          ? items.reduce((sum, i) => sum + (i.amount ?? 0), 0) : null),
      createdAt: isoOrNull(raw.createdAtIso ?? raw.createdAt ?? raw.sentAt),
      signedAt: isoOrNull(raw.decidedAtIso ?? raw.signedAt),
      decision: raw.decision ? String(raw.decision) : null,
      comment: raw.comment ? String(raw.comment) : null,
      consentVersion: raw.consentVersion ? String(raw.consentVersion) : null,
      consentText: raw.consentText ? String(raw.consentText) : null,
      expiresAt: isoOrNull(raw.expiresAtIso ?? raw.expiresAt),
      commentCount: Number(raw.commentCount) || 0,
      lastCommentAt: isoOrNull(raw.lastCommentAtIso ?? raw.lastCommentAt),
      requiredSigners: raw.requiredSigners === 2 ? 2 : 1,
      signaturesReceived: Number(raw.signaturesReceived) || asArray(raw.signatures).length,
      signerNames: asArray(raw.signatures).map((s: any) => String(s?.signerName ?? '')).filter(Boolean),
      awaitingSecondSignature: raw.awaitingSecondSignature === true || status === 'awaiting_second_signature',
      version: Number(raw.version) || 1,
      pendingExceptionIds: asArray(raw.pendingExceptions).map((e: any) => String(e?.selectionId ?? '')).filter(Boolean),
    }];
  });
}

export function proposalIsExpired(pr: SelectionProposal, nowMs: number = Date.now()): boolean {
  if (pr.status.toLowerCase() === 'expired') return true;
  if (!pr.expiresAt) return false;
  const t = Date.parse(pr.expiresAt);
  return Number.isFinite(t) && t < nowMs && !pr.signedAt && !pr.decision;
}

export function proposalIsOpen(pr: SelectionProposal, nowMs: number = Date.now()): boolean {
  const s = pr.status.toLowerCase();
  return (s === 'pending' || s === 'awaiting_second_signature') && !pr.decision
    && !proposalIsExpired(pr, nowMs);
}

/** Two-signer / version wording for list + packet. Null when plain. */
export function proposalSignatureLabel(pr: SelectionProposal): string | null {
  const parts: string[] = [];
  if (pr.version > 1) parts.push(`updated version ${pr.version} — earlier signatures no longer apply`);
  if (pr.requiredSigners === 2) {
    parts.push(pr.awaitingSecondSignature
      ? `1 of 2 signed${pr.signerNames[0] ? ` (${pr.signerNames[0]})` : ''} — waiting for the second signature`
      : pr.signaturesReceived >= 2 ? 'signed by both clients' : 'both clients must sign');
  }
  return parts.length ? parts.join(' · ') : null;
}

/** Plain expiry wording for list + packet. Null when no expiry is known. */
export function proposalExpiryLabel(
  pr: SelectionProposal, nowMs: number = Date.now(),
): string | null {
  if (!pr.expiresAt) return pr.status.toLowerCase() === 'expired' ? 'expired' : null;
  const date = pr.expiresAt.slice(0, 10);
  if (proposalIsExpired(pr, nowMs)) return `expired ${date} — ask your builder to reissue it`;
  if (!proposalIsOpen(pr, nowMs)) return `expires ${date}`;
  const days = Math.ceil((Date.parse(pr.expiresAt) - nowMs) / 86400000);
  return days <= 1 ? `expires today (${date})` : `expires ${date} (${days} days left)`;
}

/** Comment-only decision: asks a question, approves/rejects nothing,
 *  packet stays pending. No signature/consent — server accepts unsigned. */
export function buildCommentPayload(input: {
  comment: string; idempotencyKey?: string;
}): { error: string } | { body: Record<string, unknown> } {
  const comment = input.comment.trim();
  if (!comment) return { error: 'Write a comment first.' };
  if (comment.length > 2000) return { error: 'Comment is too long (2000 characters max).' };
  return {
    body: {
      decision: 'comment',
      comment,
      idempotencyKey: input.idempotencyKey ||
        `comment-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    },
  };
}

/** Guarded sign payload: returns an error string, or the exact body to POST
 *  to /:proposalId/decision. Backend contract (selectionEsignRoute):
 *  {decision:'approve'|'reject', comment, exceptions:[{selectionId,
 *  action:'reject', comment}], signature:{type,typedName|dataUrl},
 *  consent, intentAcknowledged, consentVersion, idempotencyKey}.
 *  The originally specified {decision,signatureType,signatureData,comment}
 *  fields ride along additively (signatureType/signatureData) so either
 *  contract reader sees its shape; decision uses backend verbs. */
export function buildSignPayload(input: {
  decision: 'approved' | 'rejected';
  signatureType: 'typed' | 'drawn';
  typedName: string;
  drawnDataUrl: string | null;
  comment: string;
  consent: boolean;
  exceptions: { id: string; label: string }[];
  consentVersion?: string | null;
  idempotencyKey?: string;
}): { error: string } | { body: Record<string, unknown> } {
  if (!input.consent) return { error: 'Please check the consent box to sign electronically.' };
  const signatureData = input.signatureType === 'typed'
    ? input.typedName.trim() : (input.drawnDataUrl || '');
  if (input.signatureType === 'typed' && signatureData.split(/\s+/).filter(Boolean).length < 2)
    return { error: 'Type your full legal name (first and last) as your signature.' };
  if (input.signatureType === 'drawn' && !signatureData.startsWith('data:image/png'))
    return { error: 'Draw your signature in the box, or switch to typing your name.' };
  if (input.decision === 'rejected' && !input.comment.trim())
    return { error: 'Tell your builder what needs to change before sending this back.' };
  if (input.exceptions.length && input.decision !== 'approved')
    return { error: 'Item exceptions only apply when approving the rest of the packet.' };
  const exceptionNote = input.exceptions.length
    ? `Exceptions — do NOT approve these items: ${input.exceptions.map((e) => e.label).join('; ')}.`
    : '';
  const comment = [input.comment.trim(), exceptionNote].filter(Boolean).join(' ').slice(0, 2000);
  return {
    body: {
      decision: input.decision === 'approved' ? 'approve' : 'reject',
      comment: comment || undefined,
      exceptions: input.exceptions.map((e) => ({
        selectionId: e.id, action: 'reject', comment: `Client exception: ${e.label}`.slice(0, 2000),
      })),
      signature: input.signatureType === 'typed'
        ? { type: 'typed', typedName: signatureData }
        : { type: 'drawn', dataUrl: signatureData },
      signatureType: input.signatureType,
      signatureData,
      consent: true,
      intentAcknowledged: true,
      consentVersion: input.consentVersion || 'selection-esign-v1',
      idempotencyKey: input.idempotencyKey ||
        `sign-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    },
  };
}

interface SelectionsBoardProps {
  projectId: string;
  clientId: string;
}

export default function SelectionsBoard({ projectId, clientId }: SelectionsBoardProps) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [expandedFloors, setExpandedFloors] = useState<Set<string>>(new Set(['Main Floor']));
  const [expandedRooms, setExpandedRooms] = useState<Set<string>>(new Set());
  const [expandedItems, setExpandedItems] = useState<Set<string>>(new Set());
  const [confirmApprove, setConfirmApprove] = useState<{ sel: Selection; overage: number } | null>(null);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [activeFloorFilter, setActiveFloorFilter] = useState<string>('All');
  const [activeCategoryFilter, setActiveCategoryFilter] = useState<string>('All');
  const [openProposal, setOpenProposal] = useState<SelectionProposal | null>(null);
  const [signing, setSigning] = useState<{ proposal: SelectionProposal; decision: 'approved' | 'rejected' } | null>(null);

  const { data: selections = [], isLoading } = useQuery<any>({
    queryKey: ['selections', projectId],
    queryFn: async () => {
      const snap = await getDocs(fsQuery(
        collection(db, 'projects', projectId, 'selections'),
        orderBy('createdAt', 'asc')
      ));
      return snap.docs.map(d => ({ id: d.id, ...d.data() })) as Selection[];
    },
    enabled: !!projectId,
  });

  // E-sign approval packets. Defensive: 404/501 = API not deployed yet, hide
  // the section; any other failure shows a guarded retry, never a crash.
  const proposalsQuery = useQuery({
    queryKey: ['selectionProposals', projectId],
    enabled: !!projectId,
    retry: false,
    queryFn: async (): Promise<{ proposals: SelectionProposal[]; unavailable: boolean }> => {
      const res = await authFetch(`/api/projects/${projectId}/selection-proposals`);
      if (res.status === 404 || res.status === 501) return { proposals: [], unavailable: true };
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Could not load approval requests (${res.status})`);
      return { proposals: normalizeProposals(data), unavailable: false };
    },
  });
  const proposals = proposalsQuery.data?.proposals ?? [];
  const openProposals = proposals.filter(proposalIsOpen);

  const approveMutation = useMutation({
    // P0 round 5: approval runs server-side only. The server prices the
    // overage from the stored selection, stamps identity from auth, and
    // mints at most one CO (deterministic id) — no direct Firestore writes.
    mutationFn: async ({ sel }: { sel: Selection; overage: number }) => {
      const res = await authFetch(`/api/projects/${projectId}/selections/${sel.id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Failed to approve selection');
      const overage = Number(data.overage) || 0;
      await logDecision({
        projectId,
        kind: 'selection',
        title: `Selection approved — ${sel.room} ${sel.area}`,
        summary: overage > 0
          ? `Client approved ${sel.category}. Exceeded allowance by $${overage.toLocaleString()} — CO pending.`
          : `Client approved ${sel.category}. Within allowance.`,
        subjectRef: { collection: `projects/${projectId}/selections`, id: sel.id, label: `${sel.room} ${sel.area}` },
        context: { room: sel.room, area: sel.area, category: sel.category, overage, overageCoId: data.changeOrderId ?? null },
        visibility: 'client-visible',
        clientId,
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['selections', projectId] });
      queryClient.invalidateQueries({ queryKey: ['changeOrders', projectId] });
      toast({ title: 'Selection approved' });
      setConfirmApprove(null);
    },
    onError: (e: any) => toast({ title: 'Error approving', description: e.message, variant: 'destructive' }),
  });

  // Group by floor → room
  const grouped = FLOOR_LEVELS.reduce((acc, floor) => {
    const floorSels = selections.filter(s => s.floor === floor &&
      (activeFloorFilter === 'All' || s.floor === activeFloorFilter) &&
      (activeCategoryFilter === 'All' || s.category === activeCategoryFilter)
    );
    if (floorSels.length === 0) return acc;
    const rooms: Record<string, Selection[]> = {};
    floorSels.forEach(s => {
      if (!rooms[s.room]) rooms[s.room] = [];
      rooms[s.room].push(s);
    });
    acc[floor] = rooms;
    return acc;
  }, {} as Record<string, Record<string, Selection[]>>);

  const approvedCount = selections.filter(s => s.clientApprovalStatus === 'Approved').length;
  const pendingCount = selections.filter(s => ['Pending Options', 'Checking w/ Client', 'Checking w/ Builder'].includes(s.clientApprovalStatus)).length;
  const categories = ['All', ...Array.from(new Set(selections.map(s => s.category)))];
  const floors = ['All', ...FLOOR_LEVELS.filter(f => selections.some(s => s.floor === f))];

  const toggleFloor = (f: string) => setExpandedFloors(prev => { const n = new Set(prev); n.has(f) ? n.delete(f) : n.add(f); return n; });
  const toggleRoom = (r: string) => setExpandedRooms(prev => { const n = new Set(prev); n.has(r) ? n.delete(r) : n.add(r); return n; });
  const toggleItem = (i: string) => setExpandedItems(prev => { const n = new Set(prev); n.has(i) ? n.delete(i) : n.add(i); return n; });

  if (isLoading) return <div className="p-6 text-center text-gray-400">Loading selections...</div>;

  return (
    <div className="p-6 space-y-5">
      {/* Header */}
      <div className="flex items-start justify-between">
        <div>
          <h2 className="text-xl font-bold text-gray-900">Finish Selections</h2>
          <p className="text-sm text-gray-500 mt-0.5">Review your designer's selections and approve to keep your project on schedule.</p>
        </div>
        <div className="text-right">
          <p className="text-2xl font-bold text-gray-900">{approvedCount}<span className="text-sm font-normal text-gray-400">/{selections.length}</span></p>
          <p className="text-xs text-gray-400">approved</p>
        </div>
      </div>

      {/* Pending banner */}
      {pendingCount > 0 && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 flex items-center gap-3">
          <AlertTriangle className="h-4 w-4 text-amber-600 flex-shrink-0" />
          <p className="text-sm text-amber-800 font-medium">{pendingCount} selection{pendingCount > 1 ? 's' : ''} awaiting your review</p>
        </div>
      )}

      {/* E-sign approval packets */}
      {proposalsQuery.isError && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-3 flex flex-wrap items-center gap-3">
          <AlertTriangle className="h-4 w-4 text-red-600 flex-shrink-0" />
          <p className="text-sm text-red-800">Approval requests could not be loaded. Your selections below are unaffected.</p>
          <Button size="sm" variant="outline" onClick={() => proposalsQuery.refetch()}>Try again</Button>
        </div>
      )}
      {proposals.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold text-gray-700">
            Approval requests{openProposals.length > 0 ? ` — ${openProposals.length} waiting for your signature` : ''}
          </h3>
          {proposals.map(pr => (
            <div key={pr.id} className={`flex flex-wrap items-center gap-3 rounded-xl border p-3 ${proposalIsOpen(pr) ? 'border-amber-300 bg-amber-50' : 'border-gray-200 bg-white'}`}>
              <PenLine className="h-4 w-4 text-amber-700 flex-shrink-0" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-gray-900">{pr.title}</p>
                <p className="text-xs text-gray-500">
                  {pr.items.length} item{pr.items.length === 1 ? '' : 's'}
                  {pr.totalAmount !== null ? ` · $${pr.totalAmount.toLocaleString()}` : ' · total price unknown'}
                  {pr.createdAt ? ` · sent ${pr.createdAt.slice(0, 10)}` : ''}
                  {pr.signedAt ? ` · signed ${pr.signedAt.slice(0, 10)}${pr.decision ? ` (${pr.decision})` : ''}` : ''}
                  {proposalExpiryLabel(pr) ? ` · ${proposalExpiryLabel(pr)}` : ''}
                  {pr.commentCount > 0 ? ` · ${pr.commentCount} comment${pr.commentCount === 1 ? '' : 's'}` : ''}
                  {proposalSignatureLabel(pr) ? ` · ${proposalSignatureLabel(pr)}` : ''}
                </p>
              </div>
              <Badge className={`text-xs ${proposalIsOpen(pr) ? 'bg-amber-100 text-amber-800' : 'bg-gray-100 text-gray-600'}`}>
                {pr.awaitingSecondSignature && proposalIsOpen(pr) ? '1 of 2 signed'
                  : proposalIsOpen(pr) ? 'Awaiting your signature'
                  : proposalIsExpired(pr) ? 'Expired' : (pr.decision || pr.status)}
              </Badge>
              <Button size="sm" variant="outline" onClick={() => setOpenProposal(pr)}>
                {proposalIsOpen(pr) ? 'Review & sign' : 'View'}
              </Button>
            </div>
          ))}
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap gap-2">
        {floors.map(f => (
          <button key={f} onClick={() => setActiveFloorFilter(f)}
            className={`text-xs px-3 py-1.5 rounded-full border transition-colors ${activeFloorFilter === f ? 'border-amber-400 bg-amber-50 text-amber-700 font-medium' : 'border-gray-200 text-gray-500 hover:border-gray-300'}`}>
            {f}
          </button>
        ))}
        <span className="text-gray-300 self-center">|</span>
        {(categories as string[]).map(c => (
          <button key={c} onClick={() => setActiveCategoryFilter(c)}
            className={`text-xs px-3 py-1.5 rounded-full border transition-colors ${activeCategoryFilter === c ? 'border-blue-400 bg-blue-50 text-blue-700 font-medium' : 'border-gray-200 text-gray-500 hover:border-gray-300'}`}>
            {c}
          </button>
        ))}
      </div>

      {/* Empty state */}
      {Object.keys(grouped).length === 0 && (
        <div className="text-center py-16 text-gray-400">
          <ImageIcon className="h-12 w-12 mx-auto mb-3 opacity-30" />
          <p className="font-medium">No selections posted yet</p>
          <p className="text-sm mt-1">Your designer will post finish options here for your review.</p>
        </div>
      )}

      {/* Floor → Room → Selection hierarchy */}
      {Object.entries(grouped).map(([floor, rooms]) => (
        <div key={floor} className="rounded-xl border border-gray-200 overflow-hidden">
          {/* Floor header */}
          <button onClick={() => toggleFloor(floor)}
            className="w-full flex items-center justify-between px-4 py-3 bg-gray-50 hover:bg-gray-100 transition-colors">
            <div className="flex items-center gap-2">
              {expandedFloors.has(floor) ? <ChevronDown className="h-4 w-4 text-gray-500" /> : <ChevronRight className="h-4 w-4 text-gray-500" />}
              <span className="font-semibold text-gray-800">{floor}</span>
            </div>
            <div className="flex gap-2 text-xs">
              <span className="text-gray-400">{Object.values(rooms).flat().filter(s => s.clientApprovalStatus === 'Approved').length} / {Object.values(rooms).flat().length} approved</span>
            </div>
          </button>

          {expandedFloors.has(floor) && (
            <div className="divide-y divide-gray-100">
              {Object.entries(rooms).map(([room, roomSels]) => {
                const roomKey = `${floor}-${room}`;
                const roomApproved = roomSels.filter(s => s.clientApprovalStatus === 'Approved').length;
                return (
                  <div key={room}>
                    {/* Room header */}
                    <button onClick={() => toggleRoom(roomKey)}
                      className="w-full flex items-center justify-between px-5 py-2.5 bg-white hover:bg-gray-50 transition-colors">
                      <div className="flex items-center gap-2">
                        {expandedRooms.has(roomKey) ? <ChevronDown className="h-3.5 w-3.5 text-gray-400" /> : <ChevronRight className="h-3.5 w-3.5 text-gray-400" />}
                        <span className="text-sm font-semibold text-gray-700">{room}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Progress value={(roomApproved / roomSels.length) * 100} className="w-20 h-1.5" />
                        <span className="text-xs text-gray-400">{roomApproved}/{roomSels.length}</span>
                      </div>
                    </button>

                    {expandedRooms.has(roomKey) && (
                      <div className="bg-white pl-6 pr-4 pb-3 space-y-2">
                        {roomSels.map(sel => {
                          const proposedItems = sel.items.filter(i => i.status === 'proposed');
                          const isExpanded = expandedItems.has(sel.id);
                          const canApprove = sel.clientApprovalStatus === 'Checking w/ Client' && !sel.locked;
                          const itemsForCost = proposedItems.length > 0 ? proposedItems : sel.items.filter(i => i.status !== 'removed');
                          const approvedItemsCost = itemsForCost.reduce((s, i) => s + (i.totalCost || 0), 0);
                          const overage = approvedItemsCost - (sel.allowanceAmount || 0);

                          return (
                            <div key={sel.id} className={`rounded-xl border ${canApprove ? 'border-amber-200' : 'border-gray-200'}`}>
                              {/* Selection row */}
                              <button onClick={() => toggleItem(sel.id)}
                                className="w-full flex items-center justify-between px-4 py-3 hover:bg-gray-50 rounded-xl transition-colors text-left">
                                <div className="flex items-center gap-3 min-w-0">
                                  {isExpanded ? <ChevronDown className="h-3.5 w-3.5 text-gray-400 flex-shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 text-gray-400 flex-shrink-0" />}
                                  <div className="min-w-0">
                                    <span className="text-sm font-medium text-gray-800">{sel.area}</span>
                                    <span className="text-xs text-gray-400 ml-2">{sel.category}</span>
                                  </div>
                                </div>
                                <div className="flex items-center gap-2 flex-shrink-0">
                                  {sel.allowanceAmount > 0 && (
                                    <span className="text-xs text-gray-400">${sel.allowanceAmount.toLocaleString()} allowance</span>
                                  )}
                                  {sel.locked && (
                                    <Badge className="text-xs bg-slate-100 text-slate-600 flex items-center gap-1">
                                      <Lock className="h-2.5 w-2.5" /> Finalized
                                    </Badge>
                                  )}
                                  {!sel.locked && (
                                    <Badge className={`text-xs ${APPROVAL_COLORS[sel.clientApprovalStatus]}`}>
                                      {sel.clientApprovalStatus}
                                    </Badge>
                                  )}
                                  <Badge className={`text-xs ${ORDER_COLORS[sel.orderStatus]}`}>
                                    {sel.orderStatus}
                                  </Badge>
                                </div>
                              </button>

                              {/* Expanded items */}
                              {isExpanded && (
                                <div className="px-4 pb-4 space-y-3 border-t border-gray-100">
                                  {sel.notes && (
                                    <p className="text-xs text-gray-500 italic border-l-2 border-amber-300 pl-2 mt-2">{sel.notes}</p>
                                  )}

                                  {/* Designer files (PDFs/renderings) */}
                                  {sel.designerFiles?.length > 0 && (
                                    <div className="flex flex-wrap gap-2 mt-2">
                                      {sel.designerFiles.map(f => (
                                        <a key={f.id} href={f.url} target="_blank" rel="noreferrer"
                                          className="flex items-center gap-1.5 text-xs text-blue-600 hover:underline bg-blue-50 rounded-lg px-2 py-1.5">
                                          <FileText className="h-3 w-3" />
                                          {f.name}
                                        </a>
                                      ))}
                                    </div>
                                  )}

                                  {sel.items.filter(i => i.status !== 'removed').map((item, idx) => (
                                    <div key={item.id} className={`rounded-lg border p-3 ${item.status === 'approved' ? 'border-green-300 bg-green-50' : 'border-gray-200'}`}>
                                      <div className="flex gap-3">
                                        {/* Product image */}
                                        {item.imageUrls?.[0] ? (
                                          <img src={item.imageUrls[0]} alt={item.productName}
                                            className="w-16 h-16 rounded-lg object-cover flex-shrink-0 cursor-pointer"
                                            onClick={() => setLightboxUrl(item.imageUrls[0])} />
                                        ) : (
                                          <div className="w-16 h-16 rounded-lg bg-gray-100 flex items-center justify-center flex-shrink-0">
                                            <Package className="h-5 w-5 text-gray-300" />
                                          </div>
                                        )}
                                        <div className="flex-1 min-w-0">
                                          <div className="flex items-start justify-between gap-2">
                                            <div>
                                              <p className="text-sm font-semibold text-gray-900 leading-snug">{item.productName}</p>
                                              {item.size && <p className="text-xs text-gray-400">{item.size}</p>}
                                            </div>
                                            <div className="text-right flex-shrink-0">
                                              {item.costPerUnit > 0 && (
                                                <p className="text-sm font-bold text-gray-800">${item.costPerUnit}/{item.unit}</p>
                                              )}
                                              {(item.totalCost ?? 0) > 0 && (
                                                <p className="text-xs text-gray-500">${(item.totalCost ?? 0).toLocaleString()} total</p>
                                              )}
                                            </div>
                                          </div>

                                          {/* Install details */}
                                          <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-gray-500">
                                            {item.tileLayout && <span>Layout: <span className="text-gray-700">{item.tileLayout}</span></span>}
                                            {item.grout && <span>Grout: <span className="text-gray-700">{item.grout}</span></span>}
                                            {item.trim && <span>Trim: <span className="text-gray-700">{item.trim}</span></span>}
                                            {item.heightNote && <span>Height: <span className="text-gray-700">{item.heightNote}</span></span>}
                                            {item.sqftOrQty && <span>Qty: <span className="text-gray-700">{item.sqftOrQty} {item.unit}</span></span>}
                                          </div>

                                          {item.specialNotes && (
                                            <p className="text-xs text-orange-600 mt-1 font-medium">{item.specialNotes}</p>
                                          )}

                                          <div className="flex items-center gap-2 mt-2">
                                            {item.productUrl && (
                                              <a href={item.productUrl} target="_blank" rel="noreferrer"
                                                className="text-xs text-blue-600 hover:underline flex items-center gap-1">
                                                <ExternalLink className="h-3 w-3" /> View Product
                                              </a>
                                            )}
                                            {item.status === 'approved' && (
                                              <span className="text-xs text-green-600 flex items-center gap-1 font-medium">
                                                <CheckCircle2 className="h-3 w-3" /> Approved
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                      </div>
                                    </div>
                                  ))}

                                  {sel.items.length === 0 && (
                                    <p className="text-xs text-gray-400 text-center py-3">Your designer hasn't posted options yet.</p>
                                  )}

                                  {/* Approve button */}
                                  {canApprove && sel.items.filter(i => i.status !== 'removed').length > 0 && (
                                    <div className="flex items-center justify-between pt-2 border-t border-gray-100">
                                      {overage > 0 && (
                                        <p className="text-xs text-orange-600">+${overage.toLocaleString()} over allowance — change order will be created</p>
                                      )}
                                      <Button size="sm" className="ml-auto" onClick={() => setConfirmApprove({ sel, overage: Math.max(0, overage) })}
                                        style={{ backgroundColor: '#C9A96E', color: '#141414' }}>
                                        <CheckCircle2 className="h-3.5 w-3.5 mr-1" />
                                        Approve {sel.area}
                                      </Button>
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ))}

      {/* Approve Confirm Dialog */}
      <Dialog open={!!confirmApprove} onOpenChange={() => setConfirmApprove(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{(confirmApprove?.overage ?? 0) > 0 ? 'Approve with Overage' : 'Confirm Approval'}</DialogTitle>
          </DialogHeader>
          <div className="text-sm text-gray-600 py-2 space-y-2">
            {(confirmApprove?.overage ?? 0) > 0 ? (
              <p>These selections exceed your allowance by <strong className="text-orange-600">${(confirmApprove?.overage ?? 0).toLocaleString()}</strong>. A change order will be created for your review.</p>
            ) : (
              <p>You're approving the selections for <strong>{confirmApprove?.sel.room} — {confirmApprove?.sel.area}</strong>. This will notify your designer to proceed.</p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmApprove(null)}>Cancel</Button>
            <Button onClick={() => confirmApprove && approveMutation.mutate(confirmApprove)}
              disabled={approveMutation.isPending}
              style={{ backgroundColor: '#C9A96E', color: '#141414' }}>
              {approveMutation.isPending ? 'Approving...' : 'Approve'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {openProposal && (
        <ProposalFullScreen
          projectId={projectId}
          proposal={openProposal}
          onClose={() => setOpenProposal(null)}
          onSign={(decision) => { setSigning({ proposal: openProposal, decision }); }}
          onCommented={() => {
            queryClient.invalidateQueries({ queryKey: ['selectionProposals', projectId] });
          }}
        />
      )}
      {signing && (
        <SignProposalDialog
          projectId={projectId}
          proposal={signing.proposal}
          decision={signing.decision}
          onClose={() => setSigning(null)}
          onSigned={() => {
            setSigning(null);
            setOpenProposal(null);
            queryClient.invalidateQueries({ queryKey: ['selectionProposals', projectId] });
            queryClient.invalidateQueries({ queryKey: ['selections', projectId] });
            queryClient.invalidateQueries({ queryKey: ['changeOrders', projectId] });
          }}
        />
      )}

      {/* Image Lightbox */}
      <Dialog open={!!lightboxUrl} onOpenChange={() => setLightboxUrl(null)}>
        <DialogContent className="max-w-3xl p-2">
          {lightboxUrl && <img src={lightboxUrl} alt="Product" className="w-full rounded-lg" />}
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ── Full-screen proposal review ──────────────────────────────────────────────
// One grouped packet, readable on a phone: every item, its price or
// "price unknown" (never $0), then Approve & sign / Request changes.
function ProposalFullScreen({
  projectId, proposal, onClose, onSign, onCommented,
}: {
  projectId: string;
  proposal: SelectionProposal;
  onClose: () => void;
  onSign: (decision: 'approved' | 'rejected') => void;
  onCommented: () => void;
}) {
  const open = proposalIsOpen(proposal);
  const expired = proposalIsExpired(proposal);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [commenting, setCommenting] = useState(false);
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="flex h-[100dvh] max-h-[100dvh] w-screen max-w-none flex-col rounded-none p-0 sm:h-[92dvh] sm:max-w-3xl sm:rounded-xl">
        <DialogHeader className="border-b border-gray-100 px-4 py-3 text-left sm:px-6">
          <DialogTitle className="pr-8 text-base sm:text-lg">{proposal.title}</DialogTitle>
          <p className="text-xs text-gray-500">
            {proposal.items.length} item{proposal.items.length === 1 ? '' : 's'}
            {proposal.createdAt ? ` · sent ${proposal.createdAt.slice(0, 10)}` : ''}
            {proposal.signedAt ? ` · signed ${proposal.signedAt.slice(0, 10)}${proposal.decision ? ` (${proposal.decision})` : ''}` : ''}
            {proposalExpiryLabel(proposal) ? ` · ${proposalExpiryLabel(proposal)}` : ''}
            {proposal.commentCount > 0 ? ` · ${proposal.commentCount} comment${proposal.commentCount === 1 ? '' : 's'}` : ''}
            {proposalSignatureLabel(proposal) ? ` · ${proposalSignatureLabel(proposal)}` : ''}
          </p>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3 sm:px-6">
          {expired && (
            <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
              This approval request has expired and can no longer be signed.
              Ask your builder to reissue it — nothing was approved by it expiring.
            </p>
          )}
          {proposal.items.length === 0 && (
            <p className="py-8 text-center text-sm text-gray-400">
              This packet lists no items. Ask your builder to re-send it before signing anything.
            </p>
          )}
          {proposal.items.map((item) => (
            <div key={item.id} className="flex items-start justify-between gap-3 rounded-xl border border-gray-200 p-3">
              {item.imageUrl ? (
                <img src={item.imageUrl} alt={item.label} loading="lazy"
                  className="h-16 w-16 shrink-0 cursor-pointer rounded-lg object-cover"
                  onClick={() => setLightbox(item.imageUrl)} />
              ) : (
                <span className="hidden h-16 w-16 shrink-0 items-center justify-center rounded-lg bg-gray-50 sm:flex" aria-hidden>
                  <ImageIcon className="h-5 w-5 text-gray-300" />
                </span>
              )}
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-gray-900">{item.label}</p>
                {item.detail && <p className="mt-0.5 text-xs text-gray-500">{item.detail}</p>}
              </div>
              <p className="shrink-0 text-sm font-semibold tabular-nums text-gray-800">
                {item.amount !== null ? `$${item.amount.toLocaleString()}` : 'price unknown'}
              </p>
            </div>
          ))}
          {proposal.comment && (
            <p className="rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-600">Your comment: {proposal.comment}</p>
          )}
          <p className="pt-1 text-xs text-gray-500">
            Approving signs off on the selections above as shown. It does not by itself
            order anything — your builder confirms ordering, lead times, and any
            change order for amounts over allowance with you.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-gray-100 px-4 py-3 sm:px-6">
          <span className="text-sm text-gray-600">
            Packet total{' '}
            <strong className="tabular-nums text-gray-900">
              {proposal.totalAmount !== null ? `$${proposal.totalAmount.toLocaleString()}` : 'unknown'}
            </strong>
          </span>
          <span className="ml-auto flex flex-wrap gap-2">
            <Button variant="outline" onClick={onClose}>Close</Button>
            {open && proposal.items.length > 0 && (
              <>
                <Button variant="outline" onClick={() => setCommenting(true)}>
                  Comment / ask a question
                </Button>
                <Button variant="outline" className="gap-1 border-red-200 text-red-600"
                  onClick={() => onSign('rejected')}>
                  <XCircle className="h-4 w-4" /> Request changes
                </Button>
                <Button className="gap-1" style={{ backgroundColor: '#C9A96E', color: '#141414' }}
                  onClick={() => onSign('approved')}>
                  <PenLine className="h-4 w-4" /> Approve &amp; sign
                </Button>
              </>
            )}
          </span>
        </div>
      </DialogContent>
      {commenting && (
        <CommentProposalDialog
          projectId={projectId}
          proposal={proposal}
          onClose={() => setCommenting(false)}
          onCommented={() => { setCommenting(false); onCommented(); }}
        />
      )}
      <Dialog open={!!lightbox} onOpenChange={() => setLightbox(null)}>
        <DialogContent className="max-w-3xl p-2">
          {lightbox && <img src={lightbox} alt="Selection" className="w-full rounded-lg" />}
        </DialogContent>
      </Dialog>
    </Dialog>
  );
}

// Comment-only: question without deciding. Packet stays pending, nothing
// is approved or rejected, no signature needed.
function CommentProposalDialog({
  projectId, proposal, onClose, onCommented,
}: {
  projectId: string;
  proposal: SelectionProposal;
  onClose: () => void;
  onCommented: () => void;
}) {
  const { toast } = useToast();
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idempotencyKeyRef = useRef(
    `comment-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
  async function submit() {
    if (submitting) return;
    const built = buildCommentPayload({ comment, idempotencyKey: idempotencyKeyRef.current });
    if ('error' in built) { setError(built.error); return; }
    setSubmitting(true); setError(null);
    try {
      const res = await authFetch(
        `/api/projects/${projectId}/selection-proposals/${proposal.id}/decision`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(built.body) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Could not send comment (${res.status})`);
      toast({ title: 'Comment sent', description: 'Nothing was approved or rejected — this request is still waiting for your signature.' });
      onCommented();
    } catch (e: any) {
      setError(e?.message || 'Could not send comment. Nothing was decided.');
    } finally { setSubmitting(false); }
  }
  return (
    <Dialog open onOpenChange={(o) => { if (!o && !submitting) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader><DialogTitle>Comment on this request</DialogTitle></DialogHeader>
        <div className="space-y-3 text-sm text-gray-600">
          <p>Ask a question or note a concern. This does <strong>not</strong> approve
            or reject anything — the request stays open for your signature.</p>
          <Textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={4}
            maxLength={2000} aria-label="Comment"
            placeholder="e.g. Can we see this tile in a warmer tone?" />
          {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-red-700">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={submitting} onClick={onClose}>Cancel</Button>
          <Button disabled={submitting || !comment.trim()} onClick={submit}
            style={{ backgroundColor: '#C9A96E', color: '#141414' }}>
            {submitting ? 'Sending…' : 'Send comment'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Sign dialog: typed or drawn signature, consent, item exceptions ─────────
function SignProposalDialog({
  projectId, proposal, decision, onClose, onSigned,
}: {
  projectId: string;
  proposal: SelectionProposal;
  decision: 'approved' | 'rejected';
  onClose: () => void;
  onSigned: () => void;
}) {
  const { toast } = useToast();
  const [signatureType, setSignatureType] = useState<'typed' | 'drawn'>('typed');
  const [typedName, setTypedName] = useState(() => auth.currentUser?.displayName || '');
  const [comment, setComment] = useState('');
  const [consent, setConsent] = useState(false);
  // Second signer: first signer's exceptions are locked and pre-checked;
  // the server rejects any different set.
  const exceptionsLocked = proposal.awaitingSecondSignature;
  const [exceptionIds, setExceptionIds] = useState<Set<string>>(
    () => new Set(proposal.pendingExceptionIds));
  const [drawn, setDrawn] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const idempotencyKeyRef = useRef(
    `sign-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
  const drawingRef = useRef(false);

  // Prefill signer name once auth resolves, without overwriting typing.
  useEffect(() => {
    if (!typedName && auth.currentUser?.displayName) setTypedName(auth.currentUser.displayName);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const exceptions = useMemo(
    () => proposal.items.filter((i) => exceptionIds.has(i.id))
      .map((i) => ({ id: i.id, label: i.label })),
    [proposal.items, exceptionIds]);

  function canvasPos(e: React.PointerEvent<HTMLCanvasElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) * (e.currentTarget.width / rect.width),
      y: (e.clientY - rect.top) * (e.currentTarget.height / rect.height),
    };
  }
  function startDraw(e: React.PointerEvent<HTMLCanvasElement>) {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drawingRef.current = true;
    const ctx = e.currentTarget.getContext('2d');
    if (!ctx) return;
    const { x, y } = canvasPos(e);
    ctx.beginPath(); ctx.moveTo(x, y);
    ctx.lineWidth = 2.5; ctx.lineCap = 'round'; ctx.strokeStyle = '#141414';
  }
  function moveDraw(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!drawingRef.current) return;
    const ctx = e.currentTarget.getContext('2d');
    if (!ctx) return;
    const { x, y } = canvasPos(e);
    ctx.lineTo(x, y); ctx.stroke();
  }
  function endDraw() {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    setDrawn(canvasRef.current?.toDataURL('image/png') ?? null);
  }
  function clearDraw() {
    const c = canvasRef.current;
    c?.getContext('2d')?.clearRect(0, 0, c.width, c.height);
    setDrawn(null);
  }

  async function submit() {
    if (submitting) return;
    const built = buildSignPayload({
      decision, signatureType, typedName,
      drawnDataUrl: drawn, comment, consent, exceptions,
      consentVersion: proposal.consentVersion,
      // Stable per dialog open so a retry replays instead of double-signing.
      idempotencyKey: idempotencyKeyRef.current,
    });
    if ('error' in built) { setError(built.error); return; }
    setError(null);
    setSubmitting(true);
    try {
      const res = await authFetch(
        `/api/projects/${projectId}/selection-proposals/${proposal.id}/decision`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(built.body),
        });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          res.status === 404 || res.status === 501
            ? 'Electronic signing is not switched on yet — nothing was signed. Please tell your builder.'
            : data.error || `Signing failed (${res.status}). Nothing was signed — please try again.`);
      }
      const partial = data.status === 'awaiting_second_signature';
      toast({
        title: partial
          ? 'Signed — waiting for the second signature'
          : decision === 'approved' ? 'Signed — selections approved' : 'Sent back with your changes',
        description: partial
          ? 'Nothing is approved yet. The other client must also sign before these selections are approved.'
          : exceptions.length
            ? `${exceptions.length} item${exceptions.length === 1 ? '' : 's'} marked as exceptions for your builder to revisit.`
            : undefined,
      });
      onSigned();
    } catch (e: any) {
      // Guarded: stay in the dialog, keep the signature/comment, sign nothing.
      setError(e?.message || 'Signing failed. Nothing was signed — please try again.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !submitting) onClose(); }}>
      <DialogContent className="max-h-[92dvh] max-w-lg overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {decision === 'approved' ? 'Approve & sign' : 'Request changes & sign'}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-4 text-sm">
          <p className="text-gray-600">
            {proposal.title} — {proposal.items.length} item{proposal.items.length === 1 ? '' : 's'}
            {proposal.totalAmount !== null ? `, $${proposal.totalAmount.toLocaleString()}` : ', total price unknown'}.
          </p>

          {decision === 'approved' && proposal.items.length > 1 && (
            <fieldset className="space-y-1.5">
              <legend className="text-xs font-medium text-gray-500">
                {exceptionsLocked
                  ? 'Exceptions chosen by the first signer — your signature approves the same items'
                  : 'Exceptions — check any item you do NOT approve; the rest are approved as shown'}
              </legend>
              <div className="max-h-36 space-y-1 overflow-y-auto rounded-lg border border-gray-200 p-2">
                {proposal.items.map((item) => (
                  <label key={item.id} className="flex cursor-pointer items-center gap-2 text-sm">
                    <Checkbox
                      checked={exceptionIds.has(item.id)}
                      disabled={exceptionsLocked}
                      onCheckedChange={(v) => setExceptionIds((prev) => {
                        const n = new Set(prev);
                        v ? n.add(item.id) : n.delete(item.id);
                        return n;
                      })} />
                    <span className={exceptionIds.has(item.id) ? 'text-red-600 line-through' : 'text-gray-700'}>
                      {item.label}
                      {item.amount !== null ? ` — $${item.amount.toLocaleString()}` : ' — price unknown'}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          <div>
            <span className="mb-1 block text-xs font-medium text-gray-500">
              Comment {decision === 'rejected' ? '(required — what should change?)' : '(optional)'}
            </span>
            <Textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={3}
              placeholder={decision === 'rejected' ? 'e.g. Kitchen faucet — please show a brushed-nickel option' : 'Anything your builder should know?'} />
          </div>

          <div>
            <span className="mb-1 block text-xs font-medium text-gray-500">Your signature</span>
            <div className="mb-2 flex gap-2">
              {(['typed', 'drawn'] as const).map((t) => (
                <Button key={t} type="button" size="sm"
                  variant={signatureType === t ? 'default' : 'outline'}
                  onClick={() => setSignatureType(t)}>
                  {t === 'typed' ? 'Type my name' : 'Draw'}
                </Button>
              ))}
            </div>
            {signatureType === 'typed' ? (
              <>
                <Input value={typedName} onChange={(e) => setTypedName(e.target.value)}
                  placeholder="Full legal name" autoComplete="name" aria-label="Type your full legal name" />
                {typedName.trim() && (
                  <p className="mt-2 rounded-lg bg-gray-50 px-3 py-2 text-2xl text-gray-800"
                    style={{ fontFamily: 'cursive' }}>{typedName.trim()}</p>
                )}
              </>
            ) : (
              <>
                <canvas ref={canvasRef} width={640} height={220}
                  aria-label="Draw your signature"
                  className="h-36 w-full touch-none rounded-lg border border-dashed border-gray-300 bg-white"
                  onPointerDown={startDraw} onPointerMove={moveDraw}
                  onPointerUp={endDraw} onPointerCancel={endDraw} onPointerLeave={endDraw} />
                <div className="mt-1 flex items-center justify-between">
                  <span className="text-xs text-gray-400">Draw with your finger or mouse.</span>
                  <Button type="button" size="sm" variant="ghost" onClick={clearDraw}>Clear</Button>
                </div>
                <Input value={typedName} onChange={(e) => setTypedName(e.target.value)}
                  placeholder="Printed name (for the record)" autoComplete="name"
                  aria-label="Printed name" className="mt-1" />
              </>
            )}
          </div>

          <label className="flex cursor-pointer items-start gap-2 rounded-lg bg-gray-50 p-3 text-xs leading-relaxed text-gray-600">
            <Checkbox checked={consent} className="mt-0.5"
              onCheckedChange={(v) => setConsent(!!v)} />
            <span>
              {proposal.consentText ? `${proposal.consentText} ` : ''}
              I agree to sign electronically and to receive this record electronically.
              My {signatureType === 'typed' ? 'typed name' : 'drawn signature'} above is my
              signature for this {decision === 'approved' ? 'approval' : 'change request'}
              {exceptions.length ? `, with the ${exceptions.length} exception${exceptions.length === 1 ? '' : 's'} marked above` : ''}.
              I understand approval records my selection choices as shown and does not by
              itself authorize ordering; my builder confirms ordering and any change order
              for amounts over allowance.
            </span>
          </label>

          {error && (
            <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" disabled={submitting} onClick={onClose}>Cancel</Button>
          <Button disabled={submitting} onClick={submit}
            style={decision === 'approved' ? { backgroundColor: '#C9A96E', color: '#141414' } : undefined}
            variant={decision === 'approved' ? 'default' : 'destructive'}>
            {submitting ? 'Signing…' : decision === 'approved' ? 'Sign & approve' : 'Sign & send back'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
