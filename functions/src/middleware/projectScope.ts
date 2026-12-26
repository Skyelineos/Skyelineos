// Route-level project scoping (P0 isolation round 2, Dec 14 2026).
//
// The Admin SDK bypasses firestore.rules / storage.rules, so every Express
// route that reads or writes with it must enforce the SAME role + project
// scoping the rules enforce for a direct client read. ChatGPT's HOLD review
// of the first isolation round found routes that (a) passed
// requireProjectAccess but then returned rows the caller's ROLE may not see
// (a sub reading every task, a homeowner reading purchase orders), (b) were
// company-wide for any staff role (PM reading every project/task/document),
// and (c) read an arbitrary caller-supplied Storage path. The helpers here
// are the single vocabulary those routes use:
//
//   accessibleProjectIds()   — 'all' for admin/gc; otherwise the ids of the
//                              projects the caller belongs to (same
//                              membership test as requireProjectAccess)
//   filterTasksForRole()     — mirrors the `tasks` read rule
//   filterSelectionsForRole()— mirrors projects/{id}/selections read
//   filterPurchaseOrdersForRole() — mirrors the `purchaseOrders` read rule
//   splitProjectUpdate()     — the PM field allowlist for PATCH
//                              /api/projects/:id (mirrors the projects
//                              update rule in firestore.rules)
//   checkStoragePath()       — path-prefix + project-ownership guard for
//                              routes that read a caller-supplied
//                              storagePath with the Admin SDK
//
// Keep these in lockstep with firestore.rules / storage.rules: when a rule
// changes, change the matching helper in the same commit.

import type { Response, NextFunction } from 'express';
import * as admin from 'firebase-admin';
import { normalizeRole } from './rbac';
import {
  callerCanAccessProject,
  clientLinkedContactIds,
} from './requireProjectAccess';
import { activeMemberships, callerStaffOrgOk } from '../lib/tenantAuth';

export const GC_ROLES = new Set(['admin', 'gc']);

export function isGcOrAdmin(rawRole: unknown): boolean {
  return GC_ROLES.has(normalizeRole(rawRole));
}

// ── Accessible projects ─────────────────────────────────────────────────────

/**
 * Every project the caller may access, as a list of ids — or 'all' for
 * admin/gc. Uses targeted queries (never a whole-collection scan for a
 * non-GC caller) and then re-verifies each hit with callerCanAccessProject
 * so the result can never be wider than requireProjectAccess.
 */
export async function accessibleProjectIds(
  db: admin.firestore.Firestore,
  uid: string,
  rawRole: unknown,
): Promise<'all' | string[]> {
  const role = normalizeRole(rawRole);
  if (GC_ROLES.has(role)) return 'all';
  if (!uid) return [];

  const candidates = new Map<string, any>();
  const collect = async (q: admin.firestore.Query) => {
    try {
      const snap = await q.get();
      snap.docs.forEach((d) => candidates.set(d.id, d.data() || {}));
    } catch (err: any) {
      console.warn('[accessibleProjectIds] query failed:', err?.message || err);
    }
  };
  const projects = db.collection('projects');

  let linkedIds: string[] | undefined;
  if (role === 'projectManager' || role === 'sub' || role === 'designer') {
    await collect(projects.where('assignedUserIds', 'array-contains', uid));
    if (role === 'designer') {
      await collect(projects.where('assignedDesignerId', '==', uid));
    }
  } else if (role === 'client') {
    linkedIds = await clientLinkedContactIds(db, uid);
    await collect(projects.where('clientUid', '==', uid));
    await collect(projects.where('clientUserId', '==', uid));
    await collect(projects.where('clientId', '==', uid));
    for (const cid of linkedIds) {
      await collect(projects.where('clientId', '==', cid));
      await collect(projects.where('clientContactId', '==', cid));
      await collect(projects.where('clientIds', 'array-contains', cid));
    }
  } else {
    return [];
  }

  // Builder2: load staff memberships once for the candidate loop
  // (client/sub explicit grants are not org-gated).
  const membershipOrgIds = (role === 'projectManager' || role === 'designer')
    ? (await activeMemberships(db as any, uid)).map((m) => m.orgId)
    : undefined;
  const out: string[] = [];
  for (const [id, data] of candidates.entries()) {
    if (await callerCanAccessProject(db, uid, role, data, linkedIds, { membershipOrgIds })) out.push(id);
  }
  return out.sort();
}

