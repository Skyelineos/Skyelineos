// Designer Portal — Selection Tracker panel for one room.
// Reads/writes the existing projects/{id}/selections collection (additive fields).
import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ExternalLink,
  FileText,
  FileUp,
  Image as ImageIcon,
  Link2,
  Pencil,
  Plus,
  Printer,
  Search,
  Send,
  ShieldCheck,
  ShoppingCart,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Checkbox } from '@/components/ui/checkbox';
import { useToast } from '@/hooks/use-toast';
import { formatCurrency } from '@/lib/utils';
import { MOODBOARD_CATEGORIES } from '@/lib/designer/portalTypes';
import {
  SELECTION_MILESTONES,
  computeVariance,
  selectionHasRequiredLink,
  type DesignSelection,
  type DesignerRoom,
} from '@/lib/designer/portalTypes';
import {
  PIPELINE_LABELS,
  SELECTION_PIPELINE,
  derivePipelineStatus,
  isPurchaseAuthorized,
  type SelectionPipelineStatus,
} from '@/lib/selections/pipeline';
import { buildSelectionSnapshotHtml } from '@/lib/selections/printSnapshot';
import { authFetch } from '@/lib/authFetch';
import { MaterioImportDialog } from './MaterioImportDialog';
import {
  authorizeSelectionPurchase,
  createSelection,
  fetchProjectAllowances,
  fetchProjectTasks,
  notifyClientDecided,
  setSelectionPipelineStatus,
  updateSelection,
  verifySelectionLink,
  type AllowanceLine,
  type ScheduleTaskRef,
} from '@/lib/designer/portalService';
import { AiActionsMenu } from './AiActionsMenu';
import {
  normalizeProposals, proposalExpiryLabel, proposalIsExpired, proposalIsOpen,
  proposalSignatureLabel,
  type SelectionProposal,
} from '@/components/client-portal/SelectionsBoard';
import { EmptyState, StatusBadge } from './shared';

// ── Materio-scale helpers (pure, exported for tests) ─────────────────────────
// A real Materio export is ~612 items / 625 options across 38 locations and
// 25 categories. At that scale search/filter/completeness must be instant and
// client-side, and "unknown" must never render as $0.

/** Loose option/spec fields that may ride on a selection doc (legacy items[],
 *  Materio finish/dimensions) without being in DesignSelection yet. */
export function selectionOptions(s: DesignSelection): any[] {
  const anyS = s as any;
  const raw = Array.isArray(anyS.items) ? anyS.items
    : Array.isArray(anyS.options) ? anyS.options : [];
  return raw.filter((i: any) => i && i.status !== 'removed');
}

export function selectionImageUrl(s: DesignSelection): string | null {
  const anyS = s as any;
  return s.imageUrl || anyS.imageUrls?.[0] ||
    selectionOptions(s).find((i) => i.imageUrls?.[0] || i.imageUrl)?.imageUrls?.[0] ||
    selectionOptions(s).find((i) => i.imageUrl)?.imageUrl || null;
}

/** Known price only. 0 / null / undefined = unknown, never $0. */
export function knownPrice(s: DesignSelection): number | null {
  if (typeof s.selectedAmount === 'number' && s.selectedAmount > 0) return s.selectedAmount;
  if (typeof s.unitPrice === 'number' && s.unitPrice > 0)
    return s.unitPrice * (s.quantity && s.quantity > 0 ? s.quantity : 1);
  const opt = selectionOptions(s).find((i) => Number(i.totalCost) > 0 || Number(i.costPerUnit) > 0);
  if (opt) return Number(opt.totalCost) > 0 ? Number(opt.totalCost) : Number(opt.costPerUnit);
  return null;
}

export type CompletenessField = 'vendor' | 'price' | 'SKU' | 'image' | 'lead time';
export function pricingCompleteness(s: DesignSelection): {
  missing: CompletenessField[]; complete: boolean; exempt: boolean;
} {
  if (s.isNotApplicable) return { missing: [], complete: true, exempt: true };
  const missing: CompletenessField[] = [];
  if (!s.vendor && !selectionOptions(s).some((i) => i.vendor)) missing.push('vendor');
  if (knownPrice(s) === null) missing.push('price');
  if (!s.sku && !selectionOptions(s).some((i) => i.sku || i.model)) missing.push('SKU');
  if (!selectionImageUrl(s)) missing.push('image');
  if (s.leadTimeDays == null) missing.push('lead time');
  return { missing, complete: missing.length === 0, exempt: false };
}

export function hasOptionOrSpec(s: DesignSelection): boolean {
  return Boolean(s.productUrl || s.specSheetUrl || s.isCustom ||
    selectionOptions(s).length > 0);
}

/** Hard blockers = cannot send for approval. Warnings = sendable, but the
 *  client is approving with gaps (missing vendor also blocks PO later). */
export function readyToSend(s: DesignSelection): {
  eligible: boolean; blockers: string[]; warnings: string[];
} {
  const blockers: string[] = [];
  const status = derivePipelineStatus(s);
  if (status !== 'proposed') blockers.push(`already ${PIPELINE_LABELS[status].toLowerCase()}`);
  if (s.isNotApplicable) blockers.push('marked N/A');
  if (s.isTBD) blockers.push('still TBD — nothing concrete to approve');
  if (!hasOptionOrSpec(s)) blockers.push('no option or product/spec link');
  if (s.clientApprovalStatus === 'Checking w/ Client')
    blockers.push('already sent — awaiting client');
  const warnings = pricingCompleteness(s).missing.map((m) => `missing ${m}`);
  return { eligible: blockers.length === 0, blockers, warnings };
}

/** Spec fields that differ from the latest approved snapshot. A change after
 *  approval must not silently ride on the old approval — it needs re-approval
 *  (new approval version), and purchase authorization stays separate. */
export function changedSinceApproval(s: DesignSelection): string[] {
  const history = Array.isArray(s.approvalHistory) ? s.approvalHistory : [];
  const snap: any = history[history.length - 1]?.snapshot;
  if (!snap) return [];
  const pairs: [string, unknown, unknown][] = [
    ['item', snap.itemName, s.itemName], ['vendor', snap.vendor, s.vendor],
    ['SKU', snap.sku, s.sku], ['manufacturer', snap.manufacturer, s.manufacturer],
    ['unit price', snap.unitPrice, s.unitPrice], ['quantity', snap.quantity, s.quantity],
    ['selected amount', snap.selectedAmount, s.selectedAmount],
    ['lead time', snap.leadTimeDays, s.leadTimeDays],
  ];
  return pairs
    .filter(([, a, b]) => (a ?? null) !== (b ?? null) && !(a == null && (b === 0 || b === '')))
    .map(([label]) => label);
}

/** Missing vendor (or unknown price) blocks purchase authorization / PO. */
export function purchaseBlockers(s: DesignSelection): string[] {
  const out: string[] = [];
  if (!s.vendor && !selectionOptions(s).some((i) => i.vendor))
    out.push('no vendor — cannot issue a PO');
  if (knownPrice(s) === null) out.push('price unknown — cannot issue a PO');
  const changed = changedSinceApproval(s);
  if (changed.length) out.push(`changed since approval (${changed.join(', ')}) — re-approve first`);
  return out;
}

export interface SelectionFilters {
  query: string; status: string; room: string; category: string; completeness: string;
}
export function filterSelections(list: DesignSelection[], f: SelectionFilters): DesignSelection[] {
  const q = f.query.trim().toLowerCase();
  return list.filter((s) => {
    if (f.status !== 'all') {
      if (f.status === 'awaiting-client') {
        if (s.clientApprovalStatus !== 'Checking w/ Client') return false;
      } else if (derivePipelineStatus(s) !== f.status) return false;
    }
    if (f.room !== 'all' && (s.room || '') !== f.room) return false;
    if (f.category !== 'all' && (s.category || '') !== f.category) return false;
    if (f.completeness !== 'all') {
      const c = pricingCompleteness(s);
      if (f.completeness === 'complete' && !c.complete) return false;
      if (f.completeness === 'incomplete' && c.complete) return false;
      if (f.completeness.startsWith('missing-') &&
          !c.missing.includes(f.completeness.slice(8) as CompletenessField)) return false;
    }
    if (q) {
      const hay = [s.itemName, s.category, s.room, s.vendor, s.manufacturer, s.sku,
        (s as any).finish, (s as any).dimensions, (s as any).size, s.notes,
        ...selectionOptions(s).flatMap((i) => [i.productName, i.vendor, i.sku])]
        .filter(Boolean).join(' ').toLowerCase();
      if (!q.split(/\s+/).every((word) => hay.includes(word))) return false;
    }
    return true;
  });
}

