// Per-project ownership / membership check.
//
// Closes the IDOR gap called out in the 2026-07-05 security audit §5: any
// authenticated caller could read/write any project's data because the /api
// authMiddleware gate only verified "has a valid Firebase ID token", never
// "has any relationship to :projectId".
//
// This middleware runs AFTER authMiddleware (which populates req.user +
// req.userProfile from a verified Bearer token) and BEFORE the route handler.
// It resolves the target project from URL params / body / query, then applies
// the same membership rules that firestore.rules enforces for direct
// Firestore reads:
//
//   admin | gc                 → bypass  (isGCOnly() in the rules)
//   projectManager             → must be in projects.assignedUserIds
//   client                     → must own via clientUid / clientId / clientIds
//                                (through contact linkedUserId — same as
//                                 firestore.rules `clientOwns()`)
//   sub | designer             → must be in projects.assignedUserIds
//                                OR the designer of record (assignedDesignerId)
//
// On success:
//   - `req.project`     = { id, data }  — cached for the handler to reuse
//   - `req.projectRole` = 'admin' | 'gc' | ... (normalized)
//   - `req.projectId`   = resolved projectId string
//
// On failure:
//   - 400 if no projectId can be resolved
//   - 404 if the project doc doesn't exist
//   - 403 if the caller has no relationship to the project

import type { Response, NextFunction } from 'express';
import * as admin from 'firebase-admin';
import { FieldPath } from 'firebase-admin/firestore';
import { normalizeRole } from './rbac';
import { callerStaffOrgOk, requestedOrgIdFromReq, TenantAuthError } from '../lib/tenantAuth';

// Roles that bypass per-project checks — same as firestore.rules `isGCOnly()`.
// Note: projectManager is NOT here. Even though PM is "GC's delegate" for
// project-operational work, the audit finding is that PMs on Project A must
// not be able to read Project B — the PM check re-uses assignedUserIds.
const BYPASS_ROLES = new Set(['admin', 'gc']);

// Roles that map to the assignedUserIds membership check.
const ASSIGNED_UID_ROLES = new Set(['projectManager', 'sub', 'designer']);

// Builder2 proof: staff authority (global role) is org-bound. Client/sub
// explicit grants (ownership/assignment) are not — a shared sub or client
// legitimately spans orgs. See staffOrgAccessOk in lib/tenantAuth.
const STAFF_ORG_ROLES = new Set(['admin', 'gc', 'projectManager', 'designer']);

function parseIdList(raw: any): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter(Boolean).map(String);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter(Boolean).map(String);
    } catch {
      /* not JSON — treat as comma-separated fallback */
    }
    return raw.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

/**
 * Resolve every contact id linked to a client uid, so we can compare it to
 * the project's clientId / clientIds fields. Same shape as
 * firestore.rules `clientLinkedContactId()`, except we look up ALL contacts
 * that point back to this uid instead of a single one.
 */
export async function clientLinkedContactIds(
  db: admin.firestore.Firestore,
  uid: string,
): Promise<string[]> {
  const out = new Set<string>();
  // 1) users/{uid}.linkedContactId (fast path, matches firestore.rules).
  try {
    const userDoc = await db.collection('users').doc(uid).get();
    const linked = userDoc.exists ? (userDoc.data() as any)?.linkedContactId : null;
    if (linked) out.add(String(linked));
  } catch {
    /* ignore */
  }
  // 2) Any contact whose linkedUserId points back to this uid. Handles the
  //    case where a user was linked to multiple contact records (e.g. one
  //    per project) — indexed by linkedUserId in firestore.
  try {
    const snap = await db
      .collection('contacts')
      .where('linkedUserId', '==', uid)
      .limit(50)
      .get();
    snap.docs.forEach((d) => out.add(d.id));
  } catch {
    /* index missing — safe to skip, users/{uid}.linkedContactId is the SSOT */
  }
  return Array.from(out);
}