/** Fetch project docs by id (missing ids are skipped). P0-4. */
export async function projectsByIds(
  db: admin.firestore.Firestore,
  ids: string[],
): Promise<Array<{ id: string; [k: string]: any }>> {
  if (!ids.length) return [];
  const snaps = await db.getAll(...ids.map((id) => db.collection('projects').doc(id)));
  return snaps.filter((s) => s.exists).map((s) => ({ id: s.id, ...(s.data() || {}) }));
}

export type ProjectWriteDecision =
  | { ok: true; projectId: string }
  | { ok: false; status: number; error: string };

/**
 * P0-4: staff write keyed by a BODY projectId (POST /api/tasks). Mirrors
 * `allow create: if isProjectScopedStaff(request.resource.data.get('projectId', ''))`:
 *   admin/gc       → allowed (projectId optional, as in the rules)
 *   projectManager → projectId REQUIRED and the PM must be assigned to it
 *   anyone else    → 403
 */
export async function checkStaffProjectWrite(
  db: admin.firestore.Firestore,
  uid: string,
  rawRole: unknown,
  rawProjectId: unknown,
): Promise<ProjectWriteDecision> {
  const role = normalizeRole(rawRole);
  const pid = rawProjectId == null ? '' : String(rawProjectId).trim();
  if (GC_ROLES.has(role)) {
    // Builder2: GC write authority is org-bound when a project is named.
    if (pid) {
      const snap = await db.collection('projects').doc(pid).get();
      if (snap.exists && !(await callerStaffOrgOk(db as any, uid, (snap.data() as any)?.orgId, {
        denyLegacyCallerStampedOther: true,
      }))) {
        return { ok: false, status: 403, error: 'Project belongs to another organization' };
      }
    }
    return { ok: true, projectId: pid };
  }
  if (role !== 'projectManager') return { ok: false, status: 403, error: 'Insufficient permissions' };
  if (!pid) return { ok: false, status: 400, error: 'projectId required' };
  const snap = await db.collection('projects').doc(pid).get();
  if (!snap.exists) return { ok: false, status: 404, error: 'Project not found' };
  if (!(await callerCanAccessProject(db, uid, role, snap.data() || {}))) {
    return { ok: false, status: 403, error: 'Not assigned to this project' };
  }
  return { ok: true, projectId: pid };
}

/** Query `collection where projectId == pid` for each id and merge. */
export async function docsForProjects(
  db: admin.firestore.Firestore,
  collection: string,
  projectIds: string[],
  extra?: (q: admin.firestore.Query) => admin.firestore.Query,
): Promise<Array<{ id: string; [k: string]: any }>> {
  const out = new Map<string, any>();
  for (const pid of projectIds) {
    let q: admin.firestore.Query = db.collection(collection).where('projectId', '==', pid);
    if (extra) q = extra(q);
    const snap = await q.get();
    snap.docs.forEach((d) => out.set(d.id, { id: d.id, ...d.data() }));
  }
  return Array.from(out.values());
}

// ── Row filters (mirror firestore.rules read predicates) ───────────────────

/**
 * `tasks` read rule, applied AFTER requireProjectAccess proved the caller
 * belongs to the task's project:
 *   admin/gc/PM (project staff) and an assigned designer → every task
 *   client → only tasks with visibleToClient == true
 *   sub    → only tasks whose assignedSubId is their uid
 */
export function filterTasksForRole<T extends Record<string, any>>(
  rawRole: unknown,
  uid: string,
  tasks: T[],
): T[] {
  const role = normalizeRole(rawRole);
  if (GC_ROLES.has(role) || role === 'projectManager' || role === 'designer') return tasks;
  if (role === 'client') return tasks.filter((t) => t?.visibleToClient === true);
  if (role === 'sub') return tasks.filter((t) => t?.assignedSubId && String(t.assignedSubId) === uid);
  return [];
}

/**
 * projects/{id}/selections read rule: staff, assigned designer and the
 * owning client read all; an assigned sub reads only selections promoted
 * into the SSOT (inSsot == true).
 */
export function filterSelectionsForRole<T extends Record<string, any>>(
  rawRole: unknown,
  rows: T[],
): T[] {
  const role = normalizeRole(rawRole);
  if (GC_ROLES.has(role) || role === 'projectManager' || role === 'designer' || role === 'client') {
    return rows;
  }
  if (role === 'sub') return rows.filter((r) => r?.inSsot === true);
  return [];
}

