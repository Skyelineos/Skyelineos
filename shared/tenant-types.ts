/**
 * Multi-tenancy Phase 0 — schema + classification ONLY.
 * No enforcement, no backfill, no provisioning yet. Existing data has no
 * orgId; absence means legacy single-tenant, never "public" or "all orgs".
 * Enforcement requires: classify every collection, dry-run backfill,
 * emulator two-org tests, then rules gating collection-by-collection.
 */
export interface Organization {
  id: string;
  name: string;
  slug: string;
  status: 'active' | 'suspended' | 'archived';
  createdAt?: unknown;
  createdBy?: string | null;
}

export interface OrgMembership {
  orgId: string;
  /** Field name matches firestore.rules (resource.data.userId). */
  userId: string;
  role: string;
  status: 'invited' | 'active' | 'disabled';
}

/** Optional during migration. New tenant-owned docs should set orgId. */
export interface TenantOwned { orgId?: string | null }

export type TenantScope = 'organization' | 'project' | 'user' | 'global-reference' | 'system' | 'unclassified';

/**
 * Classification inventory for top-level collections seen in rules/code.
 * `project` collections inherit org through projects/{id}.orgId once set.
 * Anything not listed is unclassified and blocks enforcement for that path.
 */
export const COLLECTION_TENANT_SCOPE: Record<string, TenantScope> = {
  organizations: 'organization', users: 'user', projects: 'organization',
  contacts: 'organization', clients: 'organization', estimates: 'organization',
  bids: 'project', tasks: 'project', projectTasks: 'project', documents: 'project',
  changeOrders: 'project', financials: 'project', invoices: 'project',
  expenses: 'project', draws: 'project', budgetItems: 'project',
  purchaseOrders: 'project', clientInvoices: 'project', payments: 'project',
  communications: 'project', actionItems: 'project', decisions: 'project',
  safetyForms: 'organization', timesheets: 'organization',
  hrOpenings: 'organization', hrApplicants: 'organization',
  hrOnboarding: 'organization', hrTraining: 'organization', hrKpiAudits: 'organization',
  learnedRates: 'organization', marketingCampaigns: 'organization',
  marketingContent: 'organization', onboardingChecklists: 'organization',
  companySettings: 'organization', settings: 'organization',
  emailTemplates: 'organization', scheduleTemplates: 'organization',
  bidPackageTemplates: 'organization', masterTasks: 'organization',
  costCodes: 'global-reference', trades: 'global-reference',
  public_content: 'global-reference', salesPitchSections: 'organization',
  // portalInvites carries no projectId (contact/org-scoped) — Dec 19 audit.
  portalInvites: 'organization', bidInviteTokens: 'project',
  reminders: 'user', notifications: 'user', fcmTokens: 'user',
  subscriptions: 'organization', lots: 'organization', permits: 'project',
  schedules: 'project', playbookEntries: 'organization',
  styleLibrary: 'organization', inspiration: 'organization',
  // ai_inbox_config is doc-id scoped: 'global' = legacy, <orgId> = that org
  // (mailboxes + extraction budget) — not a shared system singleton.
  ai_inbox_config: 'organization', ai_inbox_items: 'organization',
  automations: 'organization', catalogs: 'organization',
  clientActivity: 'project', commsLog: 'project', contentDrafts: 'organization',
  contracts: 'project', databases: 'system', designSelections: 'project',
  emailTemplates_meta: 'organization', entries: 'organization',
  extractions: 'organization', ingestion_lab: 'system',
  internal: 'system', invoice_review_queue: 'organization',
  lineItems: 'project', linkReviewQueue: 'organization',
  locationEvents: 'project', messages: 'project', notificationJobs: 'system',
  pendingSubAssignments: 'project', pendingTrades: 'organization',
  projectReviews: 'project', proposalSignTokens: 'project', qa_runs: 'system',
  qbExports: 'organization', qboConnections: 'organization',
  projectFinanceReviews: 'organization', projectFinanceCustomerDefaults: 'organization',
  projectFinanceReviewHistory: 'organization',
  qboOAuthStates: 'system', siteLogs: 'project', sms_opt_outs: 'system',
  socialPosts: 'organization', styleProfiles: 'project',
  // Wave29 Import Center: take-offs and warranty claims belong to a
  // project; the equipment log is org-owned (gear moves between jobs).
  materialTakeoffs: 'project', equipmentLog: 'organization',
  warrantyClaims: 'project',
  styleReactions: 'project', subTakeoffs: 'project', system: 'system',
  taskImprovements: 'organization', templates: 'organization',
  _admin: 'system', _health: 'system', accessRequests: 'organization',
  ap_invoices: 'organization', bidPackages: 'project', bidRequests: 'project',
  bid_solicitations: 'project', bills: 'project', brain_runs: 'system',
  channels: 'project', communications_ai_config: 'system',
  contacts_cache: 'system', dependencies: 'project', designDecisions: 'project',
  drawPeriods: 'project', draw_periods: 'project',
  estimateClientResponses: 'project', estimateSends: 'project',
  estimateSignatures: 'project', events: 'organization',
  feedback_queue: 'organization', items: 'project',
  lead_intake_dedupe: 'system', material_orders: 'project',
  moodBoards: 'project', oauth_states: 'system', photos: 'project',
  processed_items: 'system', project_status_updates: 'project',
  project_tasks: 'project', raw_items: 'system', selections: 'project',
  selectionsCatalog: 'organization', signoffEvents: 'project',
  sms_contacts: 'organization', sms_drafts: 'organization',
  sms_escalations: 'organization', stripeDisputes: 'organization',
  tradeBudgets: 'project', walkthroughIssues: 'project',
  // projects/{id}/selectionProposals/{id}/audit — inherit via project.
  selectionProposals: 'project', audit: 'project',
  orgMemberships: 'organization', acq_actions: 'organization',
  acq_deals: 'organization', acq_raw: 'system', call_logs: 'organization',
  migrationRuns: 'system', sms_messages: 'organization',
  sms_rate_limits: 'system', sms_threads: 'organization',
};