/** True if the client-side of the project matches this uid or a linked contact. */
export function clientOwnsProject(
  projectData: any,
  uid: string,
  linkedContactIds: string[],
): boolean {
  // Direct uid mapping (rare — some projects mirror the auth uid directly).
  if (projectData.clientUid && String(projectData.clientUid) === uid) return true;
  if (projectData.clientUserId && String(projectData.clientUserId) === uid) return true;
  if (projectData.clientId && String(projectData.clientId) === uid) return true;

  const contactSet = new Set(linkedContactIds);
  if (contactSet.size === 0) return false;

  if (projectData.clientId && contactSet.has(String(projectData.clientId))) return true;
  if (
    projectData.clientContactId &&
    contactSet.has(String(projectData.clientContactId))
  ) {
    return true;
  }
  const idList = parseIdList(projectData.clientIds);
  for (const cid of idList) {
    if (contactSet.has(cid)) return true;
  }
  return false;
}

/**
 * Extract the projectId from URL params / body / query. Route mounts vary
 * (`/:id`, `/:projectId`, `/:pid`) so we accept all common names. Returns
 * empty string when nothing matches — the caller decides how to 4xx.
 */
export function extractProjectId(req: any): string {
  const p = req.params || {};
  const b = req.body || {};
  const q = req.query || {};
  const raw =
    p.projectId ||
    p.id ||
    p.pid ||
    b.projectId ||
    q.projectId ||
    '';
  return String(raw || '').trim();
}

/**
 * Pure-ish membership check shared by requireProjectAccess and the
 * route-level scoping helpers (middleware/projectScope.ts). Same rules as
 * the middleware below: admin/gc any project; PM/sub/designer only when on
 * assignedUserIds (designer also via assignedDesignerId); client only when
 * they own the project (uid or a linked contact id). Any other role: no.
 * `linkedContactIds` may be passed in to avoid re-reading them per project.
 */
export async function callerCanAccessProject(
  db: admin.firestore.Firestore,
  uid: string,
  rawRole: unknown,
  projectData: any,
  linkedContactIds?: string[],
  opts: { requestedOrgId?: unknown; membershipOrgIds?: string[] } = {},
): Promise<boolean> {
  const role = normalizeRole(rawRole);
  if (!uid || !projectData) return false;
  // Org gate first for staff: a Builder-2 GC/PM/designer must never reach
  // a Skyeline (legacy) project by direct ID, and vice versa. Legacy
  // dual-read preserved inside staffOrgAccessOk.
  if (STAFF_ORG_ROLES.has(role)) {
    const orgOk = await callerStaffOrgOk(db as any, uid, projectData.orgId, {
      requestedOrgId: opts.requestedOrgId,
      membershipOrgIds: opts.membershipOrgIds,
      denyLegacyCallerStampedOther: BYPASS_ROLES.has(role),
    });
    if (!orgOk) return false;
  }
  if (BYPASS_ROLES.has(role)) return true;
  if (role === 'client') {
    const ids = linkedContactIds ?? (await clientLinkedContactIds(db, uid));
    return clientOwnsProject(projectData, uid, ids);
  }
  if (ASSIGNED_UID_ROLES.has(role)) {
    const assigned = Array.isArray(projectData.assignedUserIds)
      ? projectData.assignedUserIds.map(String)
      : [];
    if (assigned.includes(uid)) return true;
    return role === 'designer' && projectData.assignedDesignerId === uid;
  }
  return false;
}

/**
 * Express middleware: verify the caller can access the target project.
 * See file header for the exact rules per role.
 */
export async function requireProjectAccess(
  req: any,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (!req.user || !req.user.uid) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  const projectId = extractProjectId(req);
  if (!projectId) {
    res.status(400).json({ error: 'projectId required' });
    return;
  }

  try {
    const db = admin.firestore();
    const projRef = db.collection('projects').doc(projectId);
    const projSnap = await projRef.get();
    if (!projSnap.exists) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const projectData = (projSnap.data() as any) || {};
    const role = normalizeRole(req.userProfile?.role);
    const uid: string = req.user.uid;

    // Cache the project doc + normalized role for the downstream handler so
    // it doesn't have to re-fetch. Any handler can `req.project.data` and
    // skip its own projects/:id read.
    (req as any).projectId = projectId;
    (req as any).projectRole = role;
    (req as any).project = { id: projSnap.id, data: projectData };

    // Unified check: org gate (staff) + role membership, same predicate
    // as callerCanAccessProject so middleware and helpers cannot drift.
    // A forged/mismatched X-Org-Id selection denies staff access.
    let requestedOrgId: unknown;
    try { requestedOrgId = requestedOrgIdFromReq(req); }
    catch (e) {
      if (e instanceof TenantAuthError) {
        res.status(403).json({ error: e.message });
        return;
      }
      throw e;
    }
    if (await callerCanAccessProject(db, uid, role, projectData, undefined, { requestedOrgId })) {
      next();
      return;
    }
    res.status(403).json({ error: 'No access to this project' });
    return;
  } catch (err: any) {
    console.error('[requireProjectAccess] error:', err);
    res
      .status(500)
      .json({ error: 'Failed to verify project access' });
  }
}

