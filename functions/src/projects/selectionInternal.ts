// Selection internal-field split (Dec 16 2026 overnight build).
//
// The Dec 16 DTO hotfix (selectionDto.ts) field-strips API payloads, but
// firestore.rules cannot field-restrict a read: the owning client could
// still read the FULL selection doc directly, including bids[] (every
// vendor's amount + email + phone), actualCost, cost sign-off and estimate
// links. This module closes that residual:
//
//   • Internal/vendor fields live ONLY in
//     projects/{pid}/selections/{sid}/internal/data — rules allow staff +
//     assigned designer there; client and sub are denied outright.
//   • The main selection doc keeps spec + client-facing money (allowance,
//     item/option costs the homeowner approves), so the client portal's
//     direct reads keep working without ever exposing vendor money.
//   • Subs lose direct selection reads entirely (rules) and read spec-only
//     rows through GET /api/projects/:id/selections (DTO).
//   • selectionInternalGuard (below) is the backstop: ANY writer that puts
//     an internal field on the main doc (legacy client code, imports) has
//     it moved to internal/data and deleted from the main doc within
//     seconds. Its own write contains no internal fields, so it cannot loop.
//   • Staff API reads merge internal/data back in, so staff surfaces see
//     the same shape as before.
//
// Existing docs are moved by scripts/migrate-selection-internal.mjs
// (dry-run by default; --apply writes a backup first).

import type * as admin from 'firebase-admin';

/** Fields that must never sit on the client/sub-readable main doc. */
export const SELECTION_INTERNAL_FIELDS: readonly string[] = [
  'bids', // vendor bid amounts + vendor email/phone
  'actualCost',
  'costSignoff',
  'gcApproved',
  'gcApprovedAt',
  'gcApprovedBy',
  'preferredVendorIds',
  'acceptedBidId',
  'linkedEstimateId',
  'linkedEstimateLineId',
  'seededBy',
  'approvedByEmail',
];

const INTERNAL_SET = new Set(SELECTION_INTERNAL_FIELDS);

/** Split a selection-shaped object into main-doc fields + internal fields. */
export function splitSelectionInternal(data: Record<string, any>): {
  main: Record<string, any>;
  internal: Record<string, any>;
} {
  const main: Record<string, any> = {};
  const internal: Record<string, any> = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (INTERNAL_SET.has(k)) internal[k] = v;
    else main[k] = v;
  }
  return { main, internal };
}

/** True when the doc still carries internal fields on the main doc. */
export function hasSelectionInternalFields(data: Record<string, any> | null | undefined): boolean {
  if (!data) return false;
  return SELECTION_INTERNAL_FIELDS.some((f) =>
    Object.prototype.hasOwnProperty.call(data, f));
}

/** Merge internal fields back for staff/designer surfaces (internal wins). */
export function mergeSelectionInternal<T extends Record<string, any>>(
  main: T,
  internal: Record<string, any> | null | undefined,
): Record<string, any> {
  if (!internal) return { ...main };
  const { internalMovedAt: _moved, ...rest } = internal;
  return { ...main, ...rest };
}

export function selectionInternalRef(
  firestore: admin.firestore.Firestore,
  projectId: string,
  selectionId: string,
): admin.firestore.DocumentReference {
  return firestore
    .collection('projects').doc(projectId)
    .collection('selections').doc(selectionId)
    .collection('internal').doc('data');
}
