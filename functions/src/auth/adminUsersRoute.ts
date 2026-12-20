// Admin user-management endpoints.
//
//   GET    /api/admin/users            list (admin/gc)
//   PATCH  /api/admin/users/:uid       profile: fullName/username (admin/gc)
//   PATCH  /api/admin/users/:uid/role  role change (admin only)
//   PATCH  /api/admin/users/:uid/status activate/deactivate (admin only)
//   DELETE /api/admin/users/:uid       delete Auth + Firestore (admin only)
//
// Wave 26-A: the client (EditUserModal/UserManagement) called PATCH
// profile + PATCH status routes that never existed, with a numeric id
// type and a role vocabulary ('accountant', 'subcontractor') the server
// rejects. Profile/status are implemented here; the client now sends
// the uid string and the canonical roles below.
//
// SKY-003 round-9: these handlers verify their own Firebase token, so
// each also enforces the emergency session cutoff itself instead of
// depending on the global /api middleware having run first.
//
// Deactivation mapping is the existing one (authMiddleware
// isDeactivatedProfile / firestore+storage rules roleOf): a profile is
// deactivated when active/isActive is false, archived is true, or
// status is deactivated/disabled/inactive/suspended/archived. Status
// writes set all of those fields consistently so every reader agrees,
// and reactivation clears them all.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import {
  isSessionAfterCutoff,
  isDeactivatedProfile,
  resolveUserProfile,
} from '../middleware/authMiddleware';
import {
  resolveCallerOrgId,
  requestedOrgIdFromReq,
  filterDocsForOrg,
  LEGACY_ORG_ID,
  TenantAuthError,
} from '../lib/tenantAuth';

export const ADMIN_USER_ROLES = [
  'admin', 'gc', 'projectManager', 'client', 'sub', 'designer', 'pending_gc',
] as const;

function permissionsForRole(role: string): string[] {
  // PM is GC's project-operational delegate (docs/decisions.md §D-001).
  // Billing/settings/contract carve-outs live in firestore.rules
  // isGCOnly(), not in this permissions list.
  if (role === 'admin') return ['all'];
  if (role === 'gc' || role === 'projectManager') return ['read', 'write'];
  return ['read'];
}

/** Dual-read org check for one user doc (mirrors contacts/contactScope). */
function userOrgOk(data: Record<string, any>, orgId: string | null): boolean {
  const o = data?.orgId;
  if (o == null || o === '') return !orgId || orgId === LEGACY_ORG_ID;
  return orgId ? o === orgId : o === LEGACY_ORG_ID;
}

interface Caller {
  uid: string;
  role: string;
  orgId: string | null;
}

/**
 * Verify token + cutoff + role + org selection. Sends the error
 * response itself and returns null when the caller may not proceed.
 */
async function requireCaller(
  db: admin.firestore.Firestore,
  req: any,
  res: any,
  allowedRoles: string[],
  forbiddenMessage: string,
): Promise<Caller | null> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({ error: 'No token' });
    return null;
  }
  const decoded = await admin.auth().verifyIdToken(authHeader.substring(7));
  if (!isSessionAfterCutoff(decoded)) {
    res.status(401).json({ error: 'Session expired — please sign in again' });
    return null;
  }
  const profile = await resolveUserProfile(db, decoded);
  if (!allowedRoles.includes(profile.role)) {
    res.status(403).json({ error: forbiddenMessage });
    return null;
  }
  let orgId: string | null;
  try {
    orgId = await resolveCallerOrgId(db as any, decoded.uid, requestedOrgIdFromReq(req));
  } catch (e) {
    if (e instanceof TenantAuthError) {
      res.status(403).json({ error: e.message });
      return null;
    }
    throw e;
  }
  return { uid: decoded.uid, role: profile.role, orgId };
}

/** Load the target user in the caller's org scope; sends 404/403. */
async function loadTarget(
  db: admin.firestore.Firestore,
  res: any,
  caller: Caller,
  uid: string,
): Promise<{ ref: any; data: Record<string, any> } | null> {
  if (!uid || uid.includes('/')) {
    res.status(400).json({ error: 'Invalid user id' });
    return null;
  }
  const ref = db.collection('users').doc(uid);
  const snap = await ref.get();
  if (!snap.exists) {
    res.status(404).json({ error: 'User not found' });
    return null;
  }
  const data = (snap.data() || {}) as Record<string, any>;
  if (!userOrgOk(data, caller.orgId)) {
    // Another org's user: same answer as missing, no existence leak.
    res.status(404).json({ error: 'User not found' });
    return null;
  }
  return { ref, data };
}

/** Active (non-deactivated) admins visible in the caller's org scope. */
async function countActiveAdmins(
  db: admin.firestore.Firestore,
  orgId: string | null,
): Promise<number> {
  const snapshot = await db.collection('users').get();
  const rows = snapshot.docs.map((d: any) => ({ id: d.id, ...(d.data() || {}) }));
  return filterDocsForOrg(rows, orgId).filter(
    (u: any) => u.role === 'admin' && !isDeactivatedProfile(u),
  ).length;
}

