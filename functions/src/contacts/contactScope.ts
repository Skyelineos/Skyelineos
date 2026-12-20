// P0 round 3 (Blocker 5): contact directory scoping for the API.
//
//   GET  /api/contacts                    — GC/admin: whole directory (unchanged)
//                                           PM: only contacts on their assigned
//                                           projects, directory DTO (allowlist)
//   GET  /api/search                      — contact hits follow the same split
//   POST /api/contacts/list-unclaimed-subs — GC/admin: unchanged bulk list;
//                                           everyone else: ONLY unlinked sub
//                                           contacts whose email EXACTLY equals
//                                           the caller's VERIFIED token email
//                                           (and the email they supplied), as a
//                                           minimal DTO. No bulk listing.
//
// The Admin SDK bypasses firestore.rules, so these helpers are the access
// control. The PM path reuses accessibleProjectIds (same membership test as
// requireProjectAccess) and loadProjectContacts (round 1, targeted reads,
// never a whole-collection scan, PROJECT_CONTACT_FIELDS allowlist).

import type * as admin from 'firebase-admin';
import { normalizeRole } from '../middleware/rbac';
import { accessibleProjectIds, GC_ROLES } from '../middleware/projectScope';
import { loadProjectContacts, isProjectContact, projectMemberKeys } from './projectContacts';
import { resolveCallerOrgId, filterDocsForOrg, LEGACY_ORG_ID, TenantAuthError } from '../lib/tenantAuth';
import { isArchivedContact, isUsableContact } from './archivedContact';
async function safeCallerOrg(db:any, uid:string, requestedOrgId?: unknown): Promise<string|null|'deny'> {
  try { return await resolveCallerOrgId(db, uid, requestedOrgId); }
  catch (e) { if (e instanceof TenantAuthError) return 'deny'; throw e; }
}
/** Wave15: stamped other-org contact is never accessible in legacy mode. */
function contactOrgOk(contact: Record<string,any>, orgId: string|null): boolean {
  const o = contact?.orgId;
  if (o == null || o === '') return !orgId || orgId === LEGACY_ORG_ID;
  return orgId ? o === orgId : o === LEGACY_ORG_ID;
}

/** The legacy GC-facing normalization of a full contact doc (unchanged). */
export function normalizeContactRow(id: string, data: Record<string, any>): Record<string, any> {
  return {
    id,
    ...data,
    role: data.role || data.type || 'client',
    type: data.type || data.role || 'client',
    associatedProjects: Array.isArray(data.associatedProjects)
      ? data.associatedProjects
      : (data.associatedProjects ? [data.associatedProjects] : []),
    tags: Array.isArray(data.tags) ? data.tags : (data.tags ? [data.tags] : []),
    trades: Array.isArray(data.trades) ? data.trades : (data.trade ? [data.trade] : []),
  };
}

export interface ContactListResult {
  scope: 'all' | 'projects' | 'none';
  contacts: Record<string, any>[];
}

/**
 * Contacts the caller may list.
 *   admin/gc       → every contact, full normalized doc ('all')
 *   projectManager → contacts on assigned projects only, directory DTO
 *   anyone else    → none (routes gate with requireStaff first anyway)
 */
