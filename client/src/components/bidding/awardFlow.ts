// Pure award-flow decisions shared by the leveling matrix, the summary
// table, and the award modal — one place decides which action a bid's
// status offers, so the views can never disagree.
//
// Lifecycle (server: functions/src/bids/awardBidRoute.ts +
// deselectBidRoute.ts):
//   received / pending_review
//     --Award--> awarded                     (paperwork complete: PO +
//                                             budget tie created server-side)
//     --Award--> selected_pending_paperwork  (paperwork missing: ONLY the
//                                             winner is asked for insurance /
//                                             W-9 / agreement / license; no
//                                             PO, estimate, start, or payment)
//   selected_pending_paperwork
//     --Finalize Award--> awarded            (once paperwork verifies)
//     --Deselect--> back to pre-selection status
//   awarded
//     --Deselect--> back to pre-award status (server blocks with 409 when
//                                             the PO is signed or invoiced)

export type AwardAction = 'award' | 'finalize' | null;

export function awardActionForStatus(status: string | undefined | null): AwardAction {
  if (status === 'received' || status === 'pending_review') return 'award';
  if (status === 'selected_pending_paperwork') return 'finalize';
  return null;
}

export function awardActionLabel(action: Exclude<AwardAction, null>): string {
  return action === 'finalize' ? 'Finalize Award' : 'Award';
}

/** Deselect (un-award / un-select) is offered for awarded and
 *  selected-pending-paperwork bids. The server is the authority: a signed
 *  PO or matched invoice blocks it with 409, surfaced verbatim. */
export function canDeselectBid(status: string | undefined | null): boolean {
  return status === 'awarded' || status === 'selected_pending_paperwork';
}

export function bidStatusLabel(status: string | undefined | null): string {
  switch (status) {
    case 'received': return 'Received';
    case 'pending_review': return 'Pending review';
    case 'selected_pending_paperwork': return 'Selected — pending paperwork';
    case 'awarded': return 'Awarded';
    case 'declined': return 'Declined';
    case 'expired': return 'Expired';
    default: return status || 'Unknown';
  }
}

/** Insurance / W-9 / agreement / license are requested ONLY from the
 *  selected winner, after award selection (Tyler rule Dec 16, 2026) —
 *  never as a condition of submitting a bid. The award endpoint enforces
 *  the paperwork gate; bid submission must not. */
export const COMPLIANCE_REQUIRED_AT_BID_SUBMIT = false;

/** Plain-language budget tie for the PO created at award. Unknown stays
 *  unknown — a missing budget line is never reported as $0 / in-budget. */
export function poBudgetLabel(status: string | undefined | null): string {
  switch (status) {
    case 'within': return 'within its budget line';
    case 'over': return 'OVER its budget line — GC override with a reason is required before the PO can be sent';
    case 'no_budget_line': return 'no matching budget line (unknown — not $0); a GC/admin must issue the PO or add the trade to the baseline';
    case 'ambiguous_budget_line': return 'more than one budget line matches this trade; a GC/admin must issue the PO';
    case 'unpriced': return 'unpriced — price it before issuing';
    default: return 'budget tie unknown';
  }
}