/** True when the PO names this uid as its vendor/sub (the intended signer). */
export function isPoSigner(po: Record<string, any>, uid: string): boolean {
  if (!uid || !po) return false;
  return [po.subId, po.subUserId, po.vendorId, po.vendorUid]
    .filter((v) => v != null && v !== '')
    .map(String)
    .includes(uid);
}

/**
 * `purchaseOrders` read rule: project staff (admin/gc anywhere, PM on an
 * assigned project — requireProjectAccess has already proved that) read
 * every PO; a sub reads only POs where they are the vendor. Clients and
 * designers have no PO access (null → caller should 403).
 */
export function filterPurchaseOrdersForRole<T extends Record<string, any>>(
  rawRole: unknown,
  uid: string,
  rows: T[],
): T[] | null {
  const role = normalizeRole(rawRole);
  if (GC_ROLES.has(role) || role === 'projectManager') return rows;
  if (role === 'sub') return rows.filter((po) => isPoSigner(po, uid));
  return null;
}

// ── PATCH /api/projects/:id field allowlist (P0-1) ─────────────────────────

/**
 * Fields an assigned PM may change on the project ROOT doc. Everything
 * else — membership (assignedUserIds, assignedDesignerId, team, PM
 * assignments), client linkage, designer of record, ownership, and every
 * financial field — is GC/admin only. MUST match PM_PROJECT_FIELDS in
 * firestore.rules (projects/{projectId} update rule); the test
 * functions/src/__tests__/p0Routes.test.ts pins the parity.
 *
 * Derived from the PM-reachable write sites in client/src (Dec 14 2026
 * survey): ProjectOverview phase advance (status), the jobsite card
 * (buildLocation + address fields), WorkingEditProjectForm's operational
 * fields, ScheduleSignoffBanner (scheduleSignedOff*), publishSchedule
 * (estimatedSchedule*), the bid-set gate (bidSetApproval*), and
 * ProjectDesigner (designStatus). Deliberately EXCLUDED (GC/admin only):
 *   membership  — assignedUserIds, team, assignedProjectManager,
 *                 projectManagerId/Name, assignedDesignerId/Name
 *   client      — clientId/clientIds/clients/clientUid/clientContactId,
 *                 clientName/Email/Phone, salesClientId
 *   designer    — designerChoice, designerContactId/Name/Email/Company
 *   financial   — estimatedBudget, actualCost, budget, contractAmount,
 *                 contractValue, allowances, finishTier, milestones,
 *                 budgetMode
 *   ownership   — createdBy, createdAt, id
 */
export const PM_PROJECT_UPDATE_FIELDS: readonly string[] = [
  'name',
  'description',
  'notes',
  'status',
  'projectType',
  'address',
  'city',
  'state',
  'zip',
  'buildLocation',
  'squareFootage',
  'startDate',
  'targetCompletion',
  'progress',
  'currentPhase',
  'scopeStatement',
  'specialConsiderations',
  'plansDocIds',
  'scheduleTemplateId',
  'scheduleSignedOff',
  'scheduleSignedOffAt',
  'scheduleSignedOffBy',
  'estimatedSchedule',
  'estimatedScheduleStartDate',
  'estimatedScheduleSource',
  'estimatedSchedulePublishedAt',
  'estimatedSchedulePublishedSignature',
  'bidSetApproval',
  'bidSetApprovedAt',
  'designStatus',
  'setupStep',
  'updatedAt',
  'updatedBy',
];

/** Server-managed keys nobody may set through the generic PATCH. */
const NEVER_PATCHABLE = new Set(['id', 'createdAt', 'createdBy', 'orgId']);

export interface ProjectUpdateSplit {
  allowed: Record<string, unknown>;
  rejected: string[];
}

/**
 * Split a PATCH body into the keys this role may write and the keys it
 * may not. admin/gc: everything except NEVER_PATCHABLE. projectManager:
 * PM_PROJECT_UPDATE_FIELDS only. Anyone else: nothing.
 */