export function tenantScopeFor(collection: string): TenantScope {
  return COLLECTION_TENANT_SCOPE[collection] ?? 'unclassified';
}

/** Fail-closed once both ids exist; legacy missing orgId is not a match. */
export function sameOrg(a: TenantOwned | null | undefined, b: TenantOwned | null | undefined): boolean {
  return !!a?.orgId && !!b?.orgId && a.orgId === b.orgId;
}

export function unclassifiedCollections(names: string[]): string[] {
  return [...new Set(names)].filter((n) => tenantScopeFor(n) === 'unclassified').sort();
}

/** Sensitive collections: protect early in enforcement waves (ChatGPT Dec 19). */
export const SENSITIVE_TENANT_COLLECTIONS = [
  'contacts', 'clients', 'financials', 'invoices', 'clientInvoices', 'draws',
  'payments', 'expenses', 'purchaseOrders', 'changeOrders', 'contracts',
  'orgMemberships', 'organizations', 'portalInvites', 'bidInviteTokens',
  'proposalSignTokens', 'qboConnections', 'subscriptions', 'stripeDisputes',
] as const;

export function orgMembershipId(orgId: string, uid: string): string {
  if (!orgId || !uid) throw new Error('orgId and uid are required');
  return `${orgId}_${uid}`;
}

export function isTenantOwnedCollection(collection: string): boolean {
  const scope = tenantScopeFor(collection);
  return scope === 'organization' || scope === 'project';
}

/**
 * Stamp orgId on a NEW tenant-owned write. Fail closed: no orgId, no write;
 * a mismatched preset orgId is a forgery attempt, never silently overwritten.
 * Membership resolution (who may use which orgId) lives server-side.
 */
export function stampOrgId<T extends TenantOwned>(data: T, orgId: string): T & { orgId: string } {
  if (!orgId) throw new Error('orgId is required for tenant-owned writes');
  if (data.orgId != null && data.orgId !== orgId) throw new Error('orgId mismatch: refusing to restamp');
  return { ...data, orgId };
}

/** orgId is immutable once set. */
export function assertOrgIdImmutable(
  before: TenantOwned, after: TenantOwned, opts: { allowBackfill?: boolean } = {},
): void {
  if (before.orgId && after.orgId !== before.orgId) throw new Error('orgId is immutable');
  // Legacy doc claiming an org is backfill-only, never a user update.
  if (!before.orgId && after.orgId && !opts.allowBackfill) {
    throw new Error('setting orgId on a legacy doc is backfill-only');
  }
}

/**
 * Dual-read visibility (prep, unwired): a doc is visible to orgId when it
 * carries that orgId, or — only during the dual-read window — when it is
 * legacy (no orgId) and orgId is THE legacy org. Legacy never means all
 * orgs. Dual-read expires before Builder 2 (zero missing x2 checks, 24h+).
 */
