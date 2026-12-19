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

export interface Membership { orgId: string; uid: string; role: string; status: string }

/** Minimal Firestore shape so unit tests can mock without Admin SDK. */
export interface TenantDb {
  collection(name: string): {
    doc(id: string): { get(): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }> };
    where(field: string, op: string, value: unknown): {
      get(): Promise<{ docs: Array<{ data(): Record<string, unknown> }> }>;
    };
  };
}

export async function activeMemberships(db: TenantDb, uid: string): Promise<Membership[]> {
  if (!uid) throw new TenantAuthError('not signed in');
  const snap = await db.collection('orgMemberships').where('uid', '==', uid).get();
  return snap.docs
    .map((d) => d.data() as unknown as Membership)
    .filter((m) => m.status === 'active' && !!m.orgId);
}

/**
 * Resolve the org for a request. requestedOrgId (body/header) only picks
 * among the caller's memberships. With no request and exactly one active
 * membership, that org wins; zero or many is a deny (caller must pick).
 */
export async function requireOrgAccess(
  db: TenantDb, uid: string, requestedOrgId?: string | null,
): Promise<Membership> {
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
  doc: { orgId?: string | null } | null | undefined,
  orgId: string,
  opts: { allowLegacy?: boolean } = {},
): void {
  if (!doc) throw new TenantAuthError('document not found');
  if (!doc.orgId) {
    if (opts.allowLegacy) return;
    throw new TenantAuthError('document has no orgId (legacy): denied outside dual-read window');
  }
  if (doc.orgId !== orgId) throw new TenantAuthError('document belongs to another organization');
}
