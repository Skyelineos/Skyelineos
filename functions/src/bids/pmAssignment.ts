// Shared project-manager assignment check.
//
// A PM is limited to the jobs they're assigned to. The project doc's
// assignedUserIds IS the assignment record — the app's own portals query
// projects by assignedUserIds array-contains uid. A missing project doc,
// a missing/non-array field, or a uid not on the list all fail closed
// (false). GC/admin never call this — they award/submit on any project.
// Subs/designers/clients have no staff authority at all.
//
// Moved here (SKY-003 round 9, Issue 1) from awardBidRoute.ts so both
// the award flow and the bid-submission flow use the same check instead
// of two copies that can drift.
import * as admin from 'firebase-admin';
import { effectiveRole } from '../middleware/authMiddleware';
import { callerStaffOrgOk } from '../lib/tenantAuth';

export async function isPmAssignedToProject(
  db: admin.firestore.Firestore,
  projectId: string,
  uid: string,
): Promise<boolean> {
  if (!projectId || !uid) return false;
  try {
    const snap = await db.collection('projects').doc(projectId).get();
    if (!snap.exists) return false;
    const assigned = (snap.data() as any)?.assignedUserIds;
    return Array.isArray(assigned) && assigned.includes(uid);
  } catch {
    return false;
  }
}

// Shared staff-on-project authorization gate (SKY-003 round 14
// follow-up). One canonical implementation of the rule every
// bid-request/bid staff route must enforce, so the routes cannot
// drift apart again (send was gated in round 14 Fix 5 while
// dispatch/delete still admitted any projectManager):
//
//   - admin / gc: any project;
//   - projectManager: only projects whose assignedUserIds contains
//     their uid (isPmAssignedToProject above);
//   - designer: same assignment scoping, but ONLY where a designer
//     flow legitimately uses the route (opts.allowDesigner — today
//     that is the send route's RequestBidUpdate flow; dispatch and
//     delete have no designer caller, so designers stay refused
//     there rather than gaining new authority);
//   - every other role (client, sub, pending_gc, missing profile,
//     missing uid): refused.
//
// Fails closed: a missing users/{uid} profile, an empty projectId
// (assignment can never be proven), or a read error all refuse
// non-admin/gc callers. Callers return 403 when allowed is false,
// before any token is minted, email/SMS sent, or document written
// or deleted.
export async function staffProjectAccess(
  db: admin.firestore.Firestore,
  uid: string,
  projectId: string,
  opts?: { allowDesigner?: boolean; requestedOrgId?: unknown },
): Promise<{ allowed: boolean; role: string }> {
  if (!uid) return { allowed: false, role: '' };
  let role = '';
  try {
    const snap = await db.collection('users').doc(uid).get();
    role = snap.exists ? String(effectiveRole(snap.data()) || '') : '';
  } catch {
    return { allowed: false, role: '' };
  }
  const staffRole = role === 'admin' || role === 'gc' || role === 'projectManager'
    || (opts?.allowDesigner && role === 'designer');
  if (!staffRole) return { allowed: false, role };
  // Builder2 proof: staff authority is org-bound. With a named project,
  // its effective org must be one of the caller's memberships (legacy
  // dual-read inside staffOrgAccessOk). A missing project keeps the old
  // shape: GC/admin pass (handler 404s), PM/designer fail assignment.
  if (projectId) {
    let projOrgId: unknown;
    let projExists = false;
    try {
      const projSnap = await db.collection('projects').doc(projectId).get();
      projExists = projSnap.exists;
      projOrgId = (projSnap.data() as any)?.orgId;
    } catch {
      return { allowed: false, role };
    }
    if (projExists) {
      const orgOk = await callerStaffOrgOk(db as any, uid, projOrgId, {
        requestedOrgId: opts?.requestedOrgId,
        denyLegacyCallerStampedOther: role === 'admin' || role === 'gc',
      }).catch(() => false);
      if (!orgOk) return { allowed: false, role };
    }
  }
  if (role === 'admin' || role === 'gc') return { allowed: true, role };
  const assigned = await isPmAssignedToProject(db, projectId, uid);
  return { allowed: assigned, role };
}