export function dualReadVisible(
  doc: TenantOwned, orgId: string, opts: { legacyOrgId?: string } = {},
): boolean {
  if (!orgId || !doc) return false;
  if (doc.orgId != null && doc.orgId !== '') {
    return typeof doc.orgId === 'string' && doc.orgId === orgId;
  }
  return !!opts.legacyOrgId && orgId === opts.legacyOrgId;
}

/**
 * Tenant-filtered query plan (prep, unwired). Rules are not filters: list
 * queries must carry where(orgId == mine) or fail whole once enforcement
 * lands. During dual-read, legacy docs need a second unfiltered-by-org
 * read merged client-side (Firestore has no OR across missing fields) —
 * that merge is exactly what expiry removes. requiredIndexFields lists
 * the composite index to add WITH the enforcement wave, not before.
 */
export interface TenantQueryPlan {
  collection: string;
  scope: TenantScope;
  filters: Array<{ field: string; op: '=='; value: string }>;
  dualReadMerge: boolean;
  requiredIndexFields: string[];
}
export function tenantQueryPlan(
  collection: string, orgId: string, opts: { dualRead?: boolean } = {},
): TenantQueryPlan {
  const scope = tenantScopeFor(collection);
  if (!isTenantOwnedCollection(collection)) {
    return { collection, scope, filters: [], dualReadMerge: false, requiredIndexFields: [] };
  }
  if (!orgId) throw new Error('orgId is required for tenant-owned queries');
  return {
    collection, scope,
    filters: [{ field: 'orgId', op: '==', value: orgId }],
    dualReadMerge: !!opts.dualRead,
    requiredIndexFields: ['orgId', 'createdAt'],
  };
}

export const LEGACY_ORG_ID = 'skyeline';
/** Wave15 single flip point. Prod stays legacy until Builder-2 gates
 * (memberships seeded, switcher, backfill, Tyler gate). Non-prod may
 * override via caller; never flip here alone. */
export const LEGACY_MODE = true;

export interface MembershipDoc extends OrgMembership { id: string }
export type ClientOrgResolution =
  | { status: 'legacy'; activeOrgId: string; memberships: MembershipDoc[] }
  | { status: 'active'; activeOrgId: string; memberships: MembershipDoc[] }
  | { status: 'needs-selection'; activeOrgId: null; memberships: MembershipDoc[] }
  | { status: 'deny'; activeOrgId: null; memberships: MembershipDoc[] };

/** Wave 13 client resolver: mirrors server activeMemberships filters.
 * Zero memberships = legacy only when caller explicitly enables legacy
 * mode; many = needs-selection (never first-doc); forged request = deny. */
export function resolveClientOrg(
  docs: MembershipDoc[], uid: string,
  opts: { requestedOrgId?: unknown; legacyMode?: boolean } = {},
): ClientOrgResolution {
  const seen = new Set<string>();
  const memberships = (docs || []).filter((m) => {
    if (!m || m.status !== 'active' || m.userId !== uid) return false;
    if (typeof m.orgId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(m.orgId)) return false;
    if (!['admin','gc','projectManager','designer','client','sub','subcontractor','vendor'].includes(m.role)) return false;
    if (m.id !== orgMembershipId(m.orgId, uid)) return false;
    if (seen.has(m.orgId)) return false;
    seen.add(m.orgId); return true;
  });
  if (opts.requestedOrgId != null) {
    const req = opts.requestedOrgId;
    if (typeof req !== 'string' || !memberships.some((m) => m.orgId === req)) {
      return { status: 'deny', activeOrgId: null, memberships };
    }
    return { status: 'active', activeOrgId: req, memberships };
  }
  if (memberships.length === 1) return { status: 'active', activeOrgId: memberships[0].orgId, memberships };
  if (memberships.length > 1) return { status: 'needs-selection', activeOrgId: null, memberships };
  if (opts.legacyMode) return { status: 'legacy', activeOrgId: LEGACY_ORG_ID, memberships };
  return { status: 'deny', activeOrgId: null, memberships };
}

/** Merge dual-read rows: dedupe by id, drop other-org/malformed, legacy
 * rows only for the legacy org. */
export function mergeDualRead<T extends TenantOwned & { id: string }>(
  orgRows: T[], legacyRows: T[], activeOrgId: string,
): T[] {
  const out = new Map<string, T>();
  for (const r of orgRows || []) {
    if (r && typeof r.orgId === 'string' && r.orgId === activeOrgId) out.set(r.id, r);
  }
  if (activeOrgId === LEGACY_ORG_ID) {
    for (const r of legacyRows || []) {
      if (r && (r.orgId == null || r.orgId === '') && !out.has(r.id)) out.set(r.id, r);
    }
  }
  return [...out.values()];
}
