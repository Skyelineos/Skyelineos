// Selections hotfix (Dec 16 2026): field-restricted selection reads for
// sub / client roles.
//
// filterSelectionsForRole() (middleware/projectScope.ts) decides WHICH
// selection rows a caller may see, but the API then returned each row
// whole. A sub reading SSOT-promoted selections (GET
// /api/projects/:id/selections) received the full doc: allowanceAmount,
// actualCost, items[].costPerUnit/totalCost, options[].totalCost, and
// bids[] — every vendor's bid amount, email and phone. The client got the
// same internal fields (bids, actualCost, cost sign-off, estimate links)
// in the GET and in the POST .../approve response.
//
// ALLOWLIST, never a denylist (same rule as projectDto.ts): a field added
// to the selection doc later is hidden from sub/client until someone adds
// it here on purpose. Nested items[] / options[] are allowlisted too.
//
//   sub    — spec only. What to install, where, which product. NO money
//            of any kind, no approval/lifecycle state (mirrors the
//            bid-token public selection: "Allowance amounts and approval
//            status are NEVER returned"), no notes/comments/files.
//   client — the homeowner's own selection: spec + the client-facing
//            money they already see in the portal (allowance, item/option
//            costs, overage, change order). Internal fields stay out:
//            bids[] (vendor pricing + contact info), actualCost,
//            costSignoff / gcApproved*, preferredVendorIds, acceptedBidId,
//            linkedEstimateId/LineId, seededBy, approvedByEmail,
//            items[].fromCatalogId / proposedBy.
//   admin/gc/projectManager/designer — unchanged (staff/designer curate
//            the doc; PM selection fields are a separate question, see
//            projectDto.ts for the PM project-doc strip).
//   anything else — fail closed to the sub (spec-only) shape.
//
// NOTE: direct-read residual CLOSED Dec 16 2026 (overnight build):
// internal/vendor fields moved to selections/{id}/internal/data
// (staff/designer only in rules; see selectionInternal.ts), and subs lost
// direct selection reads entirely — this DTO is now their only path.

import { normalizeRole } from '../middleware/rbac';

/** Spec fields both sub and client may read. No money, no internal state. */
export const SELECTION_SPEC_FIELDS: readonly string[] = [
  'id',
  'projectId',
  'floor',
  'room',
  'roomId',
  'roomName',
  'category',
  'subcategory',
  'area',
  'item',
  'itemName',
  'vendor',
  'productUrl',
  'vendorUrl',
  'specSheetUrl',
  'imageUrl',
  'size',
  'sku',
  'manufacturer',
  'leadTimeDays',
  'phase',
  'orderStatus',
  'selectedOptionId',
  'dueDate',
  'etaWeeks',
  'heatedFloor',
  'samplePulled',
  'required',
  'allowMultiple',
  'isCustom',
  'isTBD',
  'isNotApplicable',
  'requiredBeforeTrade',
  'linkedScheduleMilestone',
  'inSsot',
  'createdAt',
  'updatedAt',
];

/** Extra fields the owning client may read (their allowance + approval). */
export const SELECTION_CLIENT_FIELDS: readonly string[] = [
  ...SELECTION_SPEC_FIELDS,
  // client-facing money (already shown in SelectionsBoard/SelectionsTab)
  'allowanceAmount',
  'allowanceUnit',
  'sqftOrQuantity',
  'wastePercent',
  'orderQuantity',
  'selectedAmount',
  'unitPrice',
  'quantity',
  'varianceAmount',
  'approvedOverage',
  'changeOrderId',
  // approval / lifecycle state the client acts on
  'status',
  'lifecycle',
  'designStatus',
  'pipelineStatus',
  'approvalVersion',
  'purchaseAuthorization',
  'clientApprovalStatus',
  'clientApprovalRequired',
  'clientInitials',
  'clientPreference',
  'clientNeedsMoreTime',
  'clientNeedsMoreTimeAt',
  'clientNeedsMoreTimeBy',
  'locked',
  'approvedAt',
  'approvedByName',
  // client-visible discussion + designer attachments
  'notes',
  'note',
  'comments',
  'designerFiles',
  'linkVerified',
  'lastVerifiedAt',
  'timelineImpact',
];