export function summarizeSelections(list: DesignSelection[]) {
  const byStatus = Object.fromEntries(SELECTION_PIPELINE.map((st) => [st, 0])) as
    Record<SelectionPipelineStatus, number>;
  let awaitingClient = 0, incomplete = 0, optionCount = 0, readyCount = 0, changedCount = 0;
  for (const s of list) {
    byStatus[derivePipelineStatus(s)]++;
    if (s.clientApprovalStatus === 'Checking w/ Client') awaitingClient++;
    if (!pricingCompleteness(s).complete) incomplete++;
    optionCount += selectionOptions(s).length;
    if (readyToSend(s).eligible) readyCount++;
    if (changedSinceApproval(s).length) changedCount++;
  }
  return { total: list.length, byStatus, awaitingClient, incomplete, optionCount, readyCount, changedCount };
}


interface Props {
  projectId: string;
  projectName: string;
  roomId: string;
  roomName: string;
  selections: DesignSelection[];
  /** All project selections + rooms (Materio matching, print snapshot). */
  allSelections?: DesignSelection[];
  rooms?: DesignerRoom[];
  canEdit: boolean;
  canReview: boolean;
  /** Staff only (admin/gc/PM): approval != purchase authorization. */
  canAuthorizePurchase?: boolean;
  /** Viewer role; designers may propose/approve/reopen but rules deny
   *  them ordered/delivered/installed + audit/authorization stamps. */
  viewerRole?: string;
}