export function splitProjectUpdate(rawRole: unknown, body: unknown): ProjectUpdateSplit {
  const role = normalizeRole(rawRole);
  const src = body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
  const allowed: Record<string, unknown> = {};
  const rejected: string[] = [];
  const pmSet = new Set(PM_PROJECT_UPDATE_FIELDS);
  for (const [k, v] of Object.entries(src)) {
    if (NEVER_PATCHABLE.has(k)) { rejected.push(k); continue; }
    if (GC_ROLES.has(role)) { allowed[k] = v; continue; }
    if (role === 'projectManager' && pmSet.has(k)) { allowed[k] = v; continue; }
    rejected.push(k);
  }
  return { allowed, rejected };
}

/**
 * Keys in `rejected` whose value would actually CHANGE the stored project.
 * Mirrors the rules' diff().affectedKeys() semantics: the project edit form
 * echoes the whole doc back, so an unchanged echo of a GC-only field is not
 * an escalation attempt and is dropped silently; a real change is a 403.
 * NEVER_PATCHABLE keys are always dropped (server-managed), never a 403.
 */
export function changedRejectedProjectFields(
  rejected: string[],
  body: Record<string, unknown>,
  current: Record<string, unknown>,
): string[] {
  return rejected.filter(
    (k) => !NEVER_PATCHABLE.has(k) && !sameValue(body[k], current[k]),
  );
}

// ── Contact edits (P0-4: PATCH /api/contacts/:id) ──────────────────────────

/**
 * Identity / linkage / compliance fields a PM may not CHANGE on a contact
 * (an unchanged echo of the current value is tolerated, because the
 * contact editor sends the whole form). These drive portal identity
 * (linkedUserId is the bid-ownership proof), role resolution on first
 * sign-in, and the award compliance gate.
 */
export const CONTACT_PROTECTED_FIELDS = [
  'linkedUserId',
  'linkedVia',
  'linkedAt',
  'claimedBy',
  'role',
  'type',
  'email',
  'additionalEmails',
  'compliance',
  'portalAccess',
  'portalRole',
  'associatedProjects',
  'projectIds',
  // Wave17: archive/blacklist/status are GC/admin-only (do-not-use flags).
  'isActive',
  'active',
  'archived',
  'blacklisted',
  'blacklistReason',
  'blacklistedAt',
  'blacklistedBy',
  'status',
] as const;

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** Protected keys the body would CHANGE relative to the stored contact. */
export function changedProtectedContactFields(
  body: Record<string, unknown>,
  current: Record<string, unknown>,
): string[] {
  return CONTACT_PROTECTED_FIELDS.filter(
    (k) => Object.prototype.hasOwnProperty.call(body, k) && !sameValue(body[k], current[k]),
  );
}

// ── Storage path guard (P0-5) ──────────────────────────────────────────────

/**
 * Normalize a caller-supplied Storage object path. Rejects absolute paths,
 * URLs, backslashes, NULs, empty / '.' / '..' segments — anything that is
 * not a plain relative object name.
 */
export function normalizeStoragePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const p = raw.trim();
  if (!p || p.length > 1024) return null;
  if (p.startsWith('/') || p.includes('\\') || p.includes('\0')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(p)) return null; // gs://, https:, etc.
  const segs = p.split('/');
  if (segs.some((s) => s === '' || s === '.' || s === '..')) return null;
  return p;
}

/** Mirrors storage.rules sensitiveProjectFolder(). */
export const SENSITIVE_PROJECT_FOLDERS = new Set([
  'bid-packages', 'bid-submissions', 'bid-compare', 'estimate-imports',
  'estimates', 'lumberTakeoffs', 'compliance', 'sub-invoices',
]);

export type StoragePathPolicy =
  /** /api/analyze-bill — Bills page (GC/admin): bills/{YYYY-MM}/{file}. */
  | 'bill'
  /** /api/content/analyze-media + Instagram publish — content/** (GC/admin)
   *  or a non-sensitive project folder the caller is project staff on. */
  | 'contentMedia'
  /** /api/expenses/capture — expenses/{projectId}/** or
   *  projects/{projectId}/** of the (already access-checked) project. */
  | 'expenseReceipt'
  /** /api/extract-estimate — GC/admin, projects/{pid}/estimate-imports/** only. */
  | 'estimateImport';

export type StoragePathDecision =
  | { ok: true; path: string; projectId?: string }
  | { ok: false; status: number; error: string };

/**
 * Decide whether `uid`/`role` may have the server read `rawPath` for the
 * given purpose. `projectId` (expenseReceipt only) is the project the
 * route already verified with requireProjectAccess — the path must live
 * under THAT project.
 */
