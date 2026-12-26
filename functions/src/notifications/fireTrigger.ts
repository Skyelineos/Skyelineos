// fireTrigger — the single entry point every notification-producing event calls.
//
// It loads the admin-configured flow for (triggerKey × recipient audience),
// renders the step templates with the event's variables, and either:
//   • creates a notifications/{id} doc immediately (delay 0), or
//   • enqueues a notificationJobs/{id} doc with runAt for delayed steps
//     (executed later by the scheduled sweeper).
//
// The created notification doc carries an explicit `channels` directive (the
// org-level eligibility the admin configured). The dispatcher intersects that
// with the recipient's own prefs + SMS opt-out/consent — so an admin toggle can
// turn a channel OFF, but can never override an individual's STOP.

import * as admin from 'firebase-admin';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { effectiveRole } from '../middleware/authMiddleware';
import {
  Audience, Channel, Flow, FlowStep, FlowCondition,
  roleToAudience, defaultFlow, getTrigger,
} from './triggerCatalog';

// Builder2 singleton: legacy org keeps settings/notificationRules;
// any other org's flows live at settings/notificationRules__{orgId}.
export function notificationRulesDoc(scope?: string | null): string {
  return scope && scope !== 'skyeline' ? `settings/notificationRules__${scope}` : 'settings/notificationRules';
}
async function scopeForProject(db: admin.firestore.Firestore, projectId?: string): Promise<string | null> {
  if (!projectId) return null;
  try {
    const snap = await db.collection('projects').doc(projectId).get();
    const orgId = snap.exists ? (snap.data() as any)?.orgId : null;
    return typeof orgId === 'string' && orgId && orgId !== 'skyeline' ? orgId : null;
  } catch { return null; }
}

interface RulesShape {
  flows?: Record<string, Partial<Record<Audience, Flow>>>;
}

/** Load the admin-saved flows doc (best-effort; falls back to defaults). */
export async function loadRules(db: admin.firestore.Firestore, scope?: string | null): Promise<RulesShape> {
  try {
    const snap = await db.doc(notificationRulesDoc(scope)).get();
    return snap.exists ? (snap.data() as RulesShape) : {};
  } catch (e) {
    console.warn('[fireTrigger] failed to load rules, using defaults', e);
    return {};
  }
}

/** Resolve the effective flow for a trigger × audience (saved, else default). */
export function resolveFlow(rules: RulesShape, triggerKey: string, audience: Audience): Flow {
  const saved = rules.flows?.[triggerKey]?.[audience];
  if (saved && Array.isArray(saved.steps)) return saved;
  return defaultFlow(triggerKey, audience);
}

/** Convenience: load rules + resolve a single flow. For non-fireTrigger callers
 *  (e.g. the bid-invite routes that deliver to external vendors) that just need
 *  the admin's channel toggles + templates for a trigger × audience. */
export async function loadFlowFor(
  db: admin.firestore.Firestore,
  triggerKey: string,
  audience: Audience,
  projectId?: string,
): Promise<Flow> {
  const rules = await loadRules(db, await scopeForProject(db, projectId));
  return resolveFlow(rules, triggerKey, audience);
}

/** Replace {variable} tokens in a template string. Unknown vars render empty. */
export function renderTemplate(tpl: string | undefined, vars: Record<string, any>): string {
  if (!tpl) return '';
  return tpl.replace(/\{(\w+)\}/g, (_m, name) => {
    const v = vars[name];
    return v === undefined || v === null ? '' : String(v);
  });
}

/** Evaluate a condition against the snapshotted variable payload. */
export function evalCondition(cond: FlowCondition | undefined, vars: Record<string, any>): boolean {
  if (!cond || cond.type === 'always') return true;
  const actual = cond.field ? vars[cond.field] : undefined;
  switch (cond.type) {
    case 'exists': return actual !== undefined && actual !== null && actual !== '';
    case 'notExists': return actual === undefined || actual === null || actual === '';
    case 'equals': return String(actual ?? '') === String(cond.value ?? '');
    case 'notEquals': return String(actual ?? '') !== String(cond.value ?? '');
    default: return true;
  }
}


/** Read a user's per-kind channel pref overrides for the wave-2 catalog.
 *  Shape: users/{uid}.notificationPrefs[triggerKey] = { in_app?, email?, sms?, push? }
 *  Returns undefined for any channel the user hasn't explicitly set so the
 *  catalog-driven default still applies. */
async function loadUserChannelPrefs(
  db: admin.firestore.Firestore,
  uid: string,
  triggerKey: string,
): Promise<{ inApp?: boolean; email?: boolean; sms?: boolean; push?: boolean }> {
  try {
    const snap = await db.collection('users').doc(uid).get();
    const data = snap.exists ? snap.data() as any : null;
    const perKind = data?.notificationPrefs?.[triggerKey];
    if (!perKind || typeof perKind !== 'object') return {};
    return {
      inApp: typeof perKind.in_app === 'boolean' ? perKind.in_app : undefined,
      email: typeof perKind.email === 'boolean' ? perKind.email : undefined,
      sms:   typeof perKind.sms   === 'boolean' ? perKind.sms   : undefined,
      push:  typeof perKind.push  === 'boolean' ? perKind.push  : undefined,
    };
  } catch (e) {
    console.warn('[fireTrigger] loadUserChannelPrefs failed', e);
    return {};
  }
}

