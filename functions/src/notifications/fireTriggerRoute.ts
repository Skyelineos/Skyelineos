// HTTP entry point that lets the client fire catalog triggers through the
// same `fireTrigger` pipeline server-side fire sites use.
//
//   POST /api/notifications/fire
//   body: { kind, projectId?, payload, overrides?: { targetUserIds? } }
//
// Wave23 role gating (was: ANY signed-in user could fire ANY kind to
// arbitrary targetUserIds with a spoofed payload/link — SMS/email fan-out
// included). Now:
//   * kind × role allowlist (below), deactivated/pending denied;
//   * projectId required for project-audience kinds, and the caller must
//     have access to that project (callerCanAccessProject — admin/gc any,
//     PM/designer/sub assigned, client own);
//   * single-uid targets validated: exist, active, role-appropriate,
//     capped; template_applied may only target the caller;
//   * payload sanitized to scalars, link same-app only, channel/from
//     overrides dropped (never honored from the client);
//   * stamped project org must match a caller membership when the caller
//     has memberships (legacy zero-membership dual-read unchanged);
//     a forged/mismatched X-Org-Id is a hard deny.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { fireTriggerForMany } from './fireTrigger';
import { Audience, getTrigger } from './triggerCatalog';
import { resolveAudience, AudienceKind } from './audienceResolvers';
import { normalizeRole } from '../middleware/rbac';
import { callerCanAccessProject } from '../middleware/requireProjectAccess';
import { isDeactivatedProfile } from '../middleware/authMiddleware';
import { activeMemberships, requestedOrgIdFromReq, TenantAuthError } from '../lib/tenantAuth';

const KIND_AUDIENCE: Record<string, AudienceKind> = {
  lead_created: 'single_uid',
  bid_invitation: 'single_uid',
  bid_awarded: 'single_uid',
  project_commenced: 'single_uid',
  task_due: 'single_uid',
  task_assigned: 'single_uid',
  rfi_answered: 'single_uid',
  bid_received: 'single_uid',
  bid_reminder: 'single_uid',
  template_applied: 'single_uid',
  schedule_published: 'client_of_project',
  schedule_slip: 'staff_on_project',
  change_order_created: 'client_of_project',
  selection_due: 'client_of_project',
  draw_requested: 'client_of_project',
  invoice_received: 'admin_gc', // amount is financial — PM excluded (D-001)
  photo_uploaded: 'client_of_project',
  walkthrough_assigned: 'single_uid',
  estimate_sent: 'client_of_project',
  compliance_doc_uploaded: 'staff_on_project',
  sub_invoice_submitted: 'admin_gc', // amount is financial — PM excluded (D-001)
  design_review_requested: 'client_of_project',
  design_client_decided: 'staff_on_project',
};

const STAFF = ['admin', 'gc', 'projectManager'];
const STAFF_DESIGNER = [...STAFF, 'designer'];
/** Which roles may fire each kind from the client. Server-side fire sites
 *  call fireTrigger directly and are unaffected. */
export const KIND_ROLES: Record<string, string[]> = {
  lead_created: STAFF,
  bid_invitation: STAFF,
  bid_awarded: STAFF,
  bid_received: STAFF,
  bid_reminder: STAFF,
  project_commenced: STAFF,
  task_due: STAFF,
  task_assigned: STAFF,
  template_applied: STAFF,
  walkthrough_assigned: STAFF,
  schedule_published: STAFF,
  schedule_slip: STAFF,
  change_order_created: STAFF,
  draw_requested: ['admin', 'gc'],
  invoice_received: STAFF,
  estimate_sent: STAFF,
  rfi_answered: STAFF_DESIGNER,
  selection_due: STAFF_DESIGNER,
  photo_uploaded: STAFF_DESIGNER,
  design_review_requested: STAFF_DESIGNER,
  // Client decides in the portal; designer/staff panels also notify.
  design_client_decided: [...STAFF_DESIGNER, 'client'],
  compliance_doc_uploaded: [...STAFF, 'sub'],
  sub_invoice_submitted: [...STAFF, 'sub'],
};

/** Roles a single-uid target may hold, per kind (default: any active
 *  non-pending user). */
const TARGET_ROLES: Record<string, string[]> = {
  bid_invitation: ['sub'],
  bid_awarded: ['sub'],
  bid_reminder: ['sub'],
  walkthrough_assigned: ['sub', 'projectManager', 'gc', 'admin'],
  task_assigned: ['admin', 'gc', 'projectManager', 'designer', 'sub'],
  task_due: ['admin', 'gc', 'projectManager', 'designer', 'sub'],
  template_applied: STAFF,
};

function defaultEngineAudience(audKind: AudienceKind): Audience {
  switch (audKind) {
    case 'staff_on_project': return 'team';
    case 'client_of_project': return 'client';
    case 'sub_on_project': return 'sub';
    default: return 'team';
  }
}

/** Scalars only, capped, same-app link only; identity/channel keys dropped. */
export function sanitizeTriggerPayload(raw: any): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw).slice(0, 40)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k)) continue;
    if (['channels', 'forceSms', 'email', 'phone', 'sms', 'fromUserId', 'fromUserName', 'orgId'].includes(k)) continue;
    if (typeof v === 'string') {
      if (k === 'link') {
        // Same-app path only: no scheme, protocol-relative, backslash,
        // whitespace/control, or encoded slash/backslash tricks.
        const clean = v === '/' || (/^\/[^/@\\\s]/.test(v)
          && !v.includes('://') && !v.includes('\\')
          && !/%(2f|5c|09|0a|0d)/i.test(v)
          && ![...v].some((ch) => ch.charCodeAt(0) < 32));
        if (clean) out[k] = v.slice(0, 300);
        continue;
      }
      // URL-like values in any field are dropped (phishing via template vars).
      if (v.startsWith('//') || v.includes('://')) continue;
      out[k] = v.slice(0, 500);
    } else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'boolean') out[k] = v;
  }
  return out;
}