export function SelectionTrackerPanel({
  projectId,
  projectName,
  roomId,
  roomName,
  selections,
  allSelections,
  rooms = [],
  canEdit,
  canReview,
  canAuthorizePurchase = false,
  viewerRole,
}: Props) {
  const [editing, setEditing] = useState<DesignSelection | null>(null);
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const { toast } = useToast();

  // Materio-scale browsing: instant search + filters over this room or the
  // whole project (612 items), windowed rendering so the DOM stays small.
  const hasProjectScope = !!allSelections && allSelections.length > selections.length;
  const [scope, setScope] = useState<'room' | 'project'>('room');
  const source = scope === 'project' && allSelections ? allSelections : selections;
  const [filters, setFilters] = useState<SelectionFilters>({
    query: '', status: 'all', room: 'all', category: 'all', completeness: 'all',
  });
  const setFilter = (k: keyof SelectionFilters, v: string) =>
    setFilters((f) => ({ ...f, [k]: v }));
  const [visibleCount, setVisibleCount] = useState(60);
  useEffect(() => { setVisibleCount(60); }, [filters, scope]);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [confirmBulk, setConfirmBulk] = useState(false);
  const [sending, setSending] = useState(false);
  // Staff view of e-sign packets: expiry + revoke (server-supported).
  const [proposals, setProposals] = useState<SelectionProposal[]>([]);
  const [proposalsError, setProposalsError] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<SelectionProposal | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [requireBothSigners, setRequireBothSigners] = useState(false);
  const [reissuingId, setReissuingId] = useState<string | null>(null);
  async function loadProposals() {
    try {
      const res = await authFetch(`/api/projects/${projectId}/selection-proposals`);
      if (res.status === 404 || res.status === 501) { setProposals([]); return; }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Could not load approval packets (${res.status})`);
      setProposals(normalizeProposals(data));
      setProposalsError(null);
    } catch (e: any) {
      setProposalsError(e?.message || 'Could not load approval packets');
    }
  }
  useEffect(() => { if (canEdit) void loadProposals(); }, [projectId, canEdit]); // eslint-disable-line react-hooks/exhaustive-deps
  async function revokeProposal() {
    if (!revoking || revokeBusy) return;
    setRevokeBusy(true);
    try {
      const res = await authFetch(
        `/api/projects/${projectId}/selection-proposals/${revoking.id}/revoke`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: revokeReason.trim() || undefined }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Could not revoke packet (${res.status})`);
      toast({ title: 'Approval packet revoked',
        description: 'The client can no longer sign it. Selections stay awaiting client until you re-send or change them.' });
      setRevoking(null); setRevokeReason('');
      await loadProposals();
    } catch (e: any) {
      toast({ title: 'Revoke failed', description: e?.message, variant: 'destructive' });
    } finally { setRevokeBusy(false); }
  }
  // Designer edited selections while a packet awaits the client: supersede
  // it with a new version snapshotting current selections and re-notify
  // the client(s). Earlier signatures on the old version no longer apply.
  async function reissueProposal(pr: SelectionProposal) {
    if (reissuingId) return;
    setReissuingId(pr.id);
    try {
      const res = await authFetch(
        `/api/projects/${projectId}/selection-proposals/${pr.id}/reissue`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'Selections updated by designer' }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Could not reissue packet (${res.status})`);
      toast({ title: `Packet reissued as version ${data.version ?? pr.version + 1}`,
        description: `Client${data.notifiedCount === 1 ? '' : 's'} re-notified (${data.notifiedCount ?? 0}). Any earlier signature on the old version no longer applies — fresh signature${pr.requiredSigners === 2 ? 's from both clients are' : ' is'} required.` });
      await loadProposals();
    } catch (e: any) {
      toast({ title: 'Reissue failed', description: e?.message, variant: 'destructive' });
    } finally { setReissuingId(null); }
  }

  const summary = useMemo(() => summarizeSelections(source), [source]);
  const filtered = useMemo(() => filterSelections(source, filters), [source, filters]);
  const visible = filtered.slice(0, visibleCount);
  const roomOptions = useMemo(
    () => [...new Set(source.map((x) => x.room).filter(Boolean) as string[])].sort(),
    [source]);
  const categoryOptions = useMemo(
    () => [...new Set(source.map((x) => x.category).filter(Boolean) as string[])].sort(),
    [source]);
  const checkedList = useMemo(
    () => source.filter((x) => checked.has(x.id)), [source, checked]);
  const bulkEligible = checkedList.filter((x) => readyToSend(x).eligible);
  const bulkSkipped = checkedList.filter((x) => !readyToSend(x).eligible);
  const bulkWarnings = bulkEligible.filter((x) => readyToSend(x).warnings.length);

  function printSnapshot() {
    const html = buildSelectionSnapshotHtml({
      projectName, roomName, selections: filtered, rooms,
    });
    const win = window.open('', '_blank');
    if (!win) {
      toast({ title: 'Pop-up blocked', description: 'Allow pop-ups to open the printable snapshot.', variant: 'destructive' });
      return;
    }
    win.document.write(html); win.document.close(); win.focus(); win.print();
  }

  const overAllowance = source.filter(
    (x) => knownPrice(x) !== null && (x.allowanceAmount || 0) > 0 && computeVariance(x) > 0).length;
  const missingLinks = source.filter((x) => !selectionHasRequiredLink(x)).length;

  function toggleChecked(id: string, on: boolean) {
    setChecked((prev) => { const n = new Set(prev); on ? n.add(id) : n.delete(id); return n; });
  }
  function checkAllVisibleEligible() {
    setChecked(new Set(filtered.filter((x) => readyToSend(x).eligible).map((x) => x.id)));
  }

  // Guarded bulk send-for-approval. Only proposed items with a concrete
  // option/spec that are not already awaiting the client. This does NOT
  // approve anything and does NOT authorize purchase/ordering.
  // Contract (docs/materio-vs-skyelineos.md): flip to awaiting-client, then
  // POST e-sign packet(s) of <=50; packet failure is reported, never hidden.
  async function bulkSendForApproval() {
    const items = bulkEligible;
    if (!items.length || sending) return;
    setSending(true);
    // 1) Flip to awaiting-client first: the proposal API only batches
    //    selections already in that state, and the flip is the send itself.
    let sent = 0; const failed: string[] = []; const flipped: DesignSelection[] = [];
    for (const item of items) {
      try {
        await updateSelection(projectId, item.id, {
          clientApprovalStatus: 'Checking w/ Client',
          designStatus: 'inReview',
        } as Partial<DesignSelection>);
        sent++; flipped.push(item);
      } catch (e: any) {
        failed.push(`${item.itemName || item.category || item.id}: ${e?.message || 'failed'}`);
      }
    }
    // 2) Create e-sign packet(s), max 50 items per packet (API limit).
    //    Contract: POST {title, items:[{selectionId, optionId?}], idempotencyKey}.
    //    A packet failure does not unsend: selections already await the
    //    client by status; say exactly that instead of claiming success.
    let packetNote = '';
    if (flipped.length) {
      const chunks: DesignSelection[][] = [];
      for (let i = 0; i < flipped.length; i += 50) chunks.push(flipped.slice(i, i + 50));
      let packets = 0; const packetErrors: string[] = [];
      for (const chunk of chunks) {
        try {
          const res = await authFetch(`/api/projects/${projectId}/selection-proposals`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: `${projectName} — selections for approval (${chunk.length})`,
              items: chunk.map((x) => {
                const opts = selectionOptions(x);
                const legacyOptions = Array.isArray((x as any).options) &&
                  (x as any).options.length > 0 && !Array.isArray((x as any).items);
                const chosen = opts.find((o: any) => o.status === 'approved') ||
                  opts.find((o: any) => o.status === 'proposed') || opts[0];
                return {
                  selectionId: x.id,
                  ...(legacyOptions && chosen?.id ? { optionId: String(chosen.id) } : {}),
                };
              }),
              requiredSigners: requireBothSigners ? 2 : 1,
              idempotencyKey: `bulk-${Date.now().toString(36)}-${chunk[0].id}`.slice(0, 120),
            }),
          });
          if (res.ok) packets++;
          else if (res.status === 404 || res.status === 501)
            packetErrors.push('signature-packet API is not live yet');
          else {
            const data = await res.json().catch(() => ({}));
            packetErrors.push(data.error || `packet creation failed (${res.status})`);
          }
        } catch (e: any) {
          packetErrors.push(e?.message || 'packet creation failed');
        }
      }
      packetNote = packets
        ? `${packets} e-sign packet${packets === 1 ? '' : 's'} created for the client to sign.`
        : `No e-sign packet was created (${packetErrors[0] || 'unknown error'}) — selections were still sent by status and the client can approve them individually.`;
      if (packets && packetErrors.length)
        packetNote += ` ${packetErrors.length} packet(s) failed: ${packetErrors[0]}`;
    }
    setSending(false);
    setConfirmBulk(false);
    setChecked((prev) => {
      const n = new Set(prev);
      flipped.forEach((x) => n.delete(x.id));
      return n;
    });
    toast({
      title: sent ? `Sent ${sent} selection${sent === 1 ? '' : 's'} for client approval` : 'Nothing was sent',
      description: [
        'Approval is not purchase authorization — nothing may be ordered from this alone.',
        packetNote,
        failed.length ? `Failed: ${failed.slice(0, 3).join('; ')}${failed.length > 3 ? ` (+${failed.length - 3} more)` : ''}` : '',
      ].filter(Boolean).join(' '),
      variant: failed.length && !sent ? 'destructive' : undefined,
    });
    void loadProposals();
  }

  const filterSelect = (
    label: string, key: keyof SelectionFilters, options: [string, string][],
  ) => (
    <label className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-none">
      <span className="text-[11px] font-medium uppercase tracking-wide text-gray-400">{label}</span>
      <Select value={filters[key]} onValueChange={(v) => setFilter(key, v)}>
        <SelectTrigger className="h-9 w-full text-xs sm:w-40" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}
        </SelectContent>
      </Select>
    </label>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="text-sm font-semibold text-gray-500 uppercase tracking-widest">
            Selections ({source.length})
          </h4>
          {overAllowance > 0 && <Badge tone="red">{overAllowance} over allowance</Badge>}
          {missingLinks > 0 && <Badge tone="amber">{missingLinks} missing links</Badge>}
          {summary.changedCount > 0 && (
            <Badge tone="red">{summary.changedCount} changed since approval</Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <AiActionsMenu scope="room" context={{ projectId, roomId, roomName }} />
          <Button size="sm" variant="outline" className="gap-1.5" onClick={printSnapshot} disabled={!filtered.length}>
            <Printer className="w-4 h-4" /> Print / PDF snapshot
          </Button>
          {canEdit && (
            <Button size="sm" variant="outline" className="gap-1.5" onClick={() => setImporting(true)}>
              <FileUp className="w-4 h-4" /> Materio CSV
            </Button>
          )}
          {canEdit && (
            <Button size="sm" className="gap-1.5" onClick={() => setAdding(true)}>
              <Plus className="w-4 h-4" /> Add selection
            </Button>
          )}
        </div>
      </div>

      {/* E-sign packets (staff): expiry visible, pending packets revocable */}
      {canEdit && (proposals.length > 0 || proposalsError) && (
        <div className="space-y-2" aria-label="Approval packets">
          <h5 className="text-xs font-semibold uppercase tracking-wide text-gray-400">
            Approval packets sent to client
          </h5>
          {proposalsError && (
            <p className="flex flex-wrap items-center gap-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
              {proposalsError}
              <button type="button" className="font-medium underline" onClick={() => void loadProposals()}>Retry</button>
            </p>
          )}
          {proposals.slice(0, 10).map((pr) => (
            <div key={pr.id} className="flex flex-wrap items-center gap-2 rounded-xl border border-gray-200 bg-white p-3 text-sm">
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-gray-800">{pr.title}</span>
                <span className="block text-xs text-gray-500">
                  {pr.items.length} item{pr.items.length === 1 ? '' : 's'}
                  {pr.totalAmount !== null ? ` · $${pr.totalAmount.toLocaleString()}` : ' · total price unknown'}
                  {proposalExpiryLabel(pr) ? ` · ${proposalExpiryLabel(pr)}` : ''}
                  {pr.commentCount > 0 ? ` · ${pr.commentCount} client comment${pr.commentCount === 1 ? '' : 's'}` : ''}
                  {proposalSignatureLabel(pr) ? ` · ${proposalSignatureLabel(pr)}` : ''}
                </span>
              </span>
              <span className={`rounded-full px-2 py-0.5 text-xs ${proposalIsOpen(pr) ? 'bg-amber-100 text-amber-800' : proposalIsExpired(pr) ? 'bg-red-50 text-red-600' : 'bg-gray-100 text-gray-600'}`}>
                {pr.awaitingSecondSignature && proposalIsOpen(pr) ? '1 of 2 signed'
                  : proposalIsOpen(pr) ? 'Awaiting signature' : proposalIsExpired(pr) ? 'Expired' : (pr.decision || pr.status)}
              </span>
              {(proposalIsOpen(pr) || proposalIsExpired(pr) || pr.status === 'revoked') && (
                <Button size="sm" variant="outline" className="h-8"
                  disabled={reissuingId === pr.id}
                  onClick={() => void reissueProposal(pr)}>
                  {reissuingId === pr.id ? 'Reissuing…' : 'Reissue & re-notify'}
                </Button>
              )}
              {proposalIsOpen(pr) && (
                <Button size="sm" variant="outline" className="h-8 border-red-200 text-red-600"
                  onClick={() => { setRevoking(pr); setRevokeReason(''); }}>
                  Revoke
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Status / option summary — counts, never invented dollars */}
      <div className="flex flex-wrap gap-1.5 text-xs" aria-label="Selection summary">
        {SELECTION_PIPELINE.map((st) => (
          <button key={st} type="button"
            onClick={() => setFilter('status', filters.status === st ? 'all' : st)}
            className={`rounded-full px-2.5 py-1 ${filters.status === st ? 'bg-[#C9A96E]/25 font-semibold text-[#8a6a3a]' : 'bg-gray-100 text-gray-600'}`}>
            {PIPELINE_LABELS[st]} {summary.byStatus[st]}
          </button>
        ))}
        <button type="button"
          onClick={() => setFilter('status', filters.status === 'awaiting-client' ? 'all' : 'awaiting-client')}
          className={`rounded-full px-2.5 py-1 ${filters.status === 'awaiting-client' ? 'bg-blue-100 font-semibold text-blue-700' : 'bg-gray-100 text-gray-600'}`}>
          Awaiting client {summary.awaitingClient}
        </button>
        <span className="rounded-full bg-gray-100 px-2.5 py-1 text-gray-600">
          {summary.optionCount} option{summary.optionCount === 1 ? '' : 's'}
        </span>
        <span className="rounded-full bg-gray-100 px-2.5 py-1 text-gray-600">
          {summary.incomplete} pricing-incomplete
        </span>
        <span className="rounded-full bg-emerald-50 px-2.5 py-1 text-emerald-700">
          {summary.readyCount} ready to send
        </span>
      </div>

      {/* Search + filters (sticky so they stay reachable in a 612-item list) */}
      <div className="sticky top-0 z-10 -mx-1 space-y-2 bg-white/95 px-1 py-2 backdrop-blur">
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex min-w-[180px] flex-[2] flex-col gap-1">
            <span className="text-[11px] font-medium uppercase tracking-wide text-gray-400">Search</span>
            <span className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
              <Input value={filters.query} aria-label="Search selections"
                onChange={(e) => setFilter('query', e.target.value)}
                placeholder="Item, SKU, vendor, finish, room…"
                className="h-9 pl-8 pr-8 text-sm" />
              {filters.query && (
                <button type="button" aria-label="Clear search"
                  onClick={() => setFilter('query', '')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400">
                  <X className="h-4 w-4" />
                </button>
              )}
            </span>
          </label>
          {hasProjectScope && (
            <label className="flex flex-col gap-1">
              <span className="text-[11px] font-medium uppercase tracking-wide text-gray-400">Scope</span>
              <Select value={scope} onValueChange={(v) => { setScope(v as 'room' | 'project'); setChecked(new Set()); }}>
                <SelectTrigger className="h-9 w-36 text-xs" aria-label="Scope"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="room">This room ({selections.length})</SelectItem>
                  <SelectItem value="project">Whole project ({allSelections!.length})</SelectItem>
                </SelectContent>
              </Select>
            </label>
          )}
          {filterSelect('Status', 'status', [
            ['all', 'All statuses'],
            ...SELECTION_PIPELINE.map((st) => [st, PIPELINE_LABELS[st]] as [string, string]),
            ['awaiting-client', 'Awaiting client'],
          ])}
          {roomOptions.length > 1 && filterSelect('Room / location', 'room', [
            ['all', 'All rooms'], ...roomOptions.map((r) => [r, r] as [string, string]),
          ])}
          {categoryOptions.length > 1 && filterSelect('Category', 'category', [
            ['all', 'All categories'], ...categoryOptions.map((c) => [c, c] as [string, string]),
          ])}
          {filterSelect('Pricing', 'completeness', [
            ['all', 'Any completeness'], ['complete', 'Pricing complete'],
            ['incomplete', 'Pricing incomplete'], ['missing-vendor', 'Missing vendor'],
            ['missing-price', 'Missing price'], ['missing-SKU', 'Missing SKU'],
            ['missing-image', 'Missing image'], ['missing-lead time', 'Missing lead time'],
          ])}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500">
          <span>Showing {visible.length} of {filtered.length}{filtered.length !== source.length ? ` (filtered from ${source.length})` : ''}</span>
          {canEdit && filtered.some((x) => readyToSend(x).eligible) && (
            <button type="button" className="font-medium text-[#8a6a3a] underline" onClick={checkAllVisibleEligible}>
              Select all ready-to-send in view ({filtered.filter((x) => readyToSend(x).eligible).length})
            </button>
          )}
          {(filters.query || filters.status !== 'all' || filters.room !== 'all' ||
            filters.category !== 'all' || filters.completeness !== 'all') && (
            <button type="button" className="underline"
              onClick={() => setFilters({ query: '', status: 'all', room: 'all', category: 'all', completeness: 'all' })}>
              Clear filters
            </button>
          )}
        </div>
      </div>

      {!source.length && (
        <EmptyState icon={Link2} title="No selections for this room"
          hint={canEdit ? 'Track products, allowances, and approvals here.' : 'Selections will appear as the designer adds them.'} />
      )}
      {source.length > 0 && !filtered.length && (
        <EmptyState icon={Search} title="No selections match"
          hint="Try a different search or clear the filters." />
      )}

      <div className="space-y-3">
        {visible.map((s) => (
          <SelectionRow
            key={s.id}
            projectId={projectId}
            projectName={projectName}
            roomName={s.room || roomName}
            showRoom={scope === 'project'}
            selection={s}
            canEdit={canEdit}
            canReview={canReview}
            canAuthorizePurchase={canAuthorizePurchase}
            isDesigner={viewerRole === 'designer'}
            checked={canEdit ? checked.has(s.id) : undefined}
            onCheckedChange={canEdit ? (on) => toggleChecked(s.id, on) : undefined}
            onSendSingle={canEdit ? () => { setChecked(new Set([s.id])); setConfirmBulk(true); } : undefined}
            onEdit={() => setEditing(s)}
          />
        ))}
      </div>

      {/* Windowed rendering: variable-height cards make true virtualization
          fragile, so render in chunks — DOM stays ~60 cards at 612 items. */}
      {filtered.length > visible.length && (
        <div className="flex flex-wrap items-center justify-center gap-2 py-2">
          <Button size="sm" variant="outline" onClick={() => setVisibleCount((n) => n + 60)}>
            Show next 60 ({filtered.length - visible.length} remaining)
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setVisibleCount(filtered.length)}>
            Show all {filtered.length}
          </Button>
        </div>
      )}

      {/* Sticky bulk action bar */}
      {canEdit && checked.size > 0 && (
        <div className="sticky bottom-2 z-10 flex flex-wrap items-center gap-2 rounded-xl border border-[#C9A96E]/50 bg-white/95 p-3 shadow-lg backdrop-blur">
          <span className="text-sm font-medium text-gray-800">
            {checked.size} selected · {bulkEligible.length} ready to send
            {bulkSkipped.length > 0 && <span className="text-amber-700"> · {bulkSkipped.length} will be skipped</span>}
          </span>
          <span className="text-xs text-gray-500">Sending asks for approval. It does not approve or authorize ordering.</span>
          <span className="ml-auto flex gap-2">
            <Button size="sm" variant="ghost" onClick={() => setChecked(new Set())}>Clear</Button>
            <Button size="sm" className="gap-1.5" disabled={!bulkEligible.length || sending}
              onClick={() => setConfirmBulk(true)}>
              <Send className="h-3.5 w-3.5" /> Send {bulkEligible.length} for approval
            </Button>
          </span>
        </div>
      )}

      <Dialog open={confirmBulk} onOpenChange={(o) => { if (!o && !sending) setConfirmBulk(false); }}>
        <DialogContent className="max-h-[90vh] max-w-lg overflow-auto">
          <DialogHeader>
            <DialogTitle>Send {bulkEligible.length} selection{bulkEligible.length === 1 ? '' : 's'} for client approval?</DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-sm text-gray-600">
            <ul className="max-h-40 space-y-1 overflow-auto">
              {bulkEligible.slice(0, 10).map((x) => (
                <li key={x.id} className="truncate">• {x.itemName || x.category || x.id}{x.room ? ` — ${x.room}` : ''}</li>
              ))}
              {bulkEligible.length > 10 && <li>• …and {bulkEligible.length - 10} more</li>}
            </ul>
            {bulkEligible.some((x) => knownPrice(x) !== null && (x.allowanceAmount || 0) > 0 && computeVariance(x) > 0) && (
              <p className="rounded-lg bg-red-50 px-3 py-2 text-red-700">
                Some of these are over allowance. Over-allowance items cannot be
                batch e-signed (their change order must be created through the
                single-item approve route) — they will still be sent by status,
                and the packet step will report the refusal.
              </p>
            )}
            {bulkWarnings.length > 0 && (
              <p className="rounded-lg bg-amber-50 px-3 py-2 text-amber-800">
                {bulkWarnings.length} of these have pricing gaps (
                {[...new Set(bulkWarnings.flatMap((x) => readyToSend(x).warnings))].join(', ')}).
                The client would approve without that information. Missing vendor or
                unknown price still blocks any purchase order later.
              </p>
            )}
            {bulkSkipped.length > 0 && (
              <div className="rounded-lg bg-gray-50 px-3 py-2">
                <p className="font-medium text-gray-700">{bulkSkipped.length} selected will NOT be sent:</p>
                <ul className="mt-1 space-y-0.5 text-xs">
                  {bulkSkipped.slice(0, 6).map((x) => (
                    <li key={x.id}>{x.itemName || x.category || x.id} — {readyToSend(x).blockers.join('; ')}</li>
                  ))}
                  {bulkSkipped.length > 6 && <li>…and {bulkSkipped.length - 6} more</li>}
                </ul>
              </div>
            )}
            <label className="flex cursor-pointer items-start gap-2 rounded-lg bg-gray-50 p-3">
              <Checkbox checked={requireBothSigners} className="mt-0.5"
                onCheckedChange={(v) => setRequireBothSigners(!!v)} />
              <span>Require <strong>both clients</strong> (spouses) to sign.
                Nothing is approved until two different clients have signed;
                either one can send it back.</span>
            </label>
            <p>This creates an approval request (e-sign packet when that API is live).
              It does <strong>not</strong> approve the selections and does <strong>not</strong> authorize
              purchasing or ordering anything.</p>
          </div>
          <DialogFooter>
            <Button variant="ghost" disabled={sending} onClick={() => setConfirmBulk(false)}>Cancel</Button>
            <Button disabled={sending || !bulkEligible.length} onClick={bulkSendForApproval}>
              {sending ? 'Sending…' : `Send ${bulkEligible.length} for approval`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!revoking} onOpenChange={(o) => { if (!o && !revokeBusy) setRevoking(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Revoke this approval packet?</DialogTitle></DialogHeader>
          <div className="space-y-3 text-sm text-gray-600">
            <p>The client will no longer be able to sign
              {revoking ? <> <strong>{revoking.title}</strong></> : ' this packet'}.
              Nothing is approved or rejected by revoking, and no purchase is authorized.
              You can send a fresh packet after fixing the selections.</p>
            <Textarea value={revokeReason} onChange={(e) => setRevokeReason(e.target.value)}
              rows={2} maxLength={500} aria-label="Revoke reason (optional)"
              placeholder="Reason (optional, kept in the audit record)" />
          </div>
          <DialogFooter>
            <Button variant="ghost" disabled={revokeBusy} onClick={() => setRevoking(null)}>Cancel</Button>
            <Button disabled={revokeBusy} onClick={revokeProposal}
              className="bg-red-600 text-white hover:bg-red-700">
              {revokeBusy ? 'Revoking…' : 'Revoke packet'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {importing && (
        <MaterioImportDialog
          projectId={projectId}
          allSelections={allSelections || selections}
          rooms={rooms}
          onClose={() => setImporting(false)}
        />
      )}

      {(adding || editing) && (
        <SelectionDialog
          projectId={projectId}
          roomId={editing?.roomId || roomId}
          roomName={editing?.room || roomName}
          existing={editing}
          onClose={() => {
            setAdding(false);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}

function Badge({
  children,
  tone,
}: {
  children: React.ReactNode;
  tone: 'red' | 'amber';
}) {
  const cls =
    tone === 'red' ? 'bg-red-50 text-red-600' : 'bg-amber-50 text-amber-700';
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${cls}`}
    >
      <AlertTriangle className="w-3 h-3" /> {children}
    </span>
  );
}

