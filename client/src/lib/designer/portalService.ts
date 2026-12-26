// Designer Portal — Firestore service layer.
//
// Reuses existing conventions/infrastructure:
//   - rooms:       projects/{id}/rooms          (shared with RoomManager)
//   - selections:  projects/{id}/selections     (shared with the client portal)
//   - discussion:  projects/{id}/channels/*      (the messaging module)
//   - uploads:     uploadRFIAttachment()         (Firebase Storage helper)
// New collaboration collections:
//   - moodBoards:      projects/{id}/moodBoards
//   - designDecisions: projects/{id}/designDecisions
//   - designFiles:     projects/{id}/designFiles

import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  increment,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { auth, db } from '@/lib/firebase';
import { authFetch } from '@/lib/authFetch';
import {
  createChannel,
  listenMessages,
  sendMessage,
  type Channel,
  type ChatMessage,
} from '@/lib/messaging/firestore';
import { uploadRFIAttachment } from '@/lib/rfi/upload';
import { fireTrigger } from '@/lib/notifications';
import {
  DEFAULT_ROOMS,
  GENERAL_ROOM_ID,
  GENERAL_ROOM_NAME,
  computeVariance,
  type DesignDecision,
  type DesignFile,
  type DesignSelection,
  type DesignerRoom,
  type DecisionStatus,
  type MoodBoard,
  type MoodBoardItem,
  type MoodBoardStatus,
  type SelectionDesignStatus,
} from './portalTypes';
import {
  authorizePurchasePatch,
  derivePipelineStatus,
  legacyDesignStatusFor,
  transitionSelection,
  type SelectionPipelineStatus,
} from '@/lib/selections/pipeline';

function uid(): string {
  return auth.currentUser?.uid || '';
}
function actorName(): string {
  return (
    auth.currentUser?.displayName || auth.currentUser?.email || 'Team member'
  );
}
function rid(): string {
  return Math.random().toString(36).slice(2, 10);
}

// ── Rooms ────────────────────────────────────────────────────────────────────
const roomsCol = (pid: string) => collection(db, 'projects', pid, 'rooms');

export function listenRooms(
  pid: string,
  cb: (rows: DesignerRoom[]) => void,
  onErr?: (e: any) => void
) {
  return onSnapshot(
    query(roomsCol(pid), orderBy('order', 'asc')),
    (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }))),
    onErr
  );
}

