/**
 * Multi-tenancy prep (Dec 19, 2026) — server-side tenant authorization.
 *
 * Admin SDK bypasses Firestore rules, so every Functions endpoint, trigger,
 * job and export must scope by org itself. Rules:
 * - orgMemberships docs are the source of truth. Custom claims are a hint only.
 * - orgId from a request body is NEVER trusted: it only selects among the
 *   caller's own active memberships, and a non-member org is a hard deny.
 * - Missing orgId on a doc = legacy single-tenant. It is allowed only when
 *   the caller explicitly passes allowLegacy (dual-read window, strict expiry
 *   before Builder 2); otherwise fail closed.
 * This helper is not wired into routes yet — enforcement waves come after
 * staging separation, two-org proof, backfill and Tyler's gate report.
 */
export class TenantAuthError extends Error {
  status = 403;
  constructor(message: string) { super(message); this.name = 'TenantAuthError'; }
}

export interface Membership { orgId: string; userId: string; role: string; status: string }

/** Minimal Firestore shape so unit tests can mock without Admin SDK. */
export interface TenantDb {
  collection(name: string): {
    doc(id: string): { get(): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }> };
    where(field: string, op: string, value: unknown): {
      get(): Promise<{ docs: Array<{ id: string; data(): Record<string, unknown> }> }>;
    };
  };
}

export async function activeMemberships(db: TenantDb, uid: string): Promise<Membership[]> {
  if (!uid) throw new TenantAuthError('not signed in');
  // Field is userId in firestore.rules. Doc id must be orgId_uid and writes
  // are GC/server-only in rules, so a self-granted membership cannot exist.
  const snap = await db.collection('orgMemberships').where('userId', '==', uid).get();
  const byOrg = new Map<string, Membership>();
  const ROLES = ['admin','gc','projectManager','designer','client','sub','subcontractor','vendor'];
  for (const d of snap.docs) {
    const m = d.data() as unknown as Membership;
    if (m.status !== 'active' || !m.orgId || m.userId !== uid) continue;
    // Wave14: orgId charset (no '_' = membership-id collision), role allowlist.
    if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(m.orgId)) continue;
    if (!ROLES.includes(m.role)) continue;
    if (d.id !== `${m.orgId}_${uid}`) continue;
    if (!byOrg.has(m.orgId)) byOrg.set(m.orgId, m);
  }
  // Wave14 org status join: explicit suspended/archived grants nothing
  // (status was dead code). Missing org doc = legacy pre-seed, treated
  // active until backfill creates organizations/{id} (Tyler gate);
  // denying it would flip callers to legacy-null and widen shadow filters.
  const out: Membership[] = [];
  for (const m of byOrg.values()) {
    const org = await db.collection('organizations').doc(m.orgId).get();
    if (!org.exists || (org.data()?.status ?? 'active') === 'active') out.push(m);
  }
  return out;
}

/**
 * Resolve the org for a request. requestedOrgId (body/header) only picks
 * among the caller's memberships. With no request and exactly one active
 * membership, that org wins; zero or many is a deny (caller must pick).
 */
export async function requireOrgAccess(
  db: TenantDb, uid: string, requestedOrgId?: unknown,
): Promise<Membership> {
  if (requestedOrgId != null && typeof requestedOrgId !== 'string') {
    throw new TenantAuthError('orgId must be a string');
  }
  const memberships = await activeMemberships(db, uid);
  if (requestedOrgId) {
    const match = memberships.find((m) => m.orgId === requestedOrgId);
    if (!match) throw new TenantAuthError('not a member of requested organization');
    return match;
  }
  if (memberships.length === 1) return memberships[0];
  throw new TenantAuthError(memberships.length === 0
    ? 'no active organization membership'
    : 'multiple organizations: orgId must be selected');
}

/** Fail-closed doc check. Legacy missing orgId needs explicit allowLegacy. */
export function assertDocInOrg(
  doc: ({ orgId?: string | null } & Record<string, unknown>) | null | undefined,
  orgId: string,
  opts: { legacyOrgId?: string } = {},
): void {
  if (!doc) throw new TenantAuthError('document not found');
  if (typeof doc.orgId !== 'string' || doc.orgId.length === 0) {
    // Dual-read: legacy docs belong to ONE org, never to every org.
    if (opts.legacyOrgId && orgId === opts.legacyOrgId) return;
    throw new TenantAuthError('document has no orgId (legacy): denied outside dual-read window');
  }
  if (doc.orgId !== orgId) throw new TenantAuthError('document belongs to another organization');
}