/** items[] fields a sub may read: product spec, never cost. */
export const SELECTION_ITEM_SPEC_FIELDS: readonly string[] = [
  'id',
  'productName',
  'vendor',
  'size',
  'tileLayout',
  'trim',
  'grout',
  'heightNote',
  'unit',
  'sqftOrQty',
  'productUrl',
  'imageUrls',
  'layoutImageUrls',
  'specialNotes',
  'status',
];

/** items[] fields the client may read: spec + the cost they approve. */
export const SELECTION_ITEM_CLIENT_FIELDS: readonly string[] = [
  ...SELECTION_ITEM_SPEC_FIELDS,
  'costPerUnit',
  'totalCost',
];

/** options[] fields a sub may read: product spec, never cost. */
export const SELECTION_OPTION_SPEC_FIELDS: readonly string[] = [
  'id',
  'name',
  'description',
  'vendor',
  'sku',
  'imageUrl',
  'productUrl',
  'unit',
];

/** options[] fields the client may read: spec + the cost they approve. */
export const SELECTION_OPTION_CLIENT_FIELDS: readonly string[] = [
  ...SELECTION_OPTION_SPEC_FIELDS,
  'aiRenderUrl',
  'costPerUnit',
  'totalCost',
];

function pick(src: Record<string, any>, fields: readonly string[]): Record<string, any> {
  const out: Record<string, any> = {};
  for (const k of fields) {
    if (Object.prototype.hasOwnProperty.call(src, k)) out[k] = src[k];
  }
  return out;
}

function pickList(value: unknown, fields: readonly string[]): Record<string, any>[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((v) => v && typeof v === 'object')
    .map((v) => pick(v as Record<string, any>, fields));
}

function selectionSummary(
  selection: Record<string, any>,
  fields: readonly string[],
  itemFields: readonly string[],
  optionFields: readonly string[],
): Record<string, any> {
  if (!selection || typeof selection !== 'object') return {};
  const out = pick(selection, fields);
  const items = pickList(selection.items, itemFields);
  if (items !== undefined) out.items = items;
  const options = pickList(selection.options, optionFields);
  if (options !== undefined) out.options = options;
  return out;
}

/** Spec-only selection for a sub. Never mutates the input. */
export function subSelectionSummary(selection: Record<string, any>): Record<string, any> {
  return selectionSummary(
    selection,
    SELECTION_SPEC_FIELDS,
    SELECTION_ITEM_SPEC_FIELDS,
    SELECTION_OPTION_SPEC_FIELDS,
  );
}

/** Client-facing selection (spec + client money). Never mutates the input. */
export function clientSelectionSummary(selection: Record<string, any>): Record<string, any> {
  return selectionSummary(
    selection,
    SELECTION_CLIENT_FIELDS,
    SELECTION_ITEM_CLIENT_FIELDS,
    SELECTION_OPTION_CLIENT_FIELDS,
  );
}

const FULL_ACCESS_ROLES = new Set(['admin', 'gc', 'projectManager', 'designer']);

/**
 * The selection object a caller with `rawRole` may receive from the API.
 * Staff/designer → unchanged; client → client allowlist; sub (and any
 * unrecognized role, fail-closed) → spec-only allowlist.
 */
export function sanitizeSelectionForRole<T extends Record<string, any>>(
  rawRole: unknown,
  selection: T,
): Record<string, any> {
  const role = normalizeRole(rawRole);
  if (FULL_ACCESS_ROLES.has(role)) return selection;
  if (role === 'client') return clientSelectionSummary(selection);
  return subSelectionSummary(selection);
}
