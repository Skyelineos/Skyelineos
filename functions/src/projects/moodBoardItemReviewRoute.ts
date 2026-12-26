// POST /api/projects/:projectId/mood-boards/:boardId/items/:itemId/review
//
// Wave26 (wave25 residual): mood board items are an embedded array, and
// Firestore rules cannot diff inside an array. The wave25 client
// allowlist could only pin the items array to the same size, so the
// owning client could rewrite an item's title/price/image/vendor while
// nominally only setting its approvalStatus. This route is now the ONLY
// client path that touches items: firestore.rules no longer lists
// 'items' in the client update allowlist at all, so a direct client
// items write (approval-only or content rewrite) is denied.
//
// Guarantees:
//  1. WHO: owning client, or staff/designer who could already curate the
//     board directly (admin/gc anywhere; PM/designer only when assigned;
//     client only on their own project — requireRole +
//     requireProjectAccess, mirroring the moodBoards rules scoping).
//     Sub / pending / anon → 403/401. Staff/designer content edits stay
//     on the direct Firestore path (rules still allow them); this route
//     is the approvalStatus-only path for every role.
//  2. WHAT: the body carries ONLY { approvalStatus } —
//     pending|approved|needsRevision|rejected. Every other body field
//     (title, price, vendor, reviewedBy, ...) is ignored; the stored
//     item's other fields are preserved exactly, transactionally, so a
//     concurrent designer edit to another item (or this item's content)
//     is never clobbered by a stale client copy.
//  3. IDENTITY: reviewedBy/reviewedByName/reviewedByRole/reviewedAt are
//     stamped server-side from the verified auth uid. reviewedAt is an
//     ISO string — serverTimestamp sentinels cannot live inside an
//     array element.
//  4. STATE: a board promoted into the SSOT (inSsot=true, the copy subs
//     read) is frozen — 409 for every role through this route; staff
//     unpromote via direct curation first if a change is truly needed.
//     Board status is otherwise unrestricted, preserving wave25
//     semantics (item review was allowed pre-promotion in any board
//     state, e.g. flipping an item after board approval); tightening
//     the workflow states is a product decision, not this security fix.
//  5. FAIL CLOSED: malformed ids/status → 400, missing board/item →
//     404, duplicate item ids on one board → 409 (never guess which
//     copy was reviewed). No money moves; approvalStatus is design
//     review only, never purchase authorization.

import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { requireRole } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';

export const MOOD_BOARD_ITEM_REVIEW_STATUSES = [
  'pending',
  'approved',
  'needsRevision',
  'rejected',
] as const;
export type MoodBoardItemReviewStatus =
  (typeof MOOD_BOARD_ITEM_REVIEW_STATUSES)[number];

export function isMoodBoardItemReviewStatus(
  v: unknown,
): v is MoodBoardItemReviewStatus {
  return (
    typeof v === 'string' &&
    (MOOD_BOARD_ITEM_REVIEW_STATUSES as readonly string[]).includes(v)
  );
}

/** Path ids: non-empty, bounded, no separators or dot-segments. */
export function isValidMoodBoardPathId(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.trim() === v &&
    v.length >= 1 &&
    v.length <= 200 &&
    !v.includes('/') &&
    v !== '.' &&
    v !== '..'
  );
}

export interface MoodBoardItemReviewer {
  uid: string;
  name: string | null;
  role: string;
}

function reviewError(
  httpStatus: number,
  code: string,
  message: string,
): Error & { httpStatus: number; code: string } {
  return Object.assign(new Error(message), { httpStatus, code });
}

/**
 * Pure core: given the STORED board doc, return the new items array with
 * exactly one item's approvalStatus + review stamp changed and every
 * other field/item preserved. Throws reviewError on frozen board,
 * missing item, or duplicate item ids.
 */