export async function checkStoragePath(
  db: admin.firestore.Firestore,
  uid: string,
  rawRole: unknown,
  rawPath: unknown,
  policy: StoragePathPolicy,
  projectId?: string,
): Promise<StoragePathDecision> {
  const path = normalizeStoragePath(rawPath);
  if (!path) return { ok: false, status: 400, error: 'Invalid storagePath' };
  const role = normalizeRole(rawRole);
  const segs = path.split('/');

  if (policy === 'bill') {
    if (!GC_ROLES.has(role)) return { ok: false, status: 403, error: 'Insufficient permissions' };
    if (segs[0] !== 'bills' || segs.length < 2) {
      return { ok: false, status: 403, error: 'storagePath must live under bills/' };
    }
    return { ok: true, path };
  }

  if (policy === 'estimateImport') {
    if (!GC_ROLES.has(role)) return { ok: false, status: 403, error: 'Insufficient permissions' };
    if (!(segs[0] === 'projects' && segs.length >= 4 && segs[2] === 'estimate-imports')) {
      return { ok: false, status: 403, error: 'storagePath must live under projects/{projectId}/estimate-imports/' };
    }
    return { ok: true, path, projectId: segs[1] };
  }

  if (policy === 'expenseReceipt') {
    const pid = String(projectId || '');
    if (!pid) return { ok: false, status: 400, error: 'projectId required' };
    const underExpenses = segs[0] === 'expenses' && segs[1] === pid && segs.length >= 3;
    const underProject = segs[0] === 'projects' && segs[1] === pid && segs.length >= 4
      && !SENSITIVE_PROJECT_FOLDERS.has(segs[2]);
    if (!underExpenses && !underProject) {
      return {
        ok: false,
        status: 403,
        error: 'storagePath must live under expenses/{projectId}/ or projects/{projectId}/ for this project',
      };
    }
    return { ok: true, path, projectId: pid };
  }

  // contentMedia
  if (GC_ROLES.has(role)) {
    if (segs[0] === 'content' && segs.length >= 2) return { ok: true, path };
  }
  const projectScoped =
    (segs[0] === 'projects' && segs.length >= 4 && !SENSITIVE_PROJECT_FOLDERS.has(segs[2]))
    || (segs[0] === 'site-logs' && segs.length >= 3);
  if (!projectScoped) {
    return { ok: false, status: 403, error: 'storagePath is outside the allowed prefixes' };
  }
  if (!GC_ROLES.has(role) && role !== 'projectManager') {
    return { ok: false, status: 403, error: 'Insufficient permissions' };
  }
  const pid = segs[1];
  const snap = await db.collection('projects').doc(pid).get();
  if (!snap.exists) return { ok: false, status: 404, error: 'Project not found' };
  if (!(await callerCanAccessProject(db, uid, role, snap.data() || {}))) {
    return { ok: false, status: 403, error: 'Not assigned to this project' };
  }
  return { ok: true, path, projectId: pid };
}

/**
 * Express middleware wrapper around checkStoragePath. Reads
 * req.body[field]; when `optional` and the field is absent, passes
 * through (e.g. expense capture with an inline base64 image). On success
 * stashes the normalized path on req.authorizedStoragePath.
 */
export function requireAuthorizedStoragePath(
  policy: StoragePathPolicy,
  opts: { field?: string; optional?: boolean } = {},
) {
  const field = opts.field || 'storagePath';
  return async (req: any, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user || !req.user.uid) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }
    const raw = req.body ? req.body[field] : undefined;
    if (raw == null || raw === '') {
      if (opts.optional) { next(); return; }
      res.status(400).json({ error: `${field} required` });
      return;
    }
    try {
      const decision = await checkStoragePath(
        admin.firestore(),
        req.user.uid,
        req.userProfile?.role,
        raw,
        policy,
        policy === 'expenseReceipt' ? String(req.projectId || req.body?.projectId || '') : undefined,
      );
      if (!decision.ok) {
        const denied = decision as { status: number; error: string };
        res.status(denied.status).json({ error: denied.error });
        return;
      }
      req.authorizedStoragePath = decision.path;
      next();
    } catch (err: any) {
      console.error('[requireAuthorizedStoragePath] error:', err);
      res.status(500).json({ error: 'Failed to verify storagePath' });
    }
  };
}