export async function contactsForCaller(
  db: admin.firestore.Firestore,
  uid: string,
  rawRole: unknown,
  requestedOrgId?: unknown,
): Promise<ContactListResult> {
  const role = normalizeRole(rawRole);
  if (GC_ROLES.has(role)) {
    const snap = await db.collection('contacts').get();
    const rows = snap.docs.map((d) => normalizeContactRow(d.id, d.data() || {}));
    // Wave 6 dual-read org filter: no memberships = legacy unchanged.
    const orgId = await safeCallerOrg(db, uid, requestedOrgId);
    if (orgId === 'deny') return { scope: 'none', contacts: [] };
    return { scope: 'all', contacts: filterDocsForOrg(rows, orgId) };
  }
  if (role !== 'projectManager') return { scope: 'none', contacts: [] };

  const scope = await accessibleProjectIds(db, uid, role);
  if (scope === 'all' || scope.length === 0) return { scope: 'projects', contacts: [] };
  const merged = new Map<string, Record<string, any>>();
  for (const pid of scope) {
    const snap = await db.collection('projects').doc(pid).get();
    if (!snap.exists) continue;
    const rows = await loadProjectContacts(db, pid, snap.data() || {});
    rows.forEach((r) => merged.set(String(r.id), r));
  }
  const orgId = await safeCallerOrg(db, uid, requestedOrgId);
  if (orgId === 'deny') return { scope: 'projects', contacts: [] };
  return { scope: 'projects', contacts: filterDocsForOrg(Array.from(merged.values()) as any, orgId).filter((c: any) => !isArchivedContact(c)) };
}

/** Wave 5: may caller touch this one contact? GC/admin yes; PM only if
 * contact is on an assigned project (same test as directory list). */
export async function callerCanAccessContact(
  db: admin.firestore.Firestore, uid: string, rawRole: unknown,
  contactId: string, contact: Record<string, any>, requestedOrgId?: unknown,
): Promise<boolean> {
  const role = normalizeRole(rawRole);
  if (!uid) return false;
  const orgId = await safeCallerOrg(db, uid, requestedOrgId);
  if (orgId === 'deny' || !contactOrgOk(contact, orgId)) return false;
  if (GC_ROLES.has(role)) return true; // GC keeps archived access for restore
  if (!isUsableContact(contact)) return false; // archived/blacklisted: GC only
  if (role !== 'projectManager') return false;
  const scope = await accessibleProjectIds(db, uid, role);
  if (scope === 'all') return false;
  for (const pid of scope) {
    const snap = await db.collection('projects').doc(pid).get();
    if (snap.exists && isProjectContact(pid, projectMemberKeys(snap.data() || {}), contactId, contact)) return true;
  }
  return false;
}

/** PM contact create: only tied to assigned project(s), never directory-wide. */
export async function pmContactCreateAllowed(
  db: admin.firestore.Firestore, uid: string, body: Record<string, any>,
): Promise<boolean> {
  const ids = [...(Array.isArray(body.associatedProjects) ? body.associatedProjects : []),
    ...(Array.isArray(body.projectIds) ? body.projectIds : [])].map(String).filter(Boolean);
  if (!ids.length) return false;
  const scope = await accessibleProjectIds(db, uid, 'projectManager');
  return scope !== 'all' && ids.every((id) => scope.includes(id));
}

/** Contact hits for /api/search (q already lower-cased, length >= 2). */
export async function searchContactsForCaller(
  db: admin.firestore.Firestore,
  uid: string,
  rawRole: unknown,
  q: string,
  requestedOrgId?: unknown,
): Promise<Record<string, any>[]> {
  const { contacts } = await contactsForCaller(db, uid, rawRole, requestedOrgId);
  const has = (v: unknown) => typeof v === 'string' && v.toLowerCase().includes(q);
  return contacts
    .filter((c) => !isArchivedContact(c))
    .filter((c) => has(c.name) || has(c.email) || has(c.company))
    .map((c) => ({ ...c, type: 'contact' }));
}

// ── list-unclaimed-subs ────────────────────────────────────────────────────

const SUB_ROLES = new Set(['sub', 'subcontractor', 'vendor']);

/** Minimal fields a self-claim candidate row carries (allowlist). */
export const UNCLAIMED_SUB_FIELDS = ['name', 'company', 'email', 'role', 'type', 'trade', 'trades'] as const;

function isUnlinkedSub(data: Record<string, any>): boolean {
  if (data.linkedUserId) return false;
  if (!isUsableContact(data)) return false; // wave17 archived/blacklisted never claimable
  const role = String(data.role || '').toLowerCase().trim();
  const type = String(data.type || '').toLowerCase().trim();
  return SUB_ROLES.has(role) || SUB_ROLES.has(type);
}