/** Role gate: requireOrgAccess alone grants any active role, incl. sub. */
export function requireRole(membership: Membership, roles: string[]): void {
  if (!roles.includes(membership.role)) throw new TenantAuthError('role not allowed for this action');
}

/**
 * Prep-mode orgId for a NEW server write (Dec 19). Stamp only when provably
 * known: parent doc's orgId first, else caller's exactly-one active
 * membership. Otherwise undefined = omit the field (legacy shape, dual-read
 * covers it). Never throws, never trusts a body orgId, never invents a
 * legacy constant before organizations/{id} + memberships exist.
 * Callers conditional-spread: `...(orgId ? { orgId } : {})` (Admin SDK
 * rejects undefined values).
 */
export async function resolveOrgIdForWrite(
  db: TenantDb,
  opts: { parentOrgId?: unknown; projectId?: string | null; uid?: string | null; requestedOrgId?: unknown },
): Promise<string | undefined> {
  try {
    let memberships: Membership[] = [];
    if (opts.uid) {
      try { memberships = await activeMemberships(db, opts.uid); }
      catch (e) {
        // Lookup failure must not break legacy stamping (Claude wave9).
        console.warn('[tenant] membership lookup failed, legacy stamp', (e as Error)?.message);
        if (typeof opts.parentOrgId === 'string' && opts.parentOrgId) return opts.parentOrgId;
        return undefined;
      }
    }
    const memberOf = (org: string) => memberships.some((m) => m.orgId === org);
    if (typeof opts.parentOrgId === 'string' && opts.parentOrgId) {
      // Wave 9: never stamp an org the caller isn't a member of (when uid
      // known and memberships exist). Legacy/no-membership: parent wins.
      if (!opts.uid || memberships.length === 0 || memberOf(opts.parentOrgId)) return opts.parentOrgId;
      console.warn('[tenant] stamp refused: parent org not caller membership');
      return undefined;
    }
    if (opts.projectId) {
      const snap = await db.collection('projects').doc(opts.projectId).get();
      const orgId = snap.exists ? snap.data()?.orgId : undefined;
      if (typeof orgId === 'string' && orgId) {
        if (!opts.uid || memberships.length === 0 || memberOf(orgId)) return orgId;
        console.warn('[tenant] stamp refused: project org not caller membership');
        return undefined;
      }
      // Project given but legacy: do NOT uid-fallback (row/project mismatch).
      return undefined;
    }
    // Wave17: validated requested org (X-Org-Id) stamps multi-org writes;
    // a requested org the caller is not a member of never stamps.
    if (typeof opts.requestedOrgId === 'string' && opts.requestedOrgId
      && memberOf(opts.requestedOrgId)) return opts.requestedOrgId;
    if (memberships.length === 1) return memberships[0].orgId;
  } catch (e) { console.warn('[tenant] stamp lookup failed', (e as Error)?.message); }
  return undefined;
}

/** Wave 5 tenant-query prep: filter rows to caller's org (dual-read legacy
 * only for the one legacy org). Routes adopt before enforcement wave. */
export function filterRowsToOrg<T extends { orgId?: unknown }>(
  rows: T[], orgId: string, opts: { legacyOrgId?: string } = {},
): T[] {
  return rows.filter((r) => {
    try { assertDocInOrg(r as any, orgId, opts); return true; } catch { return false; }
  });
}
/** Query shape routes must use once orgId backfilled (index: orgId+createdAt). */
export function orgQueryDescriptor(collection: string, orgId: string) {
  if (!collection || !orgId) throw new TenantAuthError('collection and orgId required');
  return { collection, where: [['orgId', '==', orgId]] as const };
}

export const LEGACY_ORG_ID = 'skyeline';
/** Wave 6 dual-read: null = no memberships (legacy mode, unchanged);
 * one = that org; many/requested validated like requireOrgAccess. */
