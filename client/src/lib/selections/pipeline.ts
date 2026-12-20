// Selections pipeline — pure logic (no Firestore, no React).
//
// Canonical flow: proposed -> approved -> ordered -> delivered -> installed.
// The legacy `designStatus` taxonomy (notStarted/inReview/approved/ordered/
// installed) is kept as a mirror for older surfaces; `pipelineStatus` is
// authoritative when present.
//
// Approval != purchase authorization. Approving a selection records a
// versioned approval snapshot and explicitly leaves purchaseAuthorization
// 'not_authorized'. A separate staff action authorizes purchase, and only
// then may the selection move to 'ordered'.

export const SELECTION_PIPELINE = [
  'proposed',
  'approved',
  'ordered',
  'delivered',
  'installed',
] as const;
export type SelectionPipelineStatus = (typeof SELECTION_PIPELINE)[number];

export const PIPELINE_LABELS: Record<SelectionPipelineStatus, string> = {
  proposed: 'Proposed',
  approved: 'Approved',
  ordered: 'Ordered',
  delivered: 'Delivered',
  installed: 'Installed',
};

export type PurchaseAuthorization = 'not_authorized' | 'authorized';

export interface ApprovalSnapshot {
  itemName: string | null;
  room: string | null;
  category: string | null;
  vendor: string | null;
  sku: string | null;
  manufacturer: string | null;
  unitPrice: number | null;
  quantity: number | null;
  selectedAmount: number | null;
  leadTimeDays: number | null;
}

export interface ApprovalRecord {
  version: number;
  approvedBy: string;
  approvedByName: string;
  /** ISO timestamp (client clock at approval time; array entries cannot
   *  carry serverTimestamp sentinels). */
  approvedAt: string;
  snapshot: ApprovalSnapshot;
  note?: string;
}

/** Structural shape the pipeline logic needs; DesignSelection satisfies it. */
export interface PipelineSelection {
  id?: string;
  roomId?: string | null;
  room?: string | null;
  category?: string | null;
  itemName?: string | null;
  vendor?: string | null;
  sku?: string | null;
  manufacturer?: string | null;
  unitPrice?: number | null;
  quantity?: number | null;
  selectedAmount?: number | null;
  leadTimeDays?: number | null;
  pipelineStatus?: string | null;
  designStatus?: string | null;
  clientApprovalStatus?: string | null;
  approvalVersion?: number | null;
  approvalHistory?: ApprovalRecord[] | null;
  purchaseAuthorization?: PurchaseAuthorization | string | null;
  isNotApplicable?: boolean | null;
}

const LEGACY_TO_PIPELINE: Record<string, SelectionPipelineStatus> = {
  notstarted: 'proposed',
  inreview: 'proposed',
  proposed: 'proposed',
  approved: 'approved',
  ordered: 'ordered',
  delivered: 'delivered',
  installed: 'installed',
};

/** Authoritative pipeline status, deriving from legacy fields when unset. */
export function derivePipelineStatus(
  s: PipelineSelection
): SelectionPipelineStatus {
  const explicit = String(s.pipelineStatus || '').toLowerCase().trim();
  if ((SELECTION_PIPELINE as readonly string[]).includes(explicit)) {
    return explicit as SelectionPipelineStatus;
  }
  const legacy = String(s.designStatus || '')
    .toLowerCase()
    .replace(/[\s_-]/g, '');
  if (LEGACY_TO_PIPELINE[legacy]) return LEGACY_TO_PIPELINE[legacy];
  const client = String(s.clientApprovalStatus || '').toLowerCase();
  if (client === 'approved' || client === 'client approved') return 'approved';
  return 'proposed';
}

/** Legacy designStatus mirror for a pipeline status (delivered has no legacy
 *  equivalent, so it mirrors as 'ordered' — pipelineStatus stays truth). */
export function legacyDesignStatusFor(
  status: SelectionPipelineStatus
): 'inReview' | 'approved' | 'ordered' | 'installed' {
  switch (status) {
    case 'proposed':
      return 'inReview';
    case 'approved':
      return 'approved';
    case 'ordered':
    case 'delivered':
      return 'ordered';
    case 'installed':
      return 'installed';
  }
}

export interface TransitionActor {
  uid: string;
  name: string;
  /** ISO timestamp; injectable for tests. */
  nowIso?: string;
  note?: string;
}