function audit(caller: Caller): Record<string, any> {
  return {
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    updatedBy: caller.uid,
  };
}

export function registerAdminUsersRoutes(app: Express, db: admin.firestore.Firestore): void {
  // GET /api/admin/users — list users in the caller's org scope.
  // Per docs/decisions.md §D-001: user management is GC/admin only;
  // projectManager access is assigned-project only and must not
  // enumerate the full users collection.
  app.get('/api/admin/users', async (req: any, res: any) => {
    try {
      const caller = await requireCaller(db, req, res, ['admin', 'gc'], 'Forbidden');
      if (!caller) return;
      const snapshot = await db.collection('users').get();
      const rows = snapshot.docs.map((doc: any) => {
        const data = doc.data() || {};
        return {
          id: doc.id,
          ...data,
          // Client contract: uid string id, derived active flag (legacy
          // docs may carry only active/status/archived), display name.
          fullName: data.fullName || data.name || null,
          username: data.username || null,
          isActive: !isDeactivatedProfile(data),
          createdAt: data.createdAt?.toDate?.()?.toISOString() || null,
          updatedAt: data.updatedAt?.toDate?.()?.toISOString() || null,
        };
      });
      res.json(filterDocsForOrg(rows, caller.orgId));
    } catch (error) {
      console.error('❌ admin/users error:', error);
      res.status(500).json({ error: 'Failed to fetch users' });
    }
  });

  // DELETE /api/admin/users/:uid — delete user from Auth + Firestore
  // (admin only; never yourself, never the last active admin).
  app.delete('/api/admin/users/:uid', async (req: any, res: any) => {
    try {
      const caller = await requireCaller(db, req, res, ['admin'], 'Only admins can delete users');
      if (!caller) return;
      const { uid } = req.params;
      if (uid === caller.uid) {
        return res.status(409).json({ error: 'You cannot delete your own account' });
      }
      const target = await loadTarget(db, res, caller, String(uid || ''));
      if (!target) return;
      if (target.data.role === 'admin' && !isDeactivatedProfile(target.data)
        && (await countActiveAdmins(db, caller.orgId)) <= 1) {
        return res.status(409).json({ error: 'Cannot delete the last active admin' });
      }
      try {
        await admin.auth().deleteUser(uid);
      } catch (e: any) {
        if (e?.code !== 'auth/user-not-found') throw e;
      }
      await target.ref.delete();
      return res.json({ success: true, uid });
    } catch (error) {
      console.error('❌ admin/users delete error:', error);
      return res.status(500).json({ error: 'Failed to delete user' });
    }
  });

  // PATCH /api/admin/users/:uid — profile fields only (fullName,
  // username). Role/status have their own admin-only routes; any other
  // key is rejected so a profile write can never smuggle access changes.
  app.patch('/api/admin/users/:uid', async (req: any, res: any) => {
    try {
      const caller = await requireCaller(
        db, req, res, ['admin', 'gc'], 'Only admins and GC can edit user profiles',
      );
      if (!caller) return;
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? req.body : null;
      if (!body) return res.status(400).json({ error: 'Invalid request body' });
      const keys = Object.keys(body);
      const unknown = keys.filter((k) => k !== 'fullName' && k !== 'username');
      if (unknown.length > 0) {
        return res.status(400).json({
          error: `Only fullName and username can be edited here (use /role and /status for access changes)`,
          fields: unknown,
        });
      }
      if (keys.length === 0) return res.status(400).json({ error: 'Nothing to update' });

      const update: Record<string, any> = {};
      if ('fullName' in body) {
        if (typeof body.fullName !== 'string' || !body.fullName.trim()) {
          return res.status(400).json({ error: 'fullName must be a non-empty string' });
        }
        const fullName = body.fullName.trim();
        if (fullName.length > 120) {
          return res.status(400).json({ error: 'fullName is too long (max 120 characters)' });
        }
        update.fullName = fullName;
        update.name = fullName; // AuthContext/resolveUserProfile read `name`
      }
      if ('username' in body) {
        if (body.username === null || body.username === '') {
          update.username = null;
        } else if (typeof body.username !== 'string'
          || !/^[A-Za-z0-9._-]{2,40}$/.test(body.username.trim())) {
          return res.status(400).json({
            error: 'username must be 2-40 characters: letters, numbers, dot, dash, underscore',
          });
        } else {
          update.username = body.username.trim();
        }
      }

      const target = await loadTarget(db, res, caller, String(req.params.uid || ''));
      if (!target) return;
      // A GC may edit team/client profiles, never an admin's.
      if (caller.role !== 'admin' && target.data.role === 'admin') {
        return res.status(403).json({ error: 'Only admins can edit an admin profile' });
      }
      if (update.username) {
        const clash = await db.collection('users')
          .where('username', '==', update.username).limit(5).get();
        const taken = clash.docs.some(
          (d: any) => d.id !== req.params.uid && userOrgOk(d.data() || {}, caller.orgId),
        );
        if (taken) return res.status(409).json({ error: 'That username is already taken' });
      }
      await target.ref.update({ ...update, ...audit(caller) });
      return res.json({
        success: true,
        uid: req.params.uid,
        fullName: update.fullName ?? target.data.fullName ?? target.data.name ?? null,
        username: 'username' in update ? update.username : (target.data.username ?? null),
      });
    } catch (error) {
      console.error('❌ admin/users profile update error:', error);
      return res.status(500).json({ error: 'Failed to update user' });
    }
  });

  // PATCH /api/admin/users/:uid/role — update a user's role (approve
  // pending_gc → gc, etc.). Admin only; no self-demotion; the last
  // active admin cannot be demoted.
  app.patch('/api/admin/users/:uid/role', async (req: any, res: any) => {
    try {
      const caller = await requireCaller(db, req, res, ['admin'], 'Only admins can change roles');
      if (!caller) return;
      const { uid } = req.params;
      const { role } = req.body || {};
      if (!(ADMIN_USER_ROLES as readonly string[]).includes(role)) {
        return res.status(400).json({ error: 'Invalid role' });
      }
      const target = await loadTarget(db, res, caller, String(uid || ''));
      if (!target) return;
      if (uid === caller.uid && role !== 'admin') {
        return res.status(409).json({ error: 'You cannot demote your own account' });
      }
      if (target.data.role === 'admin' && role !== 'admin'
        && !isDeactivatedProfile(target.data)
        && (await countActiveAdmins(db, caller.orgId)) <= 1) {
        return res.status(409).json({ error: 'Cannot demote the last active admin' });
      }
      await target.ref.update({
        role,
        permissions: permissionsForRole(role),
        roleUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
        roleUpdatedBy: caller.uid,
        ...audit(caller),
      });
      return res.json({ success: true, uid, role });
    } catch (error) {
      console.error('❌ admin/users role update error:', error);
      return res.status(500).json({ error: 'Failed to update role' });
    }
  });

  // PATCH /api/admin/users/:uid/status — activate/deactivate. Admin
  // only; no self-deactivation; the last active admin stays active.
  app.patch('/api/admin/users/:uid/status', async (req: any, res: any) => {
    try {
      const caller = await requireCaller(
        db, req, res, ['admin'], 'Only admins can change user status',
      );
      if (!caller) return;
      const { uid } = req.params;
      const { isActive } = req.body || {};
      if (typeof isActive !== 'boolean') {
        return res.status(400).json({ error: 'isActive (boolean) is required' });
      }
      const target = await loadTarget(db, res, caller, String(uid || ''));
      if (!target) return;
      if (!isActive && uid === caller.uid) {
        return res.status(409).json({ error: 'You cannot deactivate your own account' });
      }
      if (!isActive && target.data.role === 'admin'
        && !isDeactivatedProfile(target.data)
        && (await countActiveAdmins(db, caller.orgId)) <= 1) {
        return res.status(409).json({ error: 'Cannot deactivate the last active admin' });
      }
      const now = admin.firestore.FieldValue.serverTimestamp();
      await target.ref.update(isActive
        ? {
          isActive: true,
          active: true,
          archived: false,
          status: 'active',
          deactivatedAt: admin.firestore.FieldValue.delete(),
          deactivatedBy: admin.firestore.FieldValue.delete(),
          statusUpdatedAt: now,
          statusUpdatedBy: caller.uid,
          ...audit(caller),
        }
        : {
          isActive: false,
          active: false,
          status: 'deactivated',
          deactivatedAt: now,
          deactivatedBy: caller.uid,
          statusUpdatedAt: now,
          statusUpdatedBy: caller.uid,
          ...audit(caller),
        });
      // Best-effort Auth-side block: the Firestore profile is the
      // source of truth every reader checks (rules, API, client), so a
      // missing Auth user (seeded/test profile) must not fail the
      // status change. Disabling + revoking also ends live sessions.
      try {
        const auth: any = admin.auth();
        if (typeof auth.updateUser === 'function') {
          await auth.updateUser(uid, { disabled: !isActive });
        }
        if (!isActive && typeof auth.revokeRefreshTokens === 'function') {
          await auth.revokeRefreshTokens(uid);
        }
      } catch (e: any) {
        if (e?.code !== 'auth/user-not-found') {
          console.warn('⚠️ admin/users status: Auth disable/enable failed', e?.message);
        }
      }
      return res.json({ success: true, uid, isActive });
    } catch (error) {
      console.error('❌ admin/users status update error:', error);
      return res.status(500).json({ error: 'Failed to update user status' });
    }
  });

}