export async function resolveCallerOrgId(
  db: TenantDb, uid: string, requestedOrgId?: unknown,
): Promise<string | null> {
  if (!uid) return null;
  // Wave15: validate a forged/non-string request even with zero
  // memberships — legacy-null must never swallow a bad selection.
  if (requestedOrgId != null && (typeof requestedOrgId !== 'string' || !requestedOrgId)) {
    throw new TenantAuthError('orgId must be a non-empty string');
  }
  const memberships = await activeMemberships(db, uid);
  if (memberships.length === 0) {
    // Wave17 legacy exception (gated legacy mode, pre-Builder-2): a
    // zero-membership caller explicitly selecting the legacy org is in
    // legacy mode (null), not a forgery. Any other requested org with
    // zero memberships is still a hard deny — no legacy leak.
    if (requestedOrgId && requestedOrgId !== LEGACY_ORG_ID) {
      throw new TenantAuthError('not a member of requested organization');
    }
    return null;
  }
  return (await requireOrgAccess(db, uid, requestedOrgId)).orgId;
}
/** Wave15 switcher plumbing: header-only org selection (never body). */
export function requestedOrgIdFromReq(req: any): string | undefined {
  const h = req?.headers?.['x-org-id'];
  if (h == null) return undefined;
  if (typeof h !== 'string' || !h) throw new TenantAuthError('X-Org-Id must be a non-empty string');
  return h;
}
export function filterDocsForOrg<T extends { orgId?: unknown }>(
  rows: T[], orgId: string | null,
): T[] {
  // Wave15: legacy-null keeps unstamped + legacy-stamped rows only;
  // another org's stamped rows never leak to a no-membership caller.
  if (!orgId) return rows.filter((r) => r.orgId == null || r.orgId === '' || r.orgId === LEGACY_ORG_ID);
  return filterRowsToOrg(rows, orgId, { legacyOrgId: LEGACY_ORG_ID });
}

/**
 * Wave 9 financial shadow filter. Row org resolution: own orgId, else
 * parent project orgId (projectOrgById map from already-scoped projects),
 * else legacy. Mismatch own-vs-project dropped. Unassigned (no project)
 * legacy rows visible only to legacy org / legacy mode (orgId null).
 * Legacy mode (null) unchanged until memberships exist — shadow only.
 */
export function filterFinancialRowsForOrg<T extends { orgId?: unknown; projectId?: unknown }>(
  rows: T[], orgId: string | null,
  projectOrgById: ReadonlyMap<string, string | null | undefined> = new Map(),
): T[] {
  if (!orgId) return rows.filter((r) => {
    if (!(r.orgId == null || r.orgId === '' || r.orgId === LEGACY_ORG_ID)) return false;
    const pid = typeof r.projectId === 'string' && r.projectId ? r.projectId : null;
    const projOrg = pid ? projectOrgById.get(pid) : undefined;
    return !(typeof projOrg === 'string' && projOrg && projOrg !== LEGACY_ORG_ID);
  });
  return rows.filter((r) => {
    const own = typeof r.orgId === 'string' && r.orgId ? r.orgId : null;
    const pid = typeof r.projectId === 'string' && r.projectId ? r.projectId : null;
    const projOrgRaw = pid ? projectOrgById.get(pid) : undefined;
    const projOrg = typeof projOrgRaw === 'string' && projOrgRaw ? projOrgRaw : null;
    if (own && projOrg && own !== projOrg) return false; // mismatch: drop
    const effective = own || projOrg;
    if (effective) return effective === orgId;
    // Legacy row: only the legacy org sees it (incl. unassigned AP).
    // If project is known-legacy (in map, no org) same rule. If project
    // unknown to scoped map and caller is non-legacy, drop.
    if (pid && !projectOrgById.has(pid) && orgId !== LEGACY_ORG_ID) return false;
    return orgId === LEGACY_ORG_ID;
  });
}

/** Wave 11: caller org + project-org map for money scans outside index.ts.
 * Legacy mode (no memberships) returns orgId null and callers keep rows. */
export async function financialOrgScope(db: any, uid: string, requestedOrgId?: unknown): Promise<{
  orgId: string | null;
  projectOrgById: Map<string, string | null>;
}> {
  const orgId = await resolveCallerOrgId(db, uid, requestedOrgId);
  // Wave15: map populated even in legacy-null so inherited other-org
  // financial rows are dropped, not leaked.
  const snap = await db.collection('projects').select('orgId').get();
  const projectOrgById = new Map<string, string | null>(
    snap.docs.map((d: any) => [d.id, typeof d.data()?.orgId === 'string' ? d.data().orgId : null]),
  );
  return { orgId, projectOrgById };
}