export interface SelectionTransitionPatch {
  pipelineStatus: SelectionPipelineStatus;
  designStatus: ReturnType<typeof legacyDesignStatusFor>;
  clientApprovalStatus?: string;
  approvalVersion?: number;
  approvalHistory?: ApprovalRecord[];
  purchaseAuthorization?: PurchaseAuthorization;
  purchaseAuthorizedBy?: string | null;
  purchaseAuthorizedByName?: string | null;
  purchaseAuthorizedAt?: string | null;
  approvedBy?: string;
  approvedByName?: string;
  approvedAtIso?: string;
  orderedAtIso?: string;
  deliveredAtIso?: string;
  installedAtIso?: string;
}

function snapshotOf(s: PipelineSelection): ApprovalSnapshot {
  const num = (v: unknown) =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;
  const str = (v: unknown) => (v ? String(v) : null);
  return {
    itemName: str(s.itemName),
    room: str(s.room),
    category: str(s.category),
    vendor: str(s.vendor),
    sku: str(s.sku),
    manufacturer: str(s.manufacturer),
    unitPrice: num(s.unitPrice),
    quantity: num(s.quantity),
    selectedAmount: num(s.selectedAmount),
    leadTimeDays: num(s.leadTimeDays),
  };
}

/**
 * Validate + build the patch for a pipeline move. Throws with a plain
 * message on an illegal move; callers surface it, nothing is written.
 * Forward moves are one step at a time; the only backward move is reopening
 * to 'proposed' (which clears purchase authorization and keeps history).
 */
export function transitionSelection(
  sel: PipelineSelection,
  next: SelectionPipelineStatus,
  actor: TransitionActor
): SelectionTransitionPatch {
  const current = derivePipelineStatus(sel);
  const nowIso = actor.nowIso || new Date().toISOString();
  if (next === current) {
    throw new Error(`Selection is already ${PIPELINE_LABELS[next]}.`);
  }
  const curIdx = SELECTION_PIPELINE.indexOf(current);
  const nextIdx = SELECTION_PIPELINE.indexOf(next);
  const reopening = next === 'proposed';
  if (!reopening && nextIdx !== curIdx + 1) {
    throw new Error(
      `Selections move one step at a time (${PIPELINE_LABELS[current]} → ` +
        `${PIPELINE_LABELS[SELECTION_PIPELINE[curIdx + 1]] || '—'}), ` +
        `not straight to ${PIPELINE_LABELS[next]}.`
    );
  }

  const patch: SelectionTransitionPatch = {
    pipelineStatus: next,
    designStatus: legacyDesignStatusFor(next),
  };

  if (reopening) {
    patch.clientApprovalStatus = 'Checking w/ Client';
    patch.purchaseAuthorization = 'not_authorized';
    patch.purchaseAuthorizedBy = null;
    patch.purchaseAuthorizedByName = null;
    patch.purchaseAuthorizedAt = null;
    return patch;
  }

  if (next === 'approved') {
    const history = Array.isArray(sel.approvalHistory)
      ? [...sel.approvalHistory]
      : [];
    const version =
      Math.max(
        Number(sel.approvalVersion) || 0,
        ...history.map((h) => Number(h.version) || 0)
      ) + 1;
    history.push({
      version,
      approvedBy: actor.uid,
      approvedByName: actor.name,
      approvedAt: nowIso,
      snapshot: snapshotOf(sel),
      ...(actor.note ? { note: actor.note } : {}),
    });
    patch.approvalVersion = version;
    patch.approvalHistory = history;
    patch.clientApprovalStatus = 'Approved';
    patch.approvedBy = actor.uid;
    patch.approvedByName = actor.name;
    patch.approvedAtIso = nowIso;
    // Approval is NOT purchase authorization — say so in the data.
    patch.purchaseAuthorization = 'not_authorized';
    patch.purchaseAuthorizedBy = null;
    patch.purchaseAuthorizedByName = null;
    patch.purchaseAuthorizedAt = null;
  }

  if (next === 'ordered') {
    if (sel.purchaseAuthorization !== 'authorized') {
      throw new Error(
        'Purchase is not authorized yet. Approval alone does not authorize ' +
          'ordering — a staff member must authorize the purchase first.'
      );
    }
    patch.orderedAtIso = nowIso;
  }
  if (next === 'delivered') patch.deliveredAtIso = nowIso;
  if (next === 'installed') patch.installedAtIso = nowIso;
  return patch;
}