export function applyMoodBoardItemReview(
  board: any,
  itemId: string,
  approvalStatus: MoodBoardItemReviewStatus,
  reviewer: MoodBoardItemReviewer,
  nowIso: string,
): { items: any[]; item: any } {
  if (board?.inSsot === true) {
    throw reviewError(
      409,
      'BOARD_IN_SSOT',
      'This mood board is promoted into the SSOT and its items are frozen — ask the builder to unpromote it before changing item reviews',
    );
  }
  const items = Array.isArray(board?.items) ? board.items : [];
  const matches = items.filter(
    (it: any) => it && typeof it === 'object' && it.id === itemId,
  );
  if (matches.length === 0) {
    throw reviewError(404, 'ITEM_NOT_FOUND', 'Mood board item not found');
  }
  if (matches.length > 1) {
    throw reviewError(
      409,
      'DUPLICATE_ITEM_ID',
      'This mood board has duplicate item ids — ask the builder to reconcile it before reviewing',
    );
  }
  let updated: any = null;
  const nextItems = items.map((it: any) => {
    if (!it || typeof it !== 'object' || it.id !== itemId) return it;
    updated = {
      ...it,
      approvalStatus,
      reviewedBy: reviewer.uid,
      reviewedByName: reviewer.name,
      reviewedByRole: reviewer.role,
      reviewedAt: nowIso,
    };
    return updated;
  });
  return { items: nextItems, item: updated };
}

const requireMoodBoardItemReviewer = requireRole(
  'admin',
  'gc',
  'projectManager',
  'designer',
  'client',
);

export function registerMoodBoardItemReviewRoute(
  app: any,
  db: admin.firestore.Firestore,
): void {
  app.post(
    '/api/projects/:projectId/mood-boards/:boardId/items/:itemId/review',
    requireMoodBoardItemReviewer,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId, boardId, itemId } = req.params || {};
        if (
          !isValidMoodBoardPathId(projectId) ||
          !isValidMoodBoardPathId(boardId) ||
          !isValidMoodBoardPathId(itemId)
        ) {
          return res
            .status(400)
            .json({ error: 'Invalid project, board, or item id', code: 'INVALID_ID' });
        }
        const approvalStatus = req.body?.approvalStatus;
        if (!isMoodBoardItemReviewStatus(approvalStatus)) {
          return res.status(400).json({
            error: `approvalStatus must be one of: ${MOOD_BOARD_ITEM_REVIEW_STATUSES.join(', ')}`,
            code: 'INVALID_APPROVAL_STATUS',
          });
        }
        const uid = String(req.user.uid);
        const role = String(req.userRole || req.userProfile?.role || '');
        const name =
          typeof (req.userProfile?.name || req.user?.name) === 'string' &&
          (req.userProfile?.name || req.user?.name).trim()
            ? String(req.userProfile?.name || req.user?.name).trim()
            : null;
        const boardRef = db
          .collection('projects')
          .doc(projectId)
          .collection('moodBoards')
          .doc(boardId);
        const nowIso = new Date().toISOString();
        const outcome = await db.runTransaction(async (tx: any) => {
          const snap = await tx.get(boardRef);
          if (!snap.exists) {
            throw reviewError(404, 'BOARD_NOT_FOUND', 'Mood board not found');
          }
          const board = snap.data() || {};
          const { items, item } = applyMoodBoardItemReview(
            board,
            itemId,
            approvalStatus,
            { uid, name, role },
            nowIso,
          );
          tx.update(boardRef, {
            items,
            updatedBy: uid,
            updatedAt: FieldValue.serverTimestamp(),
          });
          return item;
        });
        return res.json({
          ok: true,
          projectId,
          boardId,
          itemId,
          approvalStatus,
          reviewedBy: uid,
          reviewedByName: name,
          reviewedByRole: role,
          reviewedAt: nowIso,
          item: outcome,
        });
      } catch (e: any) {
        if (e && typeof e.httpStatus === 'number') {
          return res
            .status(e.httpStatus)
            .json({ error: e.message, code: e.code || 'REVIEW_FAILED' });
        }
        console.error('[mood-board-item-review] error:', e?.message || e);
        return res
          .status(500)
          .json({ error: 'Failed to review mood board item' });
      }
    },
  );
}