function SelectionRow({
  projectId,
  projectName,
  roomName,
  showRoom = false,
  selection: s,
  canEdit,
  canReview,
  canAuthorizePurchase,
  isDesigner,
  checked,
  onCheckedChange,
  onSendSingle,
  onEdit,
}: {
  projectId: string;
  projectName: string;
  roomName: string;
  showRoom?: boolean;
  selection: DesignSelection;
  canEdit: boolean;
  canReview: boolean;
  canAuthorizePurchase: boolean;
  isDesigner: boolean;
  checked?: boolean;
  onCheckedChange?: (on: boolean) => void;
  /** Single-item send: same guarded packet flow as bulk, one selection. */
  onSendSingle?: () => void;
  onEdit: () => void;
}) {
  const { toast } = useToast();
  const [lightbox, setLightbox] = useState<string | null>(null);
  const variance = computeVariance(s);
  const over = variance > 0;
  const hasLink = selectionHasRequiredLink(s);
  const status = derivePipelineStatus(s);
  const statusIdx = SELECTION_PIPELINE.indexOf(status);
  const purchaseAuthorized = isPurchaseAuthorized(s);
  const history = Array.isArray(s.approvalHistory) ? s.approvalHistory : [];
  const latestApproval = history[history.length - 1];
  const completeness = pricingCompleteness(s);
  const readiness = readyToSend(s);
  const changedFields = changedSinceApproval(s);
  const poBlockers = purchaseBlockers(s);
  const options = selectionOptions(s);
  const imageUrl = selectionImageUrl(s);
  const price = knownPrice(s);
  const allowanceKnown = typeof s.allowanceAmount === 'number' && s.allowanceAmount > 0;

  async function advance(next: SelectionPipelineStatus) {
    if (next === 'approved' && !hasLink) {
      toast({
        title: 'Add a product or spec link first',
        description: 'Or mark the selection Custom / TBD / N/A.',
        variant: 'destructive',
      });
      return;
    }
    try {
      if (canReview && next === 'approved') {
        // Client approval is server-only (rules deny direct writes; the
        // route prices overage, mints any CO, and stamps the approval
        // version/audit). Approval does NOT authorize purchase.
        const res = await authFetch(
          `/api/projects/${projectId}/selections/${s.id}/approve`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          }
        );
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || 'Failed to approve selection');
        }
      } else {
        await setSelectionPipelineStatus(projectId, s, next, {
          asDesigner: isDesigner,
        });
      }
      const vars = {
        itemName: s.itemName || s.category || 'a selection',
        room: roomName,
        projectName,
      };
      if (canReview && next === 'approved') {
        void notifyClientDecided(projectId, { ...vars, decision: 'approved' });
      } else if (canReview && next === 'proposed') {
        void notifyClientDecided(projectId, { ...vars, decision: 'rejected' });
      }
    } catch (e: any) {
      toast({
        title: 'Update failed',
        description: e?.message,
        variant: 'destructive',
      });
    }
  }

  async function authorize() {
    if (poBlockers.length) {
      toast({
        title: 'Cannot authorize purchase yet',
        description: poBlockers.join('; ') + '. Approval alone never authorizes ordering.',
        variant: 'destructive',
      });
      return;
    }
    try {
      await authorizeSelectionPurchase(projectId, s);
      toast({
        title: 'Purchase authorized',
        description: 'This selection may now be ordered.',
      });
    } catch (e: any) {
      toast({
        title: 'Could not authorize purchase',
        description: e?.message,
        variant: 'destructive',
      });
    }
  }

  return (
    <div className={`rounded-xl border bg-white p-3 sm:p-4 ${checked ? 'border-[#C9A96E] ring-1 ring-[#C9A96E]/40' : 'border-gray-200'}`}>
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
        {onCheckedChange && (
          <span className="flex items-center gap-2 pt-0.5">
            <Checkbox checked={!!checked} aria-label={`Select ${s.itemName || s.category || 'selection'} for bulk send`}
              onCheckedChange={(v) => onCheckedChange(!!v)} />
            <span className="text-xs text-gray-400 sm:hidden">Select for bulk send</span>
          </span>
        )}
        {imageUrl ? (
          <img src={imageUrl} alt={s.itemName || s.category || 'Selection'} loading="lazy"
            className="h-16 w-16 shrink-0 cursor-pointer rounded-lg object-cover"
            onClick={() => setLightbox(imageUrl)} />
        ) : (
          <span className="hidden h-16 w-16 shrink-0 items-center justify-center rounded-lg bg-gray-50 sm:flex" aria-hidden>
            <ImageIcon className="h-5 w-5 text-gray-300" />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <p className="font-medium text-gray-900">
              {s.itemName || s.category || 'Untitled selection'}
            </p>
            <StatusBadge status={status} />
            {s.isTBD && (
              <span className="text-xs rounded-full bg-gray-100 px-2 py-0.5 text-gray-500">
                TBD
              </span>
            )}
            {s.isCustom && (
              <span className="text-xs rounded-full bg-gray-100 px-2 py-0.5 text-gray-500">
                Custom
              </span>
            )}
            {s.isNotApplicable && (
              <span className="text-xs rounded-full bg-gray-100 px-2 py-0.5 text-gray-500">
                N/A
              </span>
            )}
            {s.source === 'materio-csv' && (
              <span className="text-xs rounded-full bg-blue-50 px-2 py-0.5 text-blue-600">
                Materio
              </span>
            )}
            {changedFields.length > 0 && (
              <span className="text-xs rounded-full bg-red-50 px-2 py-0.5 font-medium text-red-600">
                Changed since approval: {changedFields.join(', ')} — needs re-approval
              </span>
            )}
            {status === 'proposed' && canEdit && (
              readiness.eligible ? (
                <span className="text-xs rounded-full bg-emerald-50 px-2 py-0.5 text-emerald-700">
                  Ready to send{readiness.warnings.length ? ` (gaps: ${readiness.warnings.join(', ')})` : ''}
                </span>
              ) : (
                <span className="text-xs rounded-full bg-gray-100 px-2 py-0.5 text-gray-500">
                  Not ready: {readiness.blockers.join('; ')}
                </span>
              )
            )}
          </div>
          <p className="text-xs text-gray-500 mt-0.5">
            {[
              showRoom ? s.room : null,
              s.category,
              s.vendor,
              s.manufacturer,
              s.sku ? `SKU ${s.sku}` : null,
              (s as any).finish ? `Finish ${(s as any).finish}` : null,
              (s as any).dimensions || (s as any).size || null,
              s.leadTimeDays != null ? `${s.leadTimeDays}-day lead` : null,
              options.length ? `${options.length} option${options.length === 1 ? '' : 's'}` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>

          {/* Pipeline stepper */}
          <div className="flex items-center gap-1 mt-2 flex-wrap" aria-label={`Status: ${PIPELINE_LABELS[status]}`}>
            {SELECTION_PIPELINE.map((step, i) => (
              <span key={step} className="flex items-center gap-1">
                <span
                  className={`text-[11px] rounded-full px-2 py-0.5 ${
                    i < statusIdx
                      ? 'bg-emerald-50 text-emerald-700'
                      : i === statusIdx
                        ? 'bg-[#C9A96E]/20 text-[#8a6a3a] font-semibold'
                        : 'bg-gray-50 text-gray-400'
                  }`}
                >
                  {PIPELINE_LABELS[step]}
                </span>
                {i < SELECTION_PIPELINE.length - 1 && (
                  <span className="text-gray-300 text-[11px]">→</span>
                )}
              </span>
            ))}
          </div>

          {/* Approval audit + purchase authorization (separate things) */}
          {status !== 'proposed' && (
            <p className="text-xs text-gray-500 mt-2">
              Approved
              {s.approvalVersion ? ` v${s.approvalVersion}` : ''}
              {latestApproval
                ? ` by ${latestApproval.approvedByName || 'client'} on ${latestApproval.approvedAt.slice(0, 10)}`
                : s.approvedByName
                  ? ` by ${s.approvedByName}`
                  : ''}
              {' · '}
              {purchaseAuthorized ? (
                <span className="text-emerald-600 font-medium">
                  Purchase authorized
                  {s.purchaseAuthorizedByName
                    ? ` by ${s.purchaseAuthorizedByName}`
                    : ''}
                </span>
              ) : (
                <span className="text-amber-700 font-medium">
                  Purchase NOT authorized (approval alone does not authorize
                  ordering)
                </span>
              )}
            </p>
          )}
          {history.length > 1 && (
            <details className="text-xs text-gray-400 mt-1">
              <summary className="cursor-pointer">
                Approval history ({history.length} versions)
              </summary>
              <ul className="mt-1 space-y-0.5">
                {history.map((h) => (
                  <li key={h.version}>
                    v{h.version} — {h.approvedByName || h.approvedBy} ·{' '}
                    {h.approvedAt.slice(0, 10)}
                    {h.snapshot?.selectedAmount != null
                      ? ` · ${formatCurrency(h.snapshot.selectedAmount)}`
                      : ''}
                    {h.snapshot?.sku ? ` · SKU ${h.snapshot.sku}` : ''}
                  </li>
                ))}
              </ul>
            </details>
          )}

          {/* Budget line */}
          <div className="flex items-center gap-4 mt-2 text-sm flex-wrap">
            <span className="text-gray-500">
              Allowance{' '}
              <span className="font-medium text-gray-800 tabular-nums">
                {allowanceKnown ? formatCurrency(s.allowanceAmount!) : 'not set'}
              </span>
            </span>
            {typeof s.unitPrice === 'number' && s.unitPrice > 0 && (
              <span className="text-gray-500">
                Unit{' '}
                <span className="font-medium text-gray-800 tabular-nums">
                  {formatCurrency(s.unitPrice)}
                </span>
                {s.quantity != null ? ` × ${s.quantity}` : ''}
              </span>
            )}
            <span className="text-gray-500">
              Selected{' '}
              <span className="font-medium text-gray-800 tabular-nums">
                {price !== null ? formatCurrency(price) : 'price unknown'}
              </span>
            </span>
            {price !== null && allowanceKnown ? (
              <span className={over ? 'text-red-600 font-semibold tabular-nums' : 'text-emerald-600 font-medium tabular-nums'}>
                {over ? '+' : ''}{formatCurrency(variance)} vs allowance
              </span>
            ) : (
              <span className="text-xs text-gray-400">variance unknown until price and allowance are known</span>
            )}
          </div>

          {/* Pricing completeness — what is still missing, by name */}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {completeness.exempt ? (
              <span className="text-xs rounded-full bg-gray-100 px-2 py-0.5 text-gray-500">N/A — completeness exempt</span>
            ) : completeness.complete ? (
              <span className="text-xs rounded-full bg-emerald-50 px-2 py-0.5 text-emerald-700">Pricing complete</span>
            ) : completeness.missing.map((m) => (
              <span key={m} className="text-xs rounded-full bg-amber-50 px-2 py-0.5 text-amber-700">
                Missing {m}{m === 'vendor' || m === 'price' ? ' · blocks PO' : ''}
              </span>
            ))}
          </div>

          {/* Option compare (Materio items often carry 2+ options) */}
          {options.length > 1 && (
            <details className="mt-2">
              <summary className="cursor-pointer text-xs font-medium text-[#8a6a3a]">
                Compare {options.length} options
              </summary>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                {options.map((o: any, i: number) => (
                  <div key={o.id || i} className={`rounded-lg border p-2 text-xs ${o.status === 'approved' ? 'border-emerald-300 bg-emerald-50' : 'border-gray-200'}`}>
                    <p className="font-medium text-gray-800">{o.productName || o.name || `Option ${i + 1}`}</p>
                    <p className="mt-0.5 text-gray-500">
                      {[o.vendor, o.sku ? `SKU ${o.sku}` : null, o.finish, o.size || o.dimensions,
                        o.status && o.status !== 'proposed' ? o.status : null].filter(Boolean).join(' · ') || 'No spec details'}
                    </p>
                    <p className="mt-0.5 tabular-nums text-gray-700">
                      {Number(o.totalCost) > 0 ? formatCurrency(Number(o.totalCost))
                        : Number(o.costPerUnit) > 0 ? `${formatCurrency(Number(o.costPerUnit))}${o.unit ? `/${o.unit}` : ''}`
                        : 'price unknown'}
                    </p>
                    {o.productUrl && (
                      <a href={o.productUrl} target="_blank" rel="noreferrer" className="text-blue-600">Product</a>
                    )}
                  </div>
                ))}
              </div>
            </details>
          )}

          {/* Warnings */}
          <div className="flex flex-wrap gap-2 mt-2">
            {!hasLink && (
              <Badge tone="amber">Missing product / spec link</Badge>
            )}
            {over && <Badge tone="red">Over allowance</Badge>}
            {s.dueDate && (
              <span className="text-xs text-gray-400">
                Due {fmtDate(s.dueDate)}
              </span>
            )}
            {s.requiredBeforeTrade && (
              <span className="text-xs text-gray-400">
                Needed before {s.requiredBeforeTrade}
              </span>
            )}
            {s.linkedScheduleMilestone && (
              <span className="text-xs text-indigo-500">
                → {s.linkedScheduleMilestone}
              </span>
            )}
          </div>

          {/* Links */}
          <div className="flex flex-wrap gap-3 mt-2">
            {s.productUrl && (
              <a
                href={s.productUrl}
                target="_blank"
                rel="noreferrer"
                className="text-xs text-blue-600 inline-flex items-center gap-0.5"
              >
                <ExternalLink className="w-3 h-3" /> Product
              </a>
            )}
            {s.specSheetUrl && (
              <a
                href={s.specSheetUrl}
                target="_blank"
                rel="noreferrer"
                className="text-xs text-blue-600 inline-flex items-center gap-0.5"
              >
                <FileText className="w-3 h-3" /> Spec sheet
              </a>
            )}
            {s.vendorUrl && (
              <a
                href={s.vendorUrl}
                target="_blank"
                rel="noreferrer"
                className="text-xs text-blue-600 inline-flex items-center gap-0.5"
              >
                <ExternalLink className="w-3 h-3" /> Vendor
              </a>
            )}
            {(s.productUrl || s.specSheetUrl) && canEdit && (
              <button
                onClick={() =>
                  verifySelectionLink(projectId, s.id, !s.linkVerified)
                }
                className={`text-xs inline-flex items-center gap-0.5 ${s.linkVerified ? 'text-emerald-600' : 'text-gray-400'}`}
              >
                <ShieldCheck className="w-3 h-3" />{' '}
                {s.linkVerified ? 'Link verified' : 'Mark verified'}
              </button>
            )}
          </div>
        </div>

        {/* Actions */}
        <div className="flex flex-wrap items-center gap-2 sm:flex-col sm:items-end">
          {canEdit && (
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="ghost"
                className="h-8 px-2 text-gray-400"
                onClick={onEdit}
              >
                <Pencil className="w-4 h-4" />
              </Button>
              <Select
                value={status}
                onValueChange={(v) => advance(v as SelectionPipelineStatus)}
              >
                <SelectTrigger className="h-8 w-36 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SELECTION_PIPELINE.map((st, i) => (
                    <SelectItem
                      key={st}
                      value={st}
                      disabled={
                        // One step forward, or reopen to Proposed.
                        !(i === statusIdx + 1 || (st === 'proposed' && statusIdx > 0)) ||
                        (st === 'approved' && !hasLink) ||
                        (st === 'ordered' && !purchaseAuthorized) ||
                        // Rules: designers stop at Approved and cannot
                        // reopen an ordered/delivered/installed selection.
                        (isDesigner && i > SELECTION_PIPELINE.indexOf('approved')) ||
                        (isDesigner &&
                          st === 'proposed' &&
                          statusIdx > SELECTION_PIPELINE.indexOf('approved'))
                      }
                    >
                      {PIPELINE_LABELS[st]}
                      {st === 'ordered' && !purchaseAuthorized
                        ? ' (needs purchase authorization)'
                        : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          {onSendSingle && readiness.eligible && (
            <Button size="sm" variant="outline" className="h-8 gap-1 border-[#C9A96E] text-[#8a6a3a]"
              onClick={onSendSingle}
              title="Send just this selection to the client as a signable approval packet">
              <Send className="h-3.5 w-3.5" /> Send for approval
            </Button>
          )}
          {canAuthorizePurchase && status === 'approved' && !purchaseAuthorized && (
            <span className="flex flex-col items-end gap-1">
              <Button
                size="sm"
                variant="outline"
                className="h-8 gap-1 border-[#C9A96E] text-[#8a6a3a]"
                disabled={poBlockers.length > 0}
                title={poBlockers.join('; ')}
                onClick={authorize}
              >
                <ShoppingCart className="w-3.5 h-3.5" /> Authorize purchase
              </Button>
              {poBlockers.length > 0 && (
                <span className="max-w-[220px] text-right text-[11px] text-amber-700">
                  Blocked: {poBlockers.join('; ')}
                </span>
              )}
            </span>
          )}
          {canReview && status === 'proposed' && (
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                className="h-8 gap-1 bg-emerald-600 hover:bg-emerald-700"
                disabled={!hasLink}
                onClick={() => advance('approved')}
              >
                <Check className="w-3.5 h-3.5" /> Approve
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-8 gap-1 text-red-600 border-red-200"
                onClick={() =>
                  toast({
                    title: 'Tell your builder what to change',
                    description:
                      'Use the Discussion tab for this room — rejection does not delete the selection.',
                  })
                }
              >
                <X className="w-3.5 h-3.5" /> Request change
              </Button>
            </div>
          )}
        </div>
      </div>
      <Dialog open={!!lightbox} onOpenChange={() => setLightbox(null)}>
        <DialogContent className="max-w-3xl p-2">
          {lightbox && <img src={lightbox} alt={s.itemName || 'Selection'} className="w-full rounded-lg" />}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function fmtDate(v: any): string {
  try {
    const d = v?.toDate ? v.toDate() : new Date(v);
    return d.toLocaleDateString();
  } catch {
    return '';
  }
}

function SelectionDialog({
  projectId,
  roomId,
  roomName,
  existing,
  onClose,
}: {
  projectId: string;
  roomId: string;
  roomName: string;
  existing: DesignSelection | null;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const [form, setForm] = useState({
    itemName: existing?.itemName || '',
    category: existing?.category || 'Custom',
    vendor: existing?.vendor || '',
    sku: existing?.sku || '',
    manufacturer: existing?.manufacturer || '',
    unitPrice: existing?.unitPrice != null ? String(existing.unitPrice) : '',
    quantity: existing?.quantity != null ? String(existing.quantity) : '',
    leadTimeDays:
      existing?.leadTimeDays != null ? String(existing.leadTimeDays) : '',
    productUrl: existing?.productUrl || '',
    specSheetUrl: existing?.specSheetUrl || '',
    vendorUrl: existing?.vendorUrl || '',
    allowanceAmount:
      existing?.allowanceAmount != null ? String(existing.allowanceAmount) : '',
    selectedAmount:
      existing?.selectedAmount != null ? String(existing.selectedAmount) : '',
    requiredBeforeTrade: existing?.requiredBeforeTrade || '',
    linkedScheduleMilestone: existing?.linkedScheduleMilestone || '',
    linkedScheduleTaskId: existing?.linkedScheduleTaskId || '',
    linkedEstimateId: existing?.linkedEstimateId || '',
    linkedEstimateLineId: existing?.linkedEstimateLineId || '',
    timelineImpact: existing?.timelineImpact || '',
    notes: existing?.notes || '',
    isCustom: existing?.isCustom || false,
    isTBD: existing?.isTBD || false,
    isNotApplicable: existing?.isNotApplicable || false,
  });
  const [saving, setSaving] = useState(false);
  const set = (k: keyof typeof form, v: any) =>
    setForm((f) => ({ ...f, [k]: v }));

  // Budget + schedule link sources (best-effort; empty when none/unauthorized).
  const [allowances, setAllowances] = useState<AllowanceLine[]>([]);
  const [tasks, setTasks] = useState<ScheduleTaskRef[]>([]);
  useEffect(() => {
    let active = true;
    fetchProjectAllowances(projectId).then((a) => {
      if (active) setAllowances(a);
    });
    fetchProjectTasks(projectId).then((t) => {
      if (active) setTasks(t);
    });
    return () => {
      active = false;
    };
  }, [projectId]);

  function linkAllowance(lineId: string) {
    if (lineId === 'none') {
      setForm((f) => ({
        ...f,
        linkedEstimateId: '',
        linkedEstimateLineId: '',
      }));
      return;
    }
    const a = allowances.find((x) => x.lineId === lineId);
    if (!a) return;
    setForm((f) => ({
      ...f,
      linkedEstimateId: a.estimateId,
      linkedEstimateLineId: a.lineId,
      allowanceAmount: String(a.amount),
    }));
  }

  // Schedule link: real tasks use the value `task:<id>`; the canonical
  // SELECTION_MILESTONES use their own name. Reference-only (no automation).
  function onMilestoneChange(v: string) {
    if (v === 'none') {
      setForm((f) => ({
        ...f,
        linkedScheduleMilestone: '',
        linkedScheduleTaskId: '',
      }));
    } else if (v.startsWith('task:')) {
      const id = v.slice(5);
      const t = tasks.find((x) => x.id === id);
      setForm((f) => ({
        ...f,
        linkedScheduleTaskId: id,
        linkedScheduleMilestone: t?.name || '',
      }));
    } else {
      setForm((f) => ({
        ...f,
        linkedScheduleMilestone: v,
        linkedScheduleTaskId: '',
      }));
    }
  }
  const milestoneValue = form.linkedScheduleTaskId
    ? `task:${form.linkedScheduleTaskId}`
    : form.linkedScheduleMilestone || 'none';

  const draft: Partial<DesignSelection> = {
    ...form,
    allowanceAmount: parseFloat(form.allowanceAmount) || 0,
    selectedAmount: parseFloat(form.selectedAmount) || 0,
    unitPrice: form.unitPrice ? parseFloat(form.unitPrice) : undefined,
    quantity: form.quantity ? parseFloat(form.quantity) : undefined,
    leadTimeDays: form.leadTimeDays
      ? parseInt(form.leadTimeDays, 10)
      : undefined,
  };
  const variance = computeVariance(draft);
  const hasLink = selectionHasRequiredLink(draft);

  async function save() {
    if (!form.itemName.trim()) {
      toast({ title: 'Name the selection', variant: 'destructive' });
      return;
    }
    setSaving(true);
    try {
      const payload: Partial<DesignSelection> = {
        roomId,
        room: roomName,
        itemName: form.itemName.trim(),
        category: form.category,
        vendor: form.vendor || undefined,
        sku: form.sku || undefined,
        manufacturer: form.manufacturer || undefined,
        unitPrice: form.unitPrice ? parseFloat(form.unitPrice) : undefined,
        quantity: form.quantity ? parseFloat(form.quantity) : undefined,
        leadTimeDays: form.leadTimeDays
          ? parseInt(form.leadTimeDays, 10)
          : undefined,
        productUrl: form.productUrl || undefined,
        specSheetUrl: form.specSheetUrl || undefined,
        vendorUrl: form.vendorUrl || undefined,
        allowanceAmount: parseFloat(form.allowanceAmount) || 0,
        selectedAmount: parseFloat(form.selectedAmount) || 0,
        requiredBeforeTrade: form.requiredBeforeTrade || undefined,
        linkedScheduleMilestone: form.linkedScheduleMilestone || undefined,
        linkedScheduleTaskId: form.linkedScheduleTaskId || undefined,
        linkedEstimateId: form.linkedEstimateId || undefined,
        linkedEstimateLineId: form.linkedEstimateLineId || undefined,
        timelineImpact: form.timelineImpact || undefined,
        notes: form.notes || undefined,
        isCustom: form.isCustom,
        isTBD: form.isTBD,
        isNotApplicable: form.isNotApplicable,
      };
      if (existing) await updateSelection(projectId, existing.id, payload);
      else await createSelection(projectId, payload);
      toast({ title: existing ? 'Selection updated' : 'Selection added' });
      onClose();
    } catch (e: any) {
      toast({
        title: 'Save failed',
        description: e?.message,
        variant: 'destructive',
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <DialogContent className="max-w-lg max-h-[90vh] overflow-auto">
        <DialogHeader>
          <DialogTitle>
            {existing ? 'Edit selection' : 'Add selection'} — {roomName}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          {allowances.length > 0 && (
            <div>
              <span className="mb-1 block text-xs font-medium text-gray-500">
                Link to estimate allowance
              </span>
              <Select
                value={form.linkedEstimateLineId || 'none'}
                onValueChange={linkAllowance}
              >
                <SelectTrigger>
                  <SelectValue placeholder="Not linked (manual)" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Not linked (manual)</SelectItem>
                  {allowances.map((a) => (
                    <SelectItem key={a.lineId} value={a.lineId}>
                      {a.description || a.trade || 'Allowance'} —{' '}
                      {formatCurrency(a.amount)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {form.linkedEstimateLineId && (
                <p className="mt-1 text-xs text-emerald-600">
                  Allowance sourced from the estimate.
                </p>
              )}
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <span className="mb-1 block text-xs font-medium text-gray-500">
                Item name *
              </span>
              <Input
                value={form.itemName}
                onChange={(e) => set('itemName', e.target.value)}
                placeholder="e.g. Kitchen faucet"
              />
            </div>
            <div>
              <span className="mb-1 block text-xs font-medium text-gray-500">
                Category
              </span>
              <Select
                value={form.category}
                onValueChange={(v) => set('category', v)}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MOODBOARD_CATEGORIES.map((c) => (
                    <SelectItem key={c} value={c}>
                      {c}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <span className="mb-1 block text-xs font-medium text-gray-500">
                Vendor
              </span>
              <Input
                value={form.vendor}
                onChange={(e) => set('vendor', e.target.value)}
              />
            </div>
            <div>
              <span className="mb-1 block text-xs font-medium text-gray-500">
                SKU / model
              </span>
              <Input
                value={form.sku}
                onChange={(e) => set('sku', e.target.value)}
              />
            </div>
            <div>
              <span className="mb-1 block text-xs font-medium text-gray-500">
                Manufacturer
              </span>
              <Input
                value={form.manufacturer}
                onChange={(e) => set('manufacturer', e.target.value)}
              />
            </div>
            <div>
              <span className="mb-1 block text-xs font-medium text-gray-500">
                Unit price ($)
              </span>
              <Input
                value={form.unitPrice}
                onChange={(e) => set('unitPrice', e.target.value)}
                inputMode="decimal"
              />
            </div>
            <div>
              <span className="mb-1 block text-xs font-medium text-gray-500">
                Quantity
              </span>
              <Input
                value={form.quantity}
                onChange={(e) => set('quantity', e.target.value)}
                inputMode="decimal"
              />
            </div>
            <div>
              <span className="mb-1 block text-xs font-medium text-gray-500">
                Lead time (days)
              </span>
              <Input
                value={form.leadTimeDays}
                onChange={(e) => set('leadTimeDays', e.target.value)}
                inputMode="numeric"
              />
            </div>
            <div>
              <span className="mb-1 block text-xs font-medium text-gray-500">
                Allowance ($)
              </span>
              <Input
                value={form.allowanceAmount}
                onChange={(e) => set('allowanceAmount', e.target.value)}
                inputMode="decimal"
              />
            </div>
            <div>
              <span className="mb-1 block text-xs font-medium text-gray-500">
                Selected ($)
              </span>
              <Input
                value={form.selectedAmount}
                onChange={(e) => set('selectedAmount', e.target.value)}
                inputMode="decimal"
              />
            </div>
          </div>

          {existing && derivePipelineStatus(existing) !== 'proposed' && (
            <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
              This selection is already {PIPELINE_LABELS[derivePipelineStatus(existing)].toLowerCase()}.
              Editing its spec does not change what the client approved — the approved
              snapshot stays on record, the row will flag “changed since approval,” and
              it must be re-approved (new version) before purchase can be authorized.
            </p>
          )}
          {(parseFloat(form.selectedAmount) > 0 && parseFloat(form.allowanceAmount) > 0) ? (
            <div className={`text-sm rounded-lg px-3 py-2 ${variance > 0 ? 'bg-red-50 text-red-600' : 'bg-emerald-50 text-emerald-700'}`}>
              Variance:{' '}
              <span className="font-semibold tabular-nums">
                {variance > 0 ? '+' : ''}{formatCurrency(variance)}
              </span>
              {variance > 0 && ' — over allowance'}
            </div>
          ) : (
            <div className="rounded-lg bg-gray-50 px-3 py-2 text-sm text-gray-500">
              Variance unknown — enter both an allowance and a selected price.
              Blank means unknown, not $0.
            </div>
          )}

          <Input
            value={form.productUrl}
            onChange={(e) => set('productUrl', e.target.value)}
            placeholder="Product URL"
          />
          <Input
            value={form.specSheetUrl}
            onChange={(e) => set('specSheetUrl', e.target.value)}
            placeholder="Spec sheet URL"
          />
          <Input
            value={form.vendorUrl}
            onChange={(e) => set('vendorUrl', e.target.value)}
            placeholder="Vendor URL"
          />

          {!hasLink && (
            <p className="text-xs text-amber-600 flex items-center gap-1">
              <AlertTriangle className="w-3 h-3" /> Needs a product/spec link
              (or a Custom/TBD/N/A flag) before it can move to In Review or
              Approved.
            </p>
          )}

          <div className="flex flex-wrap gap-4">
            <span className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={form.isCustom}
                onCheckedChange={(v) => set('isCustom', !!v)}
              />{' '}
              Custom
            </span>
            <span className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={form.isTBD}
                onCheckedChange={(v) => set('isTBD', !!v)}
              />{' '}
              TBD
            </span>
            <span className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={form.isNotApplicable}
                onCheckedChange={(v) => set('isNotApplicable', !!v)}
              />{' '}
              N/A
            </span>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <span className="mb-1 block text-xs font-medium text-gray-500">
                Required before trade
              </span>
              <Input
                value={form.requiredBeforeTrade}
                onChange={(e) => set('requiredBeforeTrade', e.target.value)}
                placeholder="e.g. Cabinets"
              />
            </div>
            <div>
              <span className="mb-1 block text-xs font-medium text-gray-500">
                Schedule milestone
              </span>
              <Select value={milestoneValue} onValueChange={onMilestoneChange}>
                <SelectTrigger>
                  <SelectValue placeholder="None" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">None</SelectItem>
                  {tasks.map((t) => (
                    <SelectItem key={t.id} value={`task:${t.id}`}>
                      {t.isMilestone ? '◆ ' : ''}
                      {t.name}
                    </SelectItem>
                  ))}
                  {SELECTION_MILESTONES.map((m) => (
                    <SelectItem key={m} value={m}>
                      {m}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <Textarea
            value={form.notes}
            onChange={(e) => set('notes', e.target.value)}
            placeholder="Notes"
            rows={2}
          />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={saving}>
            {saving ? 'Saving…' : existing ? 'Save changes' : 'Add selection'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