/**
 * The separate staff action that turns an approved selection into one that
 * may be ordered. Throws unless the selection is exactly 'approved'.
 */
export function authorizePurchasePatch(
  sel: PipelineSelection,
  actor: TransitionActor
): {
  purchaseAuthorization: 'authorized';
  purchaseAuthorizedBy: string;
  purchaseAuthorizedByName: string;
  purchaseAuthorizedAt: string;
} {
  const current = derivePipelineStatus(sel);
  if (current !== 'approved') {
    throw new Error(
      `Only an approved selection can be authorized for purchase ` +
        `(this one is ${PIPELINE_LABELS[current]}).`
    );
  }
  if (sel.purchaseAuthorization === 'authorized') {
    throw new Error('Purchase is already authorized for this selection.');
  }
  return {
    purchaseAuthorization: 'authorized',
    purchaseAuthorizedBy: actor.uid,
    purchaseAuthorizedByName: actor.name,
    purchaseAuthorizedAt: actor.nowIso || new Date().toISOString(),
  };
}

export function isPurchaseAuthorized(sel: PipelineSelection): boolean {
  return sel.purchaseAuthorization === 'authorized';
}

// ── Room boards ──────────────────────────────────────────────────────────────

export interface RoomBoard<T extends PipelineSelection> {
  roomId: string;
  roomName: string;
  selections: T[];
  counts: Record<SelectionPipelineStatus, number>;
  /** Sum of selectedAmount where known; null-amount rows counted separately
   *  so an unknown price never silently reads as $0. */
  knownTotal: number;
  unknownPriceCount: number;
}

function emptyCounts(): Record<SelectionPipelineStatus, number> {
  return { proposed: 0, approved: 0, ordered: 0, delivered: 0, installed: 0 };
}

/**
 * Group selections into room boards. Matches by roomId first, then by room
 * name (legacy rows carry only `room`). Anything unmatched lands on the
 * 'General / Unassigned' board instead of disappearing. Rooms with no
 * selections still get an (empty) board so the designer sees the full plan.
 */
export function groupSelectionsByRoom<T extends PipelineSelection>(
  selections: T[],
  rooms: { id: string; name: string }[]
): RoomBoard<T>[] {
  const boards = new Map<string, RoomBoard<T>>();
  const byName = new Map<string, string>();
  for (const r of rooms) {
    boards.set(r.id, {
      roomId: r.id,
      roomName: r.name,
      selections: [],
      counts: emptyCounts(),
      knownTotal: 0,
      unknownPriceCount: 0,
    });
    byName.set(r.name.trim().toLowerCase(), r.id);
  }
  const general: RoomBoard<T> = {
    roomId: 'general',
    roomName: 'General / Unassigned',
    selections: [],
    counts: emptyCounts(),
    knownTotal: 0,
    unknownPriceCount: 0,
  };

  for (const s of selections) {
    let board: RoomBoard<T> | undefined;
    if (s.roomId && boards.has(s.roomId)) board = boards.get(s.roomId);
    else if (s.room && byName.has(s.room.trim().toLowerCase())) {
      board = boards.get(byName.get(s.room.trim().toLowerCase())!);
    }
    if (!board) board = general;
    board.selections.push(s);
    board.counts[derivePipelineStatus(s)] += 1;
    const amt =
      typeof s.selectedAmount === 'number' && Number.isFinite(s.selectedAmount)
        ? s.selectedAmount
        : typeof s.unitPrice === 'number' && Number.isFinite(s.unitPrice)
          ? s.unitPrice * (Number(s.quantity) || 1)
          : null;
    if (amt === null || amt === 0) board.unknownPriceCount += 1;
    else board.knownTotal += amt;
  }

  const out = [...boards.values()];
  if (general.selections.length) out.push(general);
  return out;
}

/** Selections in one room board (same matching rules as grouping). */
export function selectionsForRoom<T extends PipelineSelection>(
  selections: T[],
  roomId: string,
  roomName: string,
  rooms: { id: string; name: string }[]
): T[] {
  const boards = groupSelectionsByRoom(selections, rooms);
  const board =
    boards.find((b) => b.roomId === roomId) ||
    boards.find(
      (b) => b.roomName.trim().toLowerCase() === roomName.trim().toLowerCase()
    );
  return board ? board.selections : [];
}
