// POST /api/tasks/:taskId/signoff
//
// GC/PM task sign-off workflow endpoint. Sub marks a task ready for review
// (status → 'awaiting_signoff', client-side write), then GC/PM/admin approves
// (→ 'done') or rejects (→ 'in_progress' with required note).
//
// This route is mounted AFTER the /api authMiddleware gate in functions/src/index.ts,
// so req.user is guaranteed to be a verified Firebase ID token. The handler
// then layers role + project-team membership checks on top.
//
// Two writes per call, both transactional:
//   1. tasks/{taskId}                 → status + signedOffBy/At/Note OR rejectedBy/At/Note
//   2. tasks/{taskId}/signoffEvents/X → full audit row (action, by, at, note)
//
// The audit subcollection keeps every event (so reopens, multiple rejects,
// re-submissions all stay visible) — the parent doc only carries the latest
// snapshot.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { activeMemberships, requestedOrgIdFromReq, TenantAuthError } from '../lib/tenantAuth';

/** Wave23 signoff org enforcement. Effective org = task orgId, else the
 *  parent project's. A task/project org MISMATCH is corrupt tenancy data
 *  and blocks the transition (409) rather than signing across orgs.
 *  Caller gate: a forged/mismatched X-Org-Id denies; when the caller has
 *  active memberships, one must match the effective org. Legacy
 *  zero-membership callers keep dual-read access (backfill Tyler-gated). */
export function signoffOrgGate(taskOrg: unknown, projectOrg: unknown): string | null {
  const t = typeof taskOrg === 'string' && taskOrg ? taskOrg : null;
  const pr = typeof projectOrg === 'string' && projectOrg ? projectOrg : null;
  if (t && pr && t !== pr) throw new Error('Task organization mismatch');
  return t || pr;
}
async function assertCallerOrg(
  db: admin.firestore.Firestore, req: any, uid: string, effectiveOrg: string | null,
): Promise<void> {
  const requested = requestedOrgIdFromReq(req);
  if (requested && effectiveOrg && requested !== effectiveOrg) {
    throw new TenantAuthError('Organization mismatch');
  }
  if (!effectiveOrg) return;
  const memberships = await activeMemberships(db as any, uid);
  if (memberships.length > 0 && !memberships.some((m) => m.orgId === effectiveOrg)) {
    throw new TenantAuthError('Not a member of this task organization');
  }
}

// (Dispatch 6 will own the notification trigger catalog. For now we leave
// // TODO-Dispatch-6 markers at the call sites pointing at the kinds:
//    task_awaiting_signoff      (sub → GC/PM, when sub submits)
//    task_signoff_approved      (GC/PM → sub, when approved)
//    task_signoff_rejected      (GC/PM → sub, when rejected)
// Today these are no-ops on the server side — the existing client-side
// notification flow handles the cross-portal notification via
// `client/src/lib/notifications.ts:createNotification`. When Dispatch 6 lands,
// fireTrigger() replaces those client calls and the catalog grows by 3 kinds.)

interface SignoffRequestBody {
  action?: 'approve' | 'reject';
  note?: string | null;
}

// Pull a normalized role string ('admin' | 'gc' | 'projectManager') for the
// caller — same logic the client's useRoleAccess() uses.
function normalizeRole(raw: string | undefined): string {
  const r = String(raw || '').toLowerCase().replace(/_/g, '');
  if (r === 'admin') return 'admin';
  if (r === 'gc') return 'gc';
  if (r === 'projectmanager' || r === 'pm') return 'projectManager';
  return r;
}

function canSignoff(role: string): boolean {
  return role === 'admin' || role === 'gc' || role === 'projectManager';
}

const TASK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

async function notify(db: admin.firestore.Firestore, userIds: string[], payload: Record<string, any>) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return;
  const batch = db.batch();
  ids.forEach((userId) => batch.set(db.collection('notifications').doc(), {
    userId, read: false, createdAt: admin.firestore.FieldValue.serverTimestamp(), ...payload,
  }));
  await batch.commit().catch((e) => console.warn('[task-signoff] notify failed', e?.message));
}