/** Flat row or {projectId, data:{orgId}} nested money row in caller org? */
export function financialRowInOrg(
  row: any, orgId: string | null,
  projectOrgById: ReadonlyMap<string, string | null | undefined> = new Map(),
): boolean {
  const flat = {
    orgId: row?.orgId ?? row?.data?.orgId,
    projectId: row?.projectId ?? row?.data?.projectId,
  };
  return filterFinancialRowsForOrg([flat], orgId, projectOrgById).length === 1;
}

/** Effective org of a doc: its stamp, else the one legacy org (dual-read). */
export function effectiveOrgId(docOrgId: unknown): string {
  return typeof docOrgId === 'string' && docOrgId ? docOrgId : LEGACY_ORG_ID;
}

/**
 * Builder2 proof gate for STAFF authority (admin/gc/PM/designer), whose
 * global role otherwise bypasses per-project checks in every org.
 * Pure decision given the caller's active membership org ids:
 * - caller HAS memberships: doc's effective org must be one of them
 *   (a legacy unstamped doc is the legacy org's — an orgB GC is denied,
 *   a skyeline member is allowed: dual-read preserved, nothing hidden
 *   from its own org).
 * - caller has NO memberships (legacy mode): legacy/skyeline docs pass;
 *   a doc stamped with another org is denied only when
 *   denyLegacyCallerStampedOther (admin/gc bypass roles — mirrors
 *   filterDocsForOrg legacy-null). Assigned PM/designer with no
 *   memberships keep their explicit per-project grant (dual-read).
 * - a selected org (X-Org-Id) must equal the doc's effective org.
 * Client/sub explicit grants (ownership/assignment) do NOT use this
 * gate: a shared sub/client legitimately spans orgs.
 */
export function staffOrgAccessOk(
  membershipOrgIds: string[],
  docOrgId: unknown,
  opts: { requestedOrgId?: unknown; denyLegacyCallerStampedOther?: boolean } = {},
): boolean {
  const eff = effectiveOrgId(docOrgId);
  if (opts.requestedOrgId != null) {
    if (typeof opts.requestedOrgId !== 'string' || !opts.requestedOrgId) return false;
    if (opts.requestedOrgId !== eff) return false;
    // Selecting an org you are not a member of never grants access,
    // except the legacy org in legacy mode (resolveCallerOrgId parity).
    if (membershipOrgIds.length > 0 && !membershipOrgIds.includes(opts.requestedOrgId)) return false;
    if (membershipOrgIds.length === 0 && opts.requestedOrgId !== LEGACY_ORG_ID) return false;
  }
  if (membershipOrgIds.length > 0) return membershipOrgIds.includes(eff);
  if (eff === LEGACY_ORG_ID) return true;
  return !opts.denyLegacyCallerStampedOther;
}

/** Async wrapper: load memberships once (or reuse a preloaded list). */
export async function callerStaffOrgOk(
  db: TenantDb,
  uid: string,
  docOrgId: unknown,
  opts: {
    requestedOrgId?: unknown;
    denyLegacyCallerStampedOther?: boolean;
    membershipOrgIds?: string[];
  } = {},
): Promise<boolean> {
  if (!uid) return false;
  const orgs = opts.membershipOrgIds
    ?? (await activeMemberships(db, uid)).map((m) => m.orgId);
  return staffOrgAccessOk(orgs, docOrgId, opts);
}

/**
 * Singleton scope (settings/config docs): the doc id a caller may read
 * or write. Legacy mode / legacy org keep the historic id ('global' /
 * bare key) so nothing moves in prod; any other org gets its own doc
 * and can never read or overwrite the legacy singleton. Throws
 * TenantAuthError on a forged org selection (resolveCallerOrgId).
 */
export async function singletonScope(
  db: TenantDb,
  uid: string,
  requestedOrgId?: unknown,
): Promise<string | null> {
  const orgId = await resolveCallerOrgId(db, uid, requestedOrgId);
  return orgId && orgId !== LEGACY_ORG_ID ? orgId : null;
}
