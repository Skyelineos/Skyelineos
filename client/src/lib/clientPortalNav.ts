// Client portal navigation rules — pure logic.
//
// - One design entry: Design Studio / Design Review / Selections used to be
//   three top-level tabs for the same job. The nav now shows a single
//   "Design" entry; the legacy tab keys still resolve (old links keep
//   working) and highlight that one entry.
// - The staff Documents tool (DocumentsTab: POs, invoices, upload/delete)
//   is hidden from clients. Staff previewing as a client see the client
//   view too; only a non-impersonating admin sees the tab.
// - "Needs you" counts only real pending client actions.

export const DESIGN_TAB_KEYS = ['design', 'design-review', 'selections'] as const;

export function isDesignTab(tab: string): boolean {
  return (DESIGN_TAB_KEYS as readonly string[]).includes(tab);
}

/** Which nav entry a tab key highlights (design family collapses to one). */
export function navKeyForTab(tab: string): string {
  return isDesignTab(tab) ? 'design' : tab;
}

export interface PortalTabDef {
  key: string;
  label: string;
}

/**
 * Filter the full tab list down to what this viewer should see.
 * `role` is the signed-in role; `isAdminView` = admin impersonating a client.
 */
export function visiblePortalTabs<T extends PortalTabDef>(
  tabs: T[],
  opts: { role?: string | null; isAdminView?: boolean }
): T[] {
  const isClient = String(opts.role || '').toLowerCase() === 'client';
  const hideDocuments = isClient || !!opts.isAdminView;
  const seenDesign = { done: false };
  return tabs.filter((tab) => {
    if (tab.key === 'documents' && hideDocuments) return false;
    if (isDesignTab(tab.key)) {
      if (seenDesign.done) return false;
      seenDesign.done = true;
      return tab.key === 'design';
    }
    return true;
  });
}

/** May this viewer open the staff Documents tool at all (direct URL too)? */
export function canOpenStaffDocuments(opts: {
  role?: string | null;
  isAdminView?: boolean;
}): boolean {
  const role = String(opts.role || '').toLowerCase();
  if (opts.isAdminView) return false;
  return role === 'admin' || role === 'gc' || role === 'projectmanager';
}

export interface NeedsYouInput {
  selections?: {
    pipelineStatus?: string | null;
    designStatus?: string | null;
    clientApprovalStatus?: string | null;
    isNotApplicable?: boolean | null;
  }[];
  decisions?: { status?: string | null }[];
  changeOrders?: { status?: string | null }[];
}

export interface NeedsYou {
  total: number;
  selectionsAwaitingApproval: number;
  decisionsPending: number;
  changeOrdersPending: number;
}

/** Count of things genuinely waiting on the client. Unknown/empty = 0,
 *  and already-approved items never count. */
export function countNeedsYou(input: NeedsYouInput): NeedsYou {
  const selectionsAwaitingApproval = (input.selections || []).filter((s) => {
    if (s.isNotApplicable) return false;
    const pipe = String(s.pipelineStatus || '').toLowerCase();
    if (pipe) {
      if (pipe !== 'proposed') return false;
      // Proposed internally but not yet sent to the client (e.g. a fresh
      // Materio import awaiting designer review) is not the client's move.
      const client = String(s.clientApprovalStatus || '').toLowerCase();
      return client !== 'pending options' && client !== 'checking w/ builder';
    }
    const design = String(s.designStatus || '').toLowerCase();
    if (design === 'approved' || design === 'ordered' || design === 'installed')
      return false;
    if (design === 'inreview' || design === 'notstarted') return true;
    const client = String(s.clientApprovalStatus || '').toLowerCase();
    return client !== 'approved' && client !== 'client approved' && client !== '';
  }).length;
  const decisionsPending = (input.decisions || []).filter(
    (d) => String(d.status || '').toLowerCase() === 'pending'
  ).length;
  const changeOrdersPending = (input.changeOrders || []).filter((c) => {
    const st = String(c.status || '').toLowerCase();
    return st === 'pending' || st === 'pending_client' || st === 'sent';
  }).length;
  return {
    total: selectionsAwaitingApproval + decisionsPending + changeOrdersPending,
    selectionsAwaitingApproval,
    decisionsPending,
    changeOrdersPending,
  };
}