export function registerTaskSignoffRoute(app: Express, db: admin.firestore.Firestore): void {
  // Sub submits own task for sign-off (server-only: audit event + notify
  // assigned staff). Idempotent when already awaiting by same sub.
  app.post('/api/tasks/:taskId/submit-signoff', async (req: any, res: any) => {
    try {
      const taskId = String(req.params.taskId || '').trim();
      if (!TASK_ID_RE.test(taskId)) return res.status(400).json({ error: 'Invalid taskId' });
      const uid: string = req.user?.uid;
      if (!uid) return res.status(401).json({ error: 'No uid' });
      const role = normalizeRole(req.userProfile?.role);
      if (role !== 'sub' && role !== 'subcontractor') {
        return res.status(403).json({ error: 'Only the assigned subcontractor can submit for sign-off.' });
      }
      const byName = req.userProfile?.name || req.userProfile?.displayName || req.user?.email || 'Subcontractor';
      const taskRef = db.collection('tasks').doc(taskId);
      const result = await db.runTransaction(async (tx) => {
        const snap = await tx.get(taskRef);
        if (!snap.exists) throw new Error('Task not found');
        const data = snap.data() as any;
        if (String(data.assignedSubId || '') !== uid) throw new Error('Not your task');
        const projSnap = data.projectId
          ? await tx.get(db.collection('projects').doc(String(data.projectId))) : null;
        const effectiveOrg = signoffOrgGate(data.orgId, projSnap?.data()?.orgId);
        await assertCallerOrg(db, req, uid, effectiveOrg);
        if (data.status === 'awaiting_signoff' && data.submittedForSignoffBy === uid) {
          return { alreadySubmitted: true, projectId: data.projectId || null, title: data.title || data.name || taskId, orgId: effectiveOrg };
        }
        if (data.status !== 'todo' && data.status !== 'in_progress') {
          throw new Error(`Task cannot be submitted from status ${data.status || 'unknown'}`);
        }
        const now = admin.firestore.FieldValue.serverTimestamp();
        tx.update(taskRef, {
          status: 'awaiting_signoff', submittedForSignoffAt: now,
          submittedForSignoffBy: uid, updatedAt: now,
          // Stamp the project org onto a legacy task at submit time.
          ...(effectiveOrg && !data.orgId ? { orgId: effectiveOrg } : {}),
        });
        tx.set(taskRef.collection('signoffEvents').doc(), {
          action: 'submit', by: uid, byName, byRole: 'sub', at: now, note: null,
          projectId: data.projectId || null,
          orgId: effectiveOrg,
          previousStatus: data.status,
        });
        return { alreadySubmitted: false, projectId: data.projectId || null, title: data.title || data.name || taskId, orgId: effectiveOrg };
      });
      try {
      if (!result.alreadySubmitted && result.projectId) {
        const proj = await db.collection('projects').doc(String(result.projectId)).get();
        const assigned: string[] = Array.isArray(proj.data()?.assignedUserIds) ? proj.data()!.assignedUserIds : [];
        const staff: string[] = [];
        if (assigned.length) {
          const snaps = await db.getAll(...assigned.map((u) => db.collection('users').doc(u)));
          snaps.forEach((u) => {
            const r = normalizeRole((u.data() as any)?.role);
            if (u.exists && canSignoff(r)) staff.push(u.id);
          });
        }
        await notify(db, staff, {
          kind: 'task_completed', title: 'Task awaiting sign-off',
          body: `${byName} submitted "${result.title}" for your review.`,
          link: `/projects/${result.projectId}/tasks`, projectId: result.projectId,
          refType: 'task', refId: taskId, fromUserId: uid, fromUserName: byName,
          ...(result.orgId ? { orgId: result.orgId } : {}),
        });
      }
      } catch (e) { console.warn('[task-signoff] submit notify failed', (e as any)?.message); }
      return res.json({ ok: true, taskId, status: 'awaiting_signoff', alreadySubmitted: result.alreadySubmitted });
    } catch (e: any) {
      const msg = e?.message || 'Submit failed';
      const status = msg === 'Task not found' || msg === 'Not your task' ? 404
        : e instanceof TenantAuthError ? 403
        : msg.startsWith('Task cannot') || msg === 'Task organization mismatch' ? 409 : 400;
      return res.status(status).json({ error: status === 400 ? 'Submit failed' : msg });
    }
  });

  app.post('/api/tasks/:taskId/signoff', async (req: any, res: any) => {
    try {
      const taskId = String(req.params.taskId || '').trim();
      if (!TASK_ID_RE.test(taskId)) {
        res.status(400).json({ error: 'Invalid taskId' });
        return;
      }
      const body: SignoffRequestBody = req.body || {};
      const action = body.action;
      if (action !== 'approve' && action !== 'reject') {
        res.status(400).json({ error: "action must be 'approve' or 'reject'" });
        return;
      }
      if (body.note != null && typeof body.note !== 'string') {
        res.status(400).json({ error: 'note must be a string' });
        return;
      }
      const note = typeof body.note === 'string' ? body.note.trim() : '';
      if (note.length > 2000) {
        res.status(400).json({ error: 'Note is too long (2000 characters max).' });
        return;
      }
      if (action === 'reject' && note.length === 0) {
        res.status(400).json({ error: 'A reason is required when rejecting.' });
        return;
      }

      // Resolve caller's role + display name from req.userProfile (Stream 1
      // authMiddleware loads this from users/{uid}). Fall back to the token
      // for the uid.
      const uid: string = req.user?.uid;
      if (!uid) {
        res.status(401).json({ error: 'No uid' });
        return;
      }
      const profile = req.userProfile || {};
      const role = normalizeRole(profile.role);
      const byName: string =
        profile.name || profile.displayName || req.user?.name || req.user?.email || 'Unknown';

      if (!canSignoff(role)) {
        res.status(403).json({ error: 'Only GC, PM, or admin can sign off tasks.' });
        return;
      }

      const taskRef = db.collection('tasks').doc(taskId);
      const eventsCol = taskRef.collection('signoffEvents');

      const result = await db.runTransaction(async (tx) => {
        const snap = await tx.get(taskRef);
        if (!snap.exists) throw new Error('Task not found');
        const data = snap.data() as any;
        const currentStatus = String(data.status || '');
        const projectId = data.projectId ? String(data.projectId) : '';

        // PM membership FIRST (no existence/status oracle for unassigned PMs).
        const projSnap = projectId
          ? await tx.get(db.collection('projects').doc(projectId)) : null;
        if (role === 'projectManager') {
          if (!projectId) throw new Error('Task not found');
          const assigned = projSnap?.exists ? (projSnap.data()?.assignedUserIds || []) : [];
          if (!Array.isArray(assigned) || !assigned.includes(uid)) {
            throw new Error('Task not found');
          }
        }
        const effectiveOrg = signoffOrgGate(data.orgId, projSnap?.data()?.orgId);
        await assertCallerOrg(db, req, uid, effectiveOrg);
        if (currentStatus !== 'awaiting_signoff') {
          throw new Error(`Task is not awaiting sign-off (current: ${currentStatus})`);
        }
        // Legacy awaiting tasks may lack submittedForSignoffBy — fall back
        // to the assigned sub rather than stranding them forever.
        const submitter = data.submittedForSignoffBy || data.assignedSubId;
        if (!submitter) throw new Error('Task has no recorded submitter');
        if (uid === submitter || uid === data.assignedSubId) {
          throw new Error('You cannot sign off your own work.');
        }

        const now = admin.firestore.FieldValue.serverTimestamp();
        const eventRef = eventsCol.doc();
        const eventPayload = {
          action,
          by: uid,
          byName,
          byRole: role,
          at: now,
          note: note || null,
          projectId: projectId || null,
          orgId: effectiveOrg,
          submittedForSignoffBy: data.submittedForSignoffBy || data.assignedSubId || null,
          previousStatus: currentStatus,
        };

        if (action === 'approve') {
          tx.update(taskRef, {
            status: 'done',
            signedOffBy: uid,
            signedOffByName: byName,
            signedOffAt: now,
            signoffNote: note || null,
            // Clear any prior rejection trail so the parent doc is the latest snapshot.
            rejectedBy: admin.firestore.FieldValue.delete(),
            rejectedByName: admin.firestore.FieldValue.delete(),
            rejectedAt: admin.firestore.FieldValue.delete(),
            rejectionNote: admin.firestore.FieldValue.delete(),
            submittedForSignoffAt: admin.firestore.FieldValue.delete(),
            submittedForSignoffBy: admin.firestore.FieldValue.delete(),
            updatedAt: now,
          });
        } else {
          tx.update(taskRef, {
            status: 'in_progress',
            rejectedBy: uid,
            rejectedByName: byName,
            rejectedAt: now,
            rejectionNote: note,
            // Clear any stale approval/submission snapshot so the parent doc
            // never shows a prior sign-off beside a fresh rejection.
            signedOffBy: admin.firestore.FieldValue.delete(),
            signedOffByName: admin.firestore.FieldValue.delete(),
            signedOffAt: admin.firestore.FieldValue.delete(),
            signoffNote: admin.firestore.FieldValue.delete(),
            submittedForSignoffAt: admin.firestore.FieldValue.delete(),
            submittedForSignoffBy: admin.firestore.FieldValue.delete(),
            updatedAt: now,
          });
        }
        tx.set(eventRef, eventPayload);

        return {
          taskId,
          newStatus: action === 'approve' ? 'done' : 'in_progress',
          action,
          eventId: eventRef.id,
          assignedToId: data.assignedSubId || data.assignedToId || null,
          assignedToName: data.assignedToName || data.assignedSubName || null,
          projectId: projectId || null,
          projectName: data.projectName || null,
          title: data.title || data.name || taskId,
          orgId: effectiveOrg,
        };
      });

      // TODO Dispatch 6: switch to fireTrigger with kind 'task_signoff_approved'
      //   / 'task_signoff_rejected' once feat/notifications-engine lands. Until
      //   then the existing in-app notification fan-out happens client-side via
      //   client/src/lib/notifications.ts:createNotification (called from the
      //   SignoffActions component / sub-portal submit handler), so the sub
      //   still gets notified.

      if (result.assignedToId) {
        await notify(db, [String(result.assignedToId)], {
          kind: 'task_completed',
          title: action === 'approve' ? 'Task signed off' : 'Task sent back',
          body: action === 'approve'
            ? `"${result.title}" was signed off${note ? `: ${note}` : '.'}`
            : `"${result.title}" was sent back: ${note}`,
          link: '/subcontractor-portal/schedule',
          projectId: result.projectId, refType: 'task', refId: taskId,
          fromUserId: uid, fromUserName: byName,
          ...(result.orgId ? { orgId: result.orgId } : {}),
        });
      }
      res.json({ ok: true, ...result });
    } catch (e: any) {
      const msg = e?.message || 'Sign-off failed';
      const status =
        e instanceof TenantAuthError ? 403 :
        msg === 'Task organization mismatch' ? 409 :
        msg.startsWith('Task not found') ? 404 :
        msg.startsWith('Task is not awaiting') ? 409 :
        msg.startsWith('You are not assigned') ? 403 :
        msg.startsWith('Only GC') ? 403 :
        msg.startsWith('You cannot sign off') ? 403 :
        msg.startsWith('Task has no recorded') ? 409 :
        400;
      console.error('[task-signoff]', msg, e?.stack);
      res.status(status).json({ error: status === 400 ? 'Sign-off failed' : msg });
    }
  });
}