export function registerFireTriggerRoute(
  app: Express,
  db: admin.firestore.Firestore,
) {
  app.post('/api/notifications/fire', async (req: any, res: any) => {
    const caller: string | undefined = req.user?.uid;
    if (!caller) return res.status(401).json({ error: 'Sign in required' });
    const role = normalizeRole(req.userProfile?.role);
    if (!role || role === 'deactivated' || role === 'pending_gc') {
      return res.status(403).json({ error: 'Not allowed to send notifications' });
    }

    const body = req.body || {};
    const kind = String(body.kind || '').trim();
    const projectId = body.projectId ? String(body.projectId).trim() : undefined;
    const payload = sanitizeTriggerPayload(body.payload);
    const overrides =
      body.overrides && typeof body.overrides === 'object' ? body.overrides : {};

    if (!kind) return res.status(400).json({ error: 'kind is required' });
    const audKind = KIND_AUDIENCE[kind];
    if (!getTrigger(kind) && !audKind) {
      return res.status(400).json({ error: `Unknown trigger kind: ${kind}` });
    }
    if (!audKind || !(KIND_ROLES[kind] || []).includes(role)) {
      return res.status(403).json({ error: `Role ${role} may not fire ${kind}` });
    }
    if (audKind !== 'single_uid' && !projectId) {
      return res.status(400).json({ error: `Kind ${kind} requires projectId` });
    }
    if (projectId && !/^[A-Za-z0-9_-]{1,128}$/.test(projectId)) {
      return res.status(400).json({ error: 'Invalid projectId' });
    }

    try {
      // Project access + org gate (when a project is named).
      if (projectId) {
        const projSnap = await db.collection('projects').doc(projectId).get();
        if (!projSnap.exists) return res.status(404).json({ error: 'Project not found' });
        const proj = projSnap.data() as any;
        if (!(await callerCanAccessProject(db, caller, role, proj))) {
          return res.status(403).json({ error: 'No access to this project' });
        }
        const projOrg = typeof proj?.orgId === 'string' && proj.orgId ? proj.orgId : null;
        const requested = requestedOrgIdFromReq(req);
        if (requested && projOrg && requested !== projOrg) {
          return res.status(403).json({ error: 'Organization mismatch' });
        }
        if (projOrg) {
          const memberships = await activeMemberships(db as any, caller);
          if (memberships.length > 0 && !memberships.some((m) => m.orgId === projOrg)) {
            return res.status(403).json({ error: 'Not a member of this project organization' });
          }
        }
      } else {
        // Still validate a forged X-Org-Id header shape.
        requestedOrgIdFromReq(req);
      }

      let recipients: string[] = [];
      if (audKind === 'single_uid') {
        const targets = Array.isArray(overrides.targetUserIds)
          ? [...new Set<string>(overrides.targetUserIds.map((t: unknown) => String(t)).filter(Boolean))]
          : [];
        if (targets.length === 0) {
          return res.status(400).json({ error: `Kind ${kind} requires overrides.targetUserIds` });
        }
        if (targets.length > 20) {
          return res.status(400).json({ error: 'Too many recipients (max 20)' });
        }
        if (kind === 'template_applied' && targets.some((t) => t !== caller)) {
          return res.status(403).json({ error: 'template_applied may only notify yourself' });
        }
        const allowed = TARGET_ROLES[kind];
        const snaps = await db.getAll(...targets.map((t) => db.collection('users').doc(t)));
        for (let i = 0; i < targets.length; i++) {
          const snap = snaps[i];
          if (!snap.exists || isDeactivatedProfile(snap.data())) {
            return res.status(400).json({ error: 'Recipient is not an active user' });
          }
          const targetRole = normalizeRole((snap.data() as any)?.role);
          if (targetRole === 'pending_gc' || targetRole === 'deactivated'
            || (allowed && !allowed.includes(targetRole))) {
            return res.status(403).json({ error: `Recipient role ${targetRole} cannot receive ${kind}` });
          }
        }
        // Wave23 Claude P1: when both caller and target hold memberships,
        // they must share an org (legacy zero-membership either side ok).
        const callerMemberships = await activeMemberships(db as any, caller);
        if (callerMemberships.length > 0) {
          const callerOrgs = new Set(callerMemberships.map((m) => m.orgId));
          for (const t of targets) {
            const tm = await activeMemberships(db as any, t);
            if (tm.length > 0 && !tm.some((m) => callerOrgs.has(m.orgId))) {
              return res.status(403).json({ error: 'Recipient is in another organization' });
            }
          }
        }
        recipients = targets;
      } else {
        recipients = await resolveAudience(db, audKind, { projectId });
      }

      if (recipients.length === 0) {
        return res.json({ ok: true, recipientsCount: 0 });
      }

      const fromUserName =
        (req.userProfile?.name as string | undefined) ||
        (req.userProfile?.displayName as string | undefined) ||
        (req.user?.name as string | undefined) ||
        (req.user?.email as string | undefined) ||
        'Skyeline OS';

      await fireTriggerForMany(
        {
          db,
          triggerKey: kind,
          audience: audKind === 'single_uid' ? undefined : defaultEngineAudience(audKind),
          variables: payload,
          projectId,
          fromUserName,
        },
        recipients,
      );
      return res.json({ ok: true, recipientsCount: recipients.length });
    } catch (e: any) {
      if (e instanceof TenantAuthError) {
        return res.status(403).json({ error: e.message });
      }
      console.error('[fireTriggerRoute] fire failed', e);
      return res.status(500).json({ error: 'Fire failed' });
    }
  });
}