function minimalUnclaimed(id: string, data: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { id };
  for (const f of UNCLAIMED_SUB_FIELDS) if (data[f] !== undefined) out[f] = data[f];
  return out;
}

export interface UnclaimedCaller {
  uid: string;
  role: unknown;
  /** Token email + verification flag (req.user from authMiddleware). */
  email?: unknown;
  emailVerified?: unknown;
}

export type UnclaimedResult =
  | { ok: true; contacts: Record<string, any>[] }
  | { ok: false; status: number; error: string };

/**
 * GC/admin: the legacy bulk list (unchanged). Anyone else: the caller must
 * supply `requestedEmail`, it must equal their VERIFIED token email
 * (case-insensitive), and only unlinked sub-type contacts with exactly that
 * email come back, stripped to UNCLAIMED_SUB_FIELDS.
 */
export async function listUnclaimedSubsForCaller(
  db: admin.firestore.Firestore,
  caller: UnclaimedCaller,
  requestedEmail: unknown,
  requestedOrgId?: unknown,
): Promise<UnclaimedResult> {
  if (GC_ROLES.has(normalizeRole(caller.role))) {
    const snap = await db.collection('contacts').limit(2000).get();
    const orgId = await safeCallerOrg(db, caller.uid, requestedOrgId);
    if (orgId === 'deny') return { ok: false, status: 403, error: 'Select an organization' };
    const out: Record<string, any>[] = [];
    snap.docs.forEach((d) => {
      const data = d.data() || {};
      if (isUnlinkedSub(data)) out.push({ id: d.id, ...data });
    });
    return { ok: true, contacts: filterDocsForOrg(out, orgId) };
  }

  const tokenEmail = typeof caller.email === 'string' ? caller.email.trim().toLowerCase() : '';
  const wanted = typeof requestedEmail === 'string' ? requestedEmail.trim().toLowerCase() : '';
  if (!wanted) return { ok: false, status: 400, error: 'email required' };
  if (caller.emailVerified !== true || !tokenEmail) {
    return { ok: false, status: 403, error: 'A verified sign-in email is required' };
  }
  if (wanted !== tokenEmail) {
    return { ok: false, status: 403, error: 'email must match your verified sign-in email' };
  }

  const snap = await db.collection('contacts').where('email', '==', tokenEmail).limit(10).get();
  const out: Record<string, any>[] = [];
  snap.docs.forEach((d) => {
    const data = d.data() || {};
    const stored = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
    if (stored === tokenEmail && isUnlinkedSub(data)) out.push(minimalUnclaimed(d.id, data));
  });
  return { ok: true, contacts: out };
}

// ── list-mine (P0 round 4, Blocker B) ─────────────────────────────────────

/**
 * Fields a list-mine row carries (allowlist). Enough for a "this is you"
 * claim/confirm UI — never notes, taxId, phone, compliance, pricing, or the
 * linkage internals beyond the derived `linkedToYou` flag.
 */
export const MINE_CONTACT_FIELDS = ['name', 'company', 'email', 'role', 'type', 'trade', 'trades'] as const;

export interface MineCaller {
  uid: unknown;
  email?: unknown;
  emailVerified?: unknown;
}

function minimalMine(id: string, data: Record<string, any>, uid: string): Record<string, any> {
  const out: Record<string, any> = { id };
  for (const f of MINE_CONTACT_FIELDS) if (data[f] !== undefined) out[f] = data[f];
  out.linkedToYou = data.linkedUserId === uid;
  return out;
}

/**
 * The caller's own contact card(s):
 *   - linkedUserId == uid → always;
 *   - email / additionalEmails == token email → ONLY when the token email is
 *     verified, and ONLY when the contact is unlinked or linked to the
 *     caller (a contact linked to a DIFFERENT uid is never returned, even on
 *     an exact verified-email match).
 * Rows are the MINE_CONTACT_FIELDS DTO.
 */