/**
 * Variant that reads the project id from the expense doc first (for routes
 * like PATCH /api/expenses/:expenseId where the project is only reachable via
 * the expense). Falls back to body/query so clients can still hint at the
 * project without a lookup.
 *
 * Usage:
 *   app.patch('/api/expenses/:expenseId', requireExpenseProjectAccess, handler)
 *
 * The wrapped handler still receives req.project + req.projectId, so it can
 * skip its own projects/:id lookup.
 */
export async function requireExpenseProjectAccess(
  req: any,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (!req.user || !req.user.uid) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }
  const expenseId = String(req.params?.expenseId || '').trim();
  const hinted = String(
    req.body?.projectId || req.query?.projectId || '',
  ).trim();

  let projectId = hinted;

  // If no hint, use collectionGroup to find the expense doc (expenses live at
  // projects/{projectId}/expenses/{expenseId}). Cheap because expenseId is
  // unique and Firestore fanout is bounded.
  if (!projectId && expenseId) {
    try {
      const db = admin.firestore();
      const cgSnap = await db
        .collectionGroup('expenses')
        .where(FieldPath.documentId(), '==', expenseId)
        .limit(1)
        .get();
      if (!cgSnap.empty) {
        const parent = cgSnap.docs[0].ref.parent.parent;
        if (parent) projectId = parent.id;
      }
    } catch (err: any) {
      // collectionGroup without an index still works for documentId equality
      // in most cases; log and fall through to the 400 below if it fails.
      console.warn(
        '[requireExpenseProjectAccess] collectionGroup lookup failed:',
        err?.message || err,
      );
    }
  }

  if (!projectId) {
    res
      .status(400)
      .json({ error: 'projectId required (query, body, or resolvable expense)' });
    return;
  }

  // Reuse the main check by hoisting projectId onto the params.
  if (!req.params) req.params = {};
  req.params.projectId = projectId;
  return requireProjectAccess(req, res, next);
}

/**
 * P0-3 (isolation round 2): variant for routes keyed by a purchase order
 * (`/api/purchase-orders/:poId/...`). The project is DERIVED from the PO doc
 * — never trusted from body/query — so a caller with access to project A
 * cannot act on a PO of project B by sending projectId=A. A body/query
 * projectId that disagrees with the PO's own projectId is a 403. A PO
 * without a projectId fails closed (403). On success, req.po = { id, data }
 * plus everything requireProjectAccess sets.
 */
export async function requirePoProjectAccess(
  req: any,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (!req.user || !req.user.uid) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }
  const poId = String(req.params?.poId || '').trim();
  if (!poId) {
    res.status(400).json({ error: 'poId required' });
    return;
  }
  try {
    const snap = await admin.firestore().collection('purchaseOrders').doc(poId).get();
    if (!snap.exists) {
      res.status(404).json({ error: 'Purchase order not found' });
      return;
    }
    const po = (snap.data() as any) || {};
    const projectId = String(po.projectId || '').trim();
    if (!projectId) {
      res.status(403).json({ error: 'Purchase order is not linked to a project' });
      return;
    }
    const hinted = String(req.body?.projectId || req.query?.projectId || '').trim();
    if (hinted && hinted !== projectId) {
      res.status(403).json({ error: 'Purchase order does not belong to this project' });
      return;
    }
    req.po = { id: snap.id, data: po };
    // Pin the derived id where extractProjectId looks FIRST (params.projectId)
    // so a body/query value can never take precedence.
    if (!req.params) req.params = {};
    req.params.projectId = projectId;
    return requireProjectAccess(req, res, next);
  } catch (err: any) {
    console.error('[requirePoProjectAccess] error:', err);
    res.status(500).json({ error: 'Failed to verify purchase order access' });
  }
}