/** Seed any of the spec's standard design rooms that don't already exist. */
export async function seedStandardRooms(
  pid: string,
  existing: DesignerRoom[]
): Promise<number> {
  const have = new Set(existing.map((r) => r.name.trim().toLowerCase()));
  const missing = DEFAULT_ROOMS.filter((n) => !have.has(n.toLowerCase()));
  if (!missing.length) return 0;
  const batch = writeBatch(db);
  let order = existing.length;
  for (const name of missing) {
    const ref = doc(roomsCol(pid));
    batch.set(ref, {
      projectId: pid,
      name,
      floor: 'Main Floor',
      roomType: 'general',
      order: order++,
      designerSeeded: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  }
  await batch.commit();
  return missing.length;
}

export async function createCustomRoom(
  pid: string,
  name: string,
  order: number
): Promise<string> {
  const ref = await addDoc(roomsCol(pid), {
    projectId: pid,
    name: name.trim(),
    floor: 'Main Floor',
    roomType: 'custom',
    order,
    designerSeeded: true,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return ref.id;
}

// ── Mood boards ──────────────────────────────────────────────────────────────
const moodBoardsCol = (pid: string) =>
  collection(db, 'projects', pid, 'moodBoards');

export function listenMoodBoards(
  pid: string,
  cb: (rows: MoodBoard[]) => void,
  onErr?: (e: any) => void
) {
  return onSnapshot(
    moodBoardsCol(pid),
    (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }))),
    onErr
  );
}

export async function createMoodBoard(
  pid: string,
  input: {
    roomId: string;
    roomName?: string;
    title: string;
    designDirection?: string;
  }
): Promise<string> {
  const ref = await addDoc(moodBoardsCol(pid), {
    projectId: pid,
    roomId: input.roomId,
    roomName: input.roomName ?? null,
    title: input.title.trim(),
    designDirection: input.designDirection?.trim() ?? null,
    status: 'Draft' as MoodBoardStatus,
    items: [],
    createdBy: uid(),
    createdByName: actorName(),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return ref.id;
}

export async function updateMoodBoard(
  pid: string,
  boardId: string,
  patch: Partial<MoodBoard>
): Promise<void> {
  await updateDoc(doc(db, 'projects', pid, 'moodBoards', boardId), {
    ...patch,
    updatedBy: uid(),
    updatedAt: serverTimestamp(),
  } as any);
}

export async function setMoodBoardStatus(
  pid: string,
  boardId: string,
  status: MoodBoardStatus,
  revisionNotes?: string
): Promise<void> {
  const patch: any = { status };
  if (status === 'Approved') {
    patch.approvedBy = uid();
    patch.approvedByName = actorName();
    patch.approvedAt = serverTimestamp();
  }
  if (status === 'Revision Requested' && revisionNotes)
    patch.revisionNotes = revisionNotes;
  await updateMoodBoard(pid, boardId, patch);
}

export async function addMoodBoardItem(
  pid: string,
  board: MoodBoard,
  item: Omit<MoodBoardItem, 'id' | 'approvalStatus'>
): Promise<void> {
  const clean: MoodBoardItem = {
    id: rid(),
    approvalStatus: 'pending',
    category: item.category,
    title: item.title.trim(),
    ...(item.imageUrl ? { imageUrl: item.imageUrl } : {}),
    ...(item.productUrl ? { productUrl: item.productUrl } : {}),
    ...(item.vendorUrl ? { vendorUrl: item.vendorUrl } : {}),
    ...(item.specSheetUrl ? { specSheetUrl: item.specSheetUrl } : {}),
    ...(item.vendor ? { vendor: item.vendor } : {}),
    ...(item.manufacturer ? { manufacturer: item.manufacturer } : {}),
    ...(item.sku ? { sku: item.sku } : {}),
    ...(item.price != null ? { price: item.price } : {}),
    ...(item.notes ? { notes: item.notes } : {}),
    ...(item.linkedSelectionId
      ? { linkedSelectionId: item.linkedSelectionId }
      : {}),
  };
  await updateMoodBoard(pid, board.id, {
    items: [...(board.items || []), clean],
  });
}

/**
 * Per-item review (approvalStatus only) via the server endpoint.
 * Wave26: firestore.rules deny direct client items writes entirely
 * (rules cannot diff inside the items array, so a same-size direct
 * write could rewrite title/price/vendor while "reviewing"). The
 * server preserves the stored item content transactionally and stamps
 * reviewedBy/reviewedAt from auth. Staff/designer may also review
 * through here; their content curation stays on the direct path below.
 */
export async function reviewMoodBoardItem(
  pid: string,
  boardId: string,
  itemId: string,
  approvalStatus: MoodBoardItem['approvalStatus']
): Promise<void> {
  const res = await authFetch(
    `/api/projects/${encodeURIComponent(pid)}/mood-boards/${encodeURIComponent(boardId)}/items/${encodeURIComponent(itemId)}/review`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ approvalStatus }),
    }
  );
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Could not review item (${res.status})`);
  }
}

export async function updateMoodBoardItem(
  pid: string,
  board: MoodBoard,
  itemId: string,
  patch: Partial<MoodBoardItem>
): Promise<void> {
  // Approval-only patch = a review action (the MoodBoardPanel buttons,
  // for client and staff/designer alike) → server endpoint, never a
  // direct items-array rewrite from a possibly stale board copy.
  const keys = Object.keys(patch);
  if (keys.length === 1 && keys[0] === 'approvalStatus' && patch.approvalStatus) {
    await reviewMoodBoardItem(pid, board.id, itemId, patch.approvalStatus);
    return;
  }
  // Content edits are staff/designer curation; rules deny them for
  // clients (items is not in the client allowlist).
  const items = (board.items || []).map((it) =>
    it.id === itemId ? { ...it, ...patch } : it
  );
  await updateMoodBoard(pid, board.id, { items });
}

export async function removeMoodBoardItem(
  pid: string,
  board: MoodBoard,
  itemId: string
): Promise<void> {
  await updateMoodBoard(pid, board.id, {
    items: (board.items || []).filter((it) => it.id !== itemId),
  });
}

export async function deleteMoodBoard(
  pid: string,
  boardId: string
): Promise<void> {
  await deleteDoc(doc(db, 'projects', pid, 'moodBoards', boardId));
}

// ── Budget link: estimate allowance lines (server-stripped) ──────────────────
export interface AllowanceLine {
  estimateId: string;
  estimateTitle: string;
  lineId: string;
  trade: string;
  description: string;
  amount: number;
}

/**
 * The project's estimate "allowance" lines, via GET /api/projects/:id/allowances.
 * The server strips internal cost/margin data, so this is safe for designers
 * (who can't read `estimates` directly). Best-effort: returns [] on any failure.
 */
export async function fetchProjectAllowances(
  projectId: string
): Promise<AllowanceLine[]> {
  try {
    const token = await auth.currentUser?.getIdToken();
    if (!token) return [];
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/allowances`,
      {
        headers: { Authorization: `Bearer ${token}` },
      }
    );
    if (!res.ok) return [];
    const json = await res.json().catch(() => ({}));
    return Array.isArray(json?.allowances) ? json.allowances : [];
  } catch {
    return [];
  }
}