export async function listMineForCaller(
  db: admin.firestore.Firestore,
  caller: MineCaller,
): Promise<Record<string, any>[]> {
  const uid = typeof caller.uid === 'string' ? caller.uid : '';
  if (!uid) return [];
  const out = new Map<string, Record<string, any>>();

  const byLink = await db.collection('contacts').where('linkedUserId', '==', uid).limit(50).get();
  byLink.docs.forEach((d) => { const data = d.data() || {}; if (isUsableContact(data)) out.set(d.id, minimalMine(d.id, data, uid)); });

  const email = typeof caller.email === 'string' ? caller.email.trim().toLowerCase() : '';
  if (!email || caller.emailVerified !== true) return Array.from(out.values());

  const admitEmailMatch = (id: string, data: Record<string, any>) => {
    if (!isUsableContact(data)) return; // wave17 archived/blacklisted
    const linked = typeof data.linkedUserId === 'string' ? data.linkedUserId : '';
    if (linked && linked !== uid) return; // never someone else's card
    out.set(id, minimalMine(id, data, uid));
  };
  const byEmail = await db.collection('contacts').where('email', '==', email).limit(50).get();
  byEmail.docs.forEach((d) => admitEmailMatch(d.id, d.data() || {}));
  try {
    const byExtra = await db.collection('contacts').where('additionalEmails', 'array-contains', email).limit(50).get();
    byExtra.docs.forEach((d) => admitEmailMatch(d.id, d.data() || {}));
  } catch { /* index may not exist — ignore */ }
  return Array.from(out.values());
}

// ── preferred vendors by selection category (wave 7 designer facet) ─────
// Designer cannot read contacts directly (isGC read rule) and is 403 on
// GET /api/contacts, so RequestBidUpdate's vendor picker was always empty
// for a designer. Category-scoped DTO only; blacklisted excluded.
export async function preferredVendorsForCaller(
  db: admin.firestore.Firestore, uid: string, rawRole: unknown, category: unknown, requestedOrgId?: unknown,
): Promise<{ ok: true; vendors: Record<string, any>[] } | { ok: false; status: number; error: string }> {
  const role = normalizeRole(rawRole);
  if (!GC_ROLES.has(role) && role !== 'designer') {
    return { ok: false, status: 403, error: 'Insufficient permissions' };
  }
  const cat = typeof category === 'string' ? category.trim() : '';
  if (!cat || cat.length > 200) return { ok: false, status: 400, error: 'category required' };
  const snap = await db.collection('contacts')
    .where('preferredCategories', 'array-contains', cat).limit(200).get();
  let rows = snap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) })) as Record<string, any>[];
  const orgId = await safeCallerOrg(db, uid, requestedOrgId);
  if (orgId === 'deny') return { ok: false, status: 403, error: 'Select an organization' };
  rows = filterDocsForOrg(rows, orgId);
  const vendors = rows
    .filter((r) => isUsableContact(r) && isSubOrVendorContact(r))
    .map((r) => ({
      id: r.id,
      name: r.name || [r.firstName, r.lastName].filter(Boolean).join(' ') || r.company || 'Unnamed',
      email: typeof r.email === 'string' ? r.email : undefined,
      phone: typeof r.phone === 'string' ? r.phone : undefined,
      trade: r.trade || (Array.isArray(r.trades) ? r.trades[0] : undefined),
      preferredCategories: Array.isArray(r.preferredCategories) ? r.preferredCategories : [],
    }));
  return { ok: true, vendors };
}
function isSubOrVendorContact(data: Record<string, any>): boolean {
  const role = String(data.role || '').toLowerCase().trim();
  const type = String(data.type || '').toLowerCase().trim();
  return SUB_ROLES.has(role) || SUB_ROLES.has(type);
}