export interface FireTriggerInput {
  db: admin.firestore.Firestore;
  triggerKey: string;
  recipientUserId: string;
  variables: Record<string, any>;
  projectId?: string;
  /** Force a specific audience instead of resolving from the recipient's role. */
  audience?: Audience;
  /** Sender display name (for the in-app notification "From" line). */
  fromUserName?: string;
}

/**
 * Build the notification doc payload for one step (rendered + channel-gated).
 * Shared by the immediate path here and the delayed sweeper.
 */
export function buildNotificationDoc(
  triggerKey: string,
  step: FlowStep,
  input: { recipientUserId: string; variables: Record<string, any>; projectId?: string; fromUserName?: string },
) {
  const vars = input.variables;
  const channels: Record<Channel, boolean> = {
    inApp: step.channels?.inApp !== false,
    email: step.channels?.email === true,
    sms: step.channels?.sms === true,
    push: step.channels?.push !== false,
  };
  const title = renderTemplate(step.inAppTitle || step.emailSubject, vars) || (getTrigger(triggerKey)?.label ?? 'Update');
  const body = renderTemplate(step.inAppBody || step.smsBody, vars);
  return {
    userId: input.recipientUserId,
    kind: triggerKey,
    title,
    body,
    link: vars.link || undefined,
    projectId: input.projectId,
    fromUserName: input.fromUserName,
    channels,
    forceSms: step.forceSms === true,
    // Rendered per-channel content the dispatcher uses verbatim.
    emailSubject: renderTemplate(step.emailSubject, vars) || title,
    emailBody: renderTemplate(step.emailBody, vars) || body,
    smsBody: renderTemplate(step.smsBody, vars) || `${title}${body ? `: ${body}` : ''}`,
    hidden: channels.inApp === false,
    read: false,
    createdAt: FieldValue.serverTimestamp(),
  };
}

/**
 * Fire a configured trigger for one recipient. Resolves the audience from the
 * recipient's role (unless overridden), then schedules each step.
 */
export async function fireTrigger(input: FireTriggerInput): Promise<void> {
  const { db, triggerKey, recipientUserId, variables, projectId } = input;
  if (!recipientUserId) return;

  // Resolve audience from the recipient's role unless caller pinned one.
  let audience: Audience = input.audience ?? 'team';
  try {
    const u = await db.collection('users').doc(recipientUserId).get();
    const role = u.exists ? effectiveRole(u.data()) : undefined;
    if (role === 'deactivated') return; // wave16: revoked users never notified, pinned audience or not
    if (!input.audience) audience = roleToAudience(role);
  } catch { /* default team */ }

  const rules = await loadRules(db, await scopeForProject(db, projectId));
  const flow = resolveFlow(rules, triggerKey, audience);
  if (!flow.enabled) return;

  const now = Date.now();
  const batch = db.batch();
  for (const step of flow.steps || []) {
    const delayMs = Math.max(0, Number(step.delayMinutes) || 0) * 60_000;
    if (delayMs === 0) {
      // Immediate: gate on the snapshot condition, then create the notification.
      if (!evalCondition(step.condition, variables)) continue;
      // Apply per-user catalog prefs (wave-2): users.notificationPrefs[kind][channel]
      // boolean overrides the step's default channels for this recipient.
      const userPrefs = await loadUserChannelPrefs(db, recipientUserId, triggerKey);
      const ref = db.collection('notifications').doc();
      const doc = buildNotificationDoc(triggerKey, step, {
        recipientUserId, variables, projectId, fromUserName: input.fromUserName,
      });
      // Intersect: a false override turns the channel off; undefined leaves it.
      if (userPrefs.inApp === false) { doc.channels.inApp = false; doc.hidden = true; }
      if (userPrefs.email === false) doc.channels.email = false;
      if (userPrefs.sms   === false) doc.channels.sms = false;
      if (userPrefs.push  === false) doc.channels.push = false;
      batch.set(ref, doc);
    } else {
      // Delayed: enqueue a job the sweeper picks up at runAt.
      const ref = db.collection('notificationJobs').doc();
      batch.set(ref, {
        triggerKey,
        audience,
        recipientUserId,
        variables,
        projectId: projectId ?? null,
        fromUserName: input.fromUserName ?? null,
        step,
        runAt: Timestamp.fromMillis(now + delayMs),
        status: 'pending',
        createdAt: FieldValue.serverTimestamp(),
      });
    }
  }
  await batch.commit();
}

/** Fan a trigger out to many recipients (e.g. all admins for a new lead). */
export async function fireTriggerForMany(
  base: Omit<FireTriggerInput, 'recipientUserId'>,
  recipientUserIds: string[],
): Promise<void> {
  await Promise.all(
    recipientUserIds.filter(Boolean).map(uid => fireTrigger({ ...base, recipientUserId: uid })),
  );
}