// ── Schedule link: project tasks (reference-only) ────────────────────────────
export interface ScheduleTaskRef {
  id: string;
  name: string;
  status?: string;
  isMilestone?: boolean;
}

/** The project's schedule tasks from the top-level `tasks` collection. */
export async function fetchProjectTasks(
  projectId: string
): Promise<ScheduleTaskRef[]> {
  try {
    const snap = await getDocs(
      query(collection(db, 'tasks'), where('projectId', '==', projectId))
    );
    return snap.docs
      .map((d) => {
        const t = d.data() as any;
        return {
          id: d.id,
          name: t.name || t.title || 'Task',
          status: t.status,
          isMilestone: !!t.isMilestone,
        } as ScheduleTaskRef;
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

// ── Selections (reuse existing collection, additive writes) ──────────────────
const selectionsCol = (pid: string) =>
  collection(db, 'projects', pid, 'selections');

export function listenSelections(
  pid: string,
  cb: (rows: DesignSelection[]) => void,
  onErr?: (e: any) => void
) {
  return onSnapshot(
    selectionsCol(pid),
    (snap) => {
      const rows = snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
      // Internal split: estimate links live in internal/data (designer-
      // readable) — merge so the tracker panel sees linkedEstimateId.
      Promise.all(rows.map(async (row) => {
        try {
          const internalSnap = await getDoc(
            doc(db, 'projects', pid, 'selections', row.id, 'internal', 'data'),
          );
          return internalSnap.exists()
            ? { ...row, ...(internalSnap.data() as any) }
            : row;
        } catch {
          return row;
        }
      })).then((merged) => cb(merged as DesignSelection[]));
    },
    onErr
  );
}

export async function createSelection(
  pid: string,
  input: Partial<DesignSelection>,
  deterministicId?: string
): Promise<string> {
  const variance = computeVariance(input);
  if (deterministicId) {
    const existing = await getDoc(doc(db, 'projects', pid, 'selections', deterministicId));
    if (existing.exists()) return deterministicId; // idempotent retry
  }
  const data = {
    projectId: pid,
    roomId: input.roomId ?? null,
    room: input.room ?? null,
    category: input.category ?? 'Other',
    itemName: input.itemName ?? '',
    vendor: input.vendor ?? null,
    sku: input.sku ?? null,
    manufacturer: input.manufacturer ?? null,
    unitPrice: input.unitPrice ?? null,
    quantity: input.quantity ?? null,
    leadTimeDays: input.leadTimeDays ?? null,
    source: input.source ?? null,
    productUrl: input.productUrl ?? null,
    vendorUrl: input.vendorUrl ?? null,
    specSheetUrl: input.specSheetUrl ?? null,
    imageUrl: input.imageUrl ?? null,
    allowanceAmount: Number(input.allowanceAmount) || 0,
    selectedAmount: Number(input.selectedAmount) || 0,
    varianceAmount: variance,
    // New selections enter the pipeline as Proposed; approval (and the
    // separate purchase authorization) happen later, never at create/import.
    pipelineStatus: 'proposed',
    purchaseAuthorization: 'not_authorized',
    approvalVersion: 0,
    // approvalHistory is internal-only (selections/{id}/internal/data,
    // server-stamped) — never written to the client-readable main doc.
    designStatus: 'inReview' as SelectionDesignStatus,
    clientApprovalStatus: input.clientApprovalStatus ?? 'Checking w/ Client',
    clientApprovalRequired: input.clientApprovalRequired ?? true,
    designerApprovalRequired: input.designerApprovalRequired ?? false,
    isCustom: input.isCustom ?? false,
    isTBD: input.isTBD ?? false,
    isNotApplicable: input.isNotApplicable ?? false,
    linkVerified: false,
    dueDate: input.dueDate ?? null,
    timelineImpact: input.timelineImpact ?? null,
    requiredBeforeTrade: input.requiredBeforeTrade ?? null,
    linkedScheduleMilestone: input.linkedScheduleMilestone ?? null,
    linkedScheduleTaskId: input.linkedScheduleTaskId ?? null,
    // linkedEstimateId/LineId are internal fields — written to
    // selections/{id}/internal/data below, never the main doc.
    notes: input.notes ?? null,
    // legacy fields the existing SelectionsManager expects
    items: [],
    designerFiles: [],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  const ref = deterministicId
    ? doc(db, 'projects', pid, 'selections', deterministicId)
    : doc(selectionsCol(pid));
  await setDoc(ref, data);
  if (input.linkedEstimateId || input.linkedEstimateLineId) {
    await setDoc(
      doc(db, 'projects', pid, 'selections', ref.id, 'internal', 'data'),
      {
        linkedEstimateId: input.linkedEstimateId ?? null,
        linkedEstimateLineId: input.linkedEstimateLineId ?? null,
      },
      { merge: true },
    );
  }
  return ref.id;
}

export async function updateSelection(
  pid: string,
  selId: string,
  patch: Partial<DesignSelection>
): Promise<void> {
  const next: any = { ...patch, updatedAt: serverTimestamp() };
  // Internal fields never land on the main doc.
  const internal: any = {};
  for (const f of ['linkedEstimateId', 'linkedEstimateLineId'] as const) {
    if (f in next) { internal[f] = next[f]; delete next[f]; }
  }
  // Material designer edit: bump selectionVersion (bound into e-sign
  // snapshots, so the outstanding packet goes stale instead of silently
  // signing changed content) and flag re-notify when the client is
  // currently being asked to approve it. Status flips alone don't bump.
  const MATERIAL_FIELDS = [
    'itemName', 'item', 'category', 'subcategory', 'room', 'area', 'vendor', 'manufacturer', 'sku',
    'unitPrice', 'quantity', 'allowanceAmount', 'selectedAmount', 'items',
    'options', 'selectedOptionId', 'imageUrl', 'productUrl', 'finish',
  ] as const;
  if (MATERIAL_FIELDS.some((f) => f in patch)) {
    next.selectionVersion = increment(1);
    const existingSnap = await getDoc(doc(db, 'projects', pid, 'selections', selId));
    const existing = existingSnap.exists() ? (existingSnap.data() as any) : {};
    if (existing.clientApprovalStatus === 'Checking w/ Client') {
      next.needsReNotify = true;
    }
  }
  if ('selectedAmount' in patch || 'allowanceAmount' in patch) {
    // Variance needs BOTH amounts; a patch carrying only one (e.g. a Materio
    // import update) must merge with the stored doc, not zero the other.
    const existingSnap = await getDoc(doc(db, 'projects', pid, 'selections', selId));
    const existing = existingSnap.exists() ? (existingSnap.data() as any) : {};
    next.varianceAmount = computeVariance({
      allowanceAmount: patch.allowanceAmount ?? existing.allowanceAmount,
      selectedAmount: patch.selectedAmount ?? existing.selectedAmount,
    });
  }
  if (Object.keys(internal).length > 0) {
    await setDoc(
      doc(db, 'projects', pid, 'selections', selId, 'internal', 'data'),
      internal,
      { merge: true },
    );
  }
  await updateDoc(doc(db, 'projects', pid, 'selections', selId), next);
}

/**
 * Move a selection through the pipeline (proposed→approved→ordered→
 * delivered→installed). Validation + approval versioning live in
 * lib/selections/pipeline; illegal moves throw before any write.
 * NOTE: client approval must go through POST /api/.../selections/:id/approve
 * (rules deny direct client approval writes) — this direct path is for
 * staff/designer curation.
 */
export async function setSelectionPipelineStatus(
  pid: string,
  sel: DesignSelection,
  next: SelectionPipelineStatus,
  opts?: { asDesigner?: boolean }
): Promise<void> {
  const patch: Record<string, unknown> = {
    ...transitionSelection(sel, next, {
      uid: uid(),
      name: actorName(),
    }),
  };
  if (opts?.asDesigner) {
    // firestore.rules deny designer writes to the approval audit +
    // purchase-authorization stamps (server/staff-stamped only) and to
    // pipeline states past 'approved'. Strip them so a designer
    // propose/approve/reopen write is not rejected wholesale; the
    // versioned history is stamped by the server approve route /
    // staff writes and lives in internal/data.
    delete patch.approvalHistory;
    delete patch.approvalVersion;
    delete patch.purchaseAuthorizedBy;
    delete patch.purchaseAuthorizedByName;
    delete patch.purchaseAuthorizedAt;
  }
  await updateDoc(doc(db, 'projects', pid, 'selections', sel.id), {
    ...patch,
    ...(next === 'approved' ? { approvedAt: serverTimestamp() } : {}),
    updatedAt: serverTimestamp(),
  } as any);
}

/** Separate staff action: authorize ordering an approved selection.
 *  Approval alone never authorizes purchase. */
export async function authorizeSelectionPurchase(
  pid: string,
  sel: DesignSelection
): Promise<void> {
  // Client-side pre-check for a plain message; the server route is the
  // authority (vendor / known price / changed-since-approval) and the
  // only writer allowed to stamp 'authorized' (rules deny direct writes).
  authorizePurchasePatch(sel, { uid: uid(), name: actorName() });
  const res = await authFetch(
    `/api/projects/${pid}/selections/${sel.id}/authorize-purchase`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
  );
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `Could not authorize purchase (${res.status})`);
  }
}

export { derivePipelineStatus, legacyDesignStatusFor };

export async function verifySelectionLink(
  pid: string,
  selId: string,
  verified: boolean
): Promise<void> {
  await updateDoc(doc(db, 'projects', pid, 'selections', selId), {
    linkVerified: verified,
    lastVerifiedAt: verified ? serverTimestamp() : null,
    updatedAt: serverTimestamp(),
  });
}

// ── Decisions ────────────────────────────────────────────────────────────────
const decisionsCol = (pid: string) =>
  collection(db, 'projects', pid, 'designDecisions');

export function listenDecisions(
  pid: string,
  cb: (rows: DesignDecision[]) => void,
  onErr?: (e: any) => void
) {
  return onSnapshot(
    decisionsCol(pid),
    (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }))),
    onErr
  );
}

export async function createDecision(
  pid: string,
  input: {
    roomId: string;
    roomName?: string;
    title: string;
    description?: string;
    assignedTo?: string;
    dueDate?: any;
    timelineImpact?: string;
    budgetImpact?: number;
  }
): Promise<string> {
  const ref = await addDoc(decisionsCol(pid), {
    projectId: pid,
    roomId: input.roomId,
    roomName: input.roomName ?? null,
    title: input.title.trim(),
    description: input.description?.trim() ?? null,
    status: 'pending' as DecisionStatus,
    requestedBy: uid(),
    requestedByName: actorName(),
    assignedTo: input.assignedTo ?? null,
    dueDate: input.dueDate ?? null,
    timelineImpact: input.timelineImpact ?? null,
    budgetImpact: input.budgetImpact ?? null,
    relatedFiles: [],
    relatedMessages: [],
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  return ref.id;
}

export async function setDecisionStatus(
  pid: string,
  decId: string,
  status: DecisionStatus,
  revisionNotes?: string
): Promise<void> {
  const patch: any = { status, updatedAt: serverTimestamp() };
  if (status === 'approved') {
    patch.approvedBy = uid();
    patch.approvedByName = actorName();
    patch.approvedAt = serverTimestamp();
  }
  if (status === 'needsRevision' && revisionNotes)
    patch.revisionNotes = revisionNotes;
  await updateDoc(doc(db, 'projects', pid, 'designDecisions', decId), patch);
}

export async function deleteDecision(
  pid: string,
  decId: string
): Promise<void> {
  await deleteDoc(doc(db, 'projects', pid, 'designDecisions', decId));
}

// ── File library ─────────────────────────────────────────────────────────────
const filesCol = (pid: string) =>
  collection(db, 'projects', pid, 'designFiles');

export function listenFiles(
  pid: string,
  cb: (rows: DesignFile[]) => void,
  onErr?: (e: any) => void
) {
  return onSnapshot(
    filesCol(pid),
    (snap) => cb(snap.docs.map((d) => ({ id: d.id, ...(d.data() as any) }))),
    onErr
  );
}

/** Upload a file to Storage (reuses uploadRFIAttachment) + record metadata. */
export async function uploadDesignFile(
  pid: string,
  roomId: string,
  file: File,
  meta?: {
    tags?: string[];
    linkedSelectionId?: string;
    linkedDecisionId?: string;
  },
  onProgress?: (pct: number) => void
): Promise<string> {
  const att = await uploadRFIAttachment(pid, file, onProgress);
  const ref = await addDoc(filesCol(pid), {
    projectId: pid,
    roomId,
    fileName: att.name,
    fileType: att.contentType || file.type || 'application/octet-stream',
    fileUrl: att.url,
    storagePath: att.storagePath,
    uploadedBy: uid(),
    uploadedByName: actorName(),
    uploadedAt: serverTimestamp(),
    tags: meta?.tags ?? [],
    linkedSelectionId: meta?.linkedSelectionId ?? null,
    linkedDecisionId: meta?.linkedDecisionId ?? null,
    isLink: false,
  });
  return ref.id;
}

/** Save an external product/vendor link as a "file" reference (no upload). */
export async function addDesignLink(
  pid: string,
  roomId: string,
  name: string,
  url: string,
  tags?: string[]
): Promise<string> {
  const ref = await addDoc(filesCol(pid), {
    projectId: pid,
    roomId,
    fileName: name.trim() || url,
    fileType: 'link',
    fileUrl: url.trim(),
    uploadedBy: uid(),
    uploadedByName: actorName(),
    uploadedAt: serverTimestamp(),
    tags: tags ?? [],
    isLink: true,
  });
  return ref.id;
}

export async function deleteDesignFile(
  pid: string,
  fileId: string
): Promise<void> {
  await deleteDoc(doc(db, 'projects', pid, 'designFiles', fileId));
}

// ── Discussion (reuse messaging channels) ────────────────────────────────────
// One channel per room (kind 'design'), named designdesign-<roomId>. The General
// Design thread uses the GENERAL_ROOM_ID channel. Members = current user + the
// project's assigned team + client, so designers/clients pass the membership rule.
const designChannelName = (roomId: string) => `design-${roomId}`.toLowerCase();

async function projectMemberUids(pid: string): Promise<string[]> {
  const snap = await getDoc(doc(db, 'projects', pid));
  const d = (snap.data() as any) || {};
  const ids = new Set<string>(
    [
      d.clientId,
      ...(Array.isArray(d.assignedUserIds) ? d.assignedUserIds : []),
    ].filter(Boolean)
  );
  if (uid()) ids.add(uid());
  return Array.from(ids);
}

/** Find-or-create the design channel for a room and return its id. */
export async function ensureRoomChannel(
  pid: string,
  roomId: string,
  _roomName: string
): Promise<string> {
  const wanted = designChannelName(roomId);
  const existing = await getDocs(
    query(
      collection(db, 'projects', pid, 'channels'),
      where('name', '==', wanted)
    )
  );
  if (!existing.empty) return existing.docs[0].id;
  const members = await projectMemberUids(pid);
  return createChannel(pid, wanted, members, {
    kind: 'design',
    createdBy: uid(),
  });
}

export function listenRoomMessages(
  pid: string,
  channelId: string,
  cb: (rows: ChatMessage[]) => void
) {
  return listenMessages(pid, channelId, cb);
}

export async function postRoomMessage(
  pid: string,
  channelId: string,
  text: string,
  opts?: { authorRole?: string }
): Promise<void> {
  await sendMessage(pid, channelId, {
    text,
    authorUid: uid(),
    authorName: actorName(),
    authorRole: opts?.authorRole,
  });
}

/**
 * Move/copy a message into a room thread. We create a NEW message in the target
 * room channel carrying the routing provenance the spec requires. (Firestore
 * message rules permit create-by-author; a true cross-author move would need a
 * Cloud Function, so we copy with attribution.)
 */
export async function copyMessageToRoom(
  pid: string,
  source: { channelId: string; message: ChatMessage; roomId: string },
  targetChannelId: string
): Promise<void> {
  const provenance = `↪︎ moved from General Design (${source.message.authorName}): `;
  await addDoc(
    collection(db, 'projects', pid, 'channels', targetChannelId, 'messages'),
    {
      text: provenance + source.message.text,
      authorUid: uid(),
      authorName: actorName(),
      createdAt: serverTimestamp(),
      originalMessageId: source.message.id,
      originalRoomId: source.roomId,
      movedBy: uid(),
      movedAt: serverTimestamp(),
    }
  );
}

// ── Notifications (reuse the catalog fire pipeline) ──────────────────────────
// Best-effort: fireTrigger never throws, so a notification failure never blocks
// the underlying design action. Audience is resolved server-side from projectId.

/** Designer/staff asked the client to review a mood board or selection. */
export async function notifyDesignReviewRequested(
  projectId: string,
  vars: { itemName: string; room: string; projectName: string }
): Promise<void> {
  await fireTrigger({
    kind: 'design_review_requested',
    projectId,
    payload: { ...vars, designerName: actorName() },
  });
}

/** The client approved / rejected / requested a revision on a design item. */
export async function notifyClientDecided(
  projectId: string,
  vars: {
    itemName: string;
    room: string;
    projectName: string;
    decision: string;
  }
): Promise<void> {
  await fireTrigger({
    kind: 'design_client_decided',
    projectId,
    payload: { ...vars, clientName: actorName() },
  });
}

export { GENERAL_ROOM_ID, GENERAL_ROOM_NAME };
export type { Channel, ChatMessage };
