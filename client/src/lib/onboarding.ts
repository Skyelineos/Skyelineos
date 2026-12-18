/**
 * Onboarding v1 — pure logic (no Firebase imports, unit-testable).
 *
 * A staff-only setup checklist for bringing a new company profile or a new
 * project online inside the EXISTING single-tenant app. This is NOT
 * multi-tenancy: there is no tenant/org id, no per-tenant data isolation,
 * billing, or provisioning. It reuses the project-setup wizard, portal
 * invites, users, and the existing template seeders, and only records
 * checklist progress in `onboardingChecklists` (rules: isGCOnly()).
 */

export type OnboardingKind = 'company' | 'project';
export type OnboardingSection = 'company' | 'project' | 'templates' | 'team' | 'invites' | 'launch';

export interface OnboardingStepDef {
  id: string;
  section: OnboardingSection;
  label: string;
  help: string;
  required: boolean;
  /** In-app destination that does the real work (existing screens). */
  href?: string;
  /** Key into OnboardingSignals for automatic detection, if any. */
  autoKey?: keyof OnboardingSignals;
  /** Kinds this step applies to; default both. */
  kinds?: OnboardingKind[];
}

export const ONBOARDING_STEPS: OnboardingStepDef[] = [
  { id: 'company-profile', section: 'company', label: 'Company profile reviewed', required: true,
    help: 'Name, branding and contact details in Settings are correct for this company.', href: '/settings' },
  { id: 'company-admin', section: 'company', label: 'Admin / GC account confirmed', required: true,
    help: 'At least one admin or GC user can sign in and manage setup.', href: '/settings', autoKey: 'hasStaffUser' },
  { id: 'project-created', kinds: ['project'], section: 'project', label: 'First project created', required: true,
    help: 'Create the project with the existing setup wizard (identity, clients, team, budget).',
    href: '/projects/setup', autoKey: 'hasProject' },
  { id: 'project-team', kinds: ['project'], section: 'project', label: 'Project team assigned', required: false,
    help: 'Project manager and designer are assigned on the project.', href: '/projects' },
  { id: 'templates-estimate', section: 'templates', label: 'Estimate template seeded', required: true,
    help: 'Standard estimate template exists so new estimates start from a baseline.', autoKey: 'estimateTemplates' },
  { id: 'templates-selections', section: 'templates', label: 'Selections template seeded', required: false,
    help: 'Standard selections template exists for client/designer selections.', autoKey: 'selectionsTemplates' },
  { id: 'templates-tasks', section: 'templates', label: 'Task-list template seeded', required: false,
    help: 'Standard job task list exists to apply to new projects.', autoKey: 'taskTemplates' },
  { id: 'templates-schedule', section: 'templates', label: 'Schedule templates seeded', required: false,
    help: 'Starter schedule templates exist and can auto-attach by project type.', autoKey: 'scheduleTemplates' },
  { id: 'templates-email', section: 'templates', label: 'Invite email templates seeded', required: true,
    help: 'Portal-invite email templates exist, otherwise invites cannot send.', autoKey: 'emailTemplates' },
  { id: 'team-users', section: 'team', label: 'Team users added', required: false,
    help: 'Internal team members exist as users (pending approvals resolved).', href: '/settings', autoKey: 'hasTeamBeyondAdmin' },
  { id: 'invites-contacts', section: 'invites', label: 'Invite-ready contacts', required: true,
    help: 'Client/designer/sub contacts have an email or phone so a portal invite can reach them.',
    href: '/contacts', autoKey: 'hasInviteReadyContact' },
  { id: 'invites-sent', section: 'invites', label: 'Portal invites sent or queued', required: false,
    help: 'At least one portal invite exists (pending or already used).', href: '/contacts', autoKey: 'hasPortalInvite' },
  { id: 'launch-review', section: 'launch', label: 'Launch review done', required: true,
    help: 'A staff member walked the project as client/sub/designer and confirmed nothing internal leaks.' },
];

export interface OnboardingSignals {
  hasStaffUser: boolean;
  hasProject: boolean;
  estimateTemplates: boolean;
  selectionsTemplates: boolean;
  taskTemplates: boolean;
  scheduleTemplates: boolean;
  emailTemplates: boolean;
  hasTeamBeyondAdmin: boolean;
  hasInviteReadyContact: boolean;
  hasPortalInvite: boolean;
}

export interface OnboardingStepState {
  done?: boolean;
  note?: string;
  updatedBy?: string;
  updatedAt?: string;
}

export interface OnboardingChecklist {
  id: string;
  kind: OnboardingKind;
  name: string;
  projectId?: string;
  projectName?: string;
  steps: Record<string, OnboardingStepState>;
  createdBy?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
  version: 1;
}

export interface EvaluatedStep extends OnboardingStepDef {
  done: boolean;
  source: 'manual' | 'auto' | 'open';
  note?: string;
}

export interface OnboardingEvaluation {
  steps: EvaluatedStep[];
  doneCount: number;
  totalCount: number;
  percent: number;
  /** Required steps still open — launch is blocked until these clear. */
  blockers: EvaluatedStep[];
  readyToLaunch: boolean;
  status: 'not_started' | 'in_progress' | 'ready' | 'complete';
}

/** Manual toggle wins over auto-detection (staff can un-check a false positive). */
export function evaluateOnboarding(
  checklist: Pick<OnboardingChecklist, 'steps'> & Partial<Pick<OnboardingChecklist,'kind'|'projectId'>>,
  signals: Partial<OnboardingSignals> = {},
): OnboardingEvaluation {
  const applicable = ONBOARDING_STEPS.filter((d) => !d.kinds || !checklist.kind || d.kinds.includes(checklist.kind));
  const steps = applicable.map((def): EvaluatedStep => {
    const manual = checklist.steps?.[def.id];
    if (manual && typeof manual.done === 'boolean') {
      return { ...def, done: manual.done, source: 'manual', note: manual.note };
    }
    const auto = def.id === 'project-created' && checklist.projectId ? true
      : def.autoKey ? signals[def.autoKey] === true : false;
    return { ...def, done: auto, source: auto ? 'auto' : 'open', note: manual?.note };
  });
  const doneCount = steps.filter((s) => s.done).length;
  const blockers = steps.filter((s) => s.required && !s.done);
  const percent = steps.length === 0 ? 0 : Math.round((doneCount / steps.length) * 100);
  const readyToLaunch = blockers.length === 0;
  const status = doneCount === 0 ? 'not_started'
    : doneCount === steps.length ? 'complete'
    : readyToLaunch ? 'ready' : 'in_progress';
  return { steps, doneCount, totalCount: steps.length, percent, blockers, readyToLaunch, status };
}

export function newChecklistSteps(): Record<string, OnboardingStepState> {
  return {};
}

export function validateChecklistInput(input: { name?: string; kind?: string }): string[] {
  const errors: string[] = [];
  if (!input.name?.trim()) errors.push('Name is required.');
  if (input.kind !== 'company' && input.kind !== 'project') errors.push('Kind must be company or project.');
  return errors;
}

// ── Invite readiness (from existing contacts / portalInvites / users) ──────

export interface InviteReadiness {
  contactsTotal: number;
  inviteReady: number;      // has email or phone
  missingContactInfo: number;
  invitesPending: number;
  invitesUsed: number;
  invitesExpired: number;
  usersByRole: Record<string, number>;
  pendingApprovals: number; // pending_gc / pending_team users awaiting staff
}

const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();

export function computeInviteReadiness(
  contacts: Array<Record<string, unknown>>,
  invites: Array<Record<string, unknown>>,
  users: Array<Record<string, unknown>>,
  now: Date = new Date(),
): InviteReadiness {
  let inviteReady = 0;
  for (const c of contacts) {
    if (norm(c.email) || norm(c.phone)) inviteReady += 1;
  }
  let invitesPending = 0, invitesUsed = 0, invitesExpired = 0;
  for (const inv of invites) {
    const status = norm(inv.status);
    const rawExp: any = inv.expiresAt;
    const exp = rawExp?.toDate ? rawExp.toDate().getTime()
      : typeof rawExp?.seconds === 'number' ? rawExp.seconds * 1000
      : rawExp ? new Date(String(rawExp)).getTime() : NaN;
    if (status === 'used') invitesUsed += 1;
    else if (status === 'revoked' || status === 'cancelled' || status === 'canceled') { /* excluded */ }
    else if (!Number.isNaN(exp) && exp < now.getTime()) invitesExpired += 1;
    else invitesPending += 1;
  }
  const usersByRole: Record<string, number> = {};
  let pendingApprovals = 0;
  for (const u of users) {
    const role = norm(u.role) || 'unknown';
    usersByRole[role] = (usersByRole[role] ?? 0) + 1;
    if (role === 'pending_gc' || role === 'pending_team') pendingApprovals += 1;
  }
  return {
    contactsTotal: contacts.length,
    inviteReady,
    missingContactInfo: contacts.length - inviteReady,
    invitesPending, invitesUsed, invitesExpired,
    usersByRole, pendingApprovals,
  };
}

// ── Template seeding status (counts from existing template collections) ───

export interface TemplateSeedingStatus {
  estimate: number; selections: number; tasks: number; styleQuiz: number;
  schedule: number; email: number;
  seeded: Record<'estimate' | 'selections' | 'tasks' | 'schedule' | 'email', boolean>;
  allRequiredSeeded: boolean;
}

export function computeTemplateSeedingStatus(counts: {
  estimate?: number; selections?: number; tasks?: number; styleQuiz?: number;
  schedule?: number; email?: number;
}): TemplateSeedingStatus {
  const c = {
    estimate: counts.estimate ?? 0, selections: counts.selections ?? 0,
    tasks: counts.tasks ?? 0, styleQuiz: counts.styleQuiz ?? 0,
    schedule: counts.schedule ?? 0, email: counts.email ?? 0,
  };
  const seeded = {
    estimate: c.estimate > 0, selections: c.selections > 0, tasks: c.tasks > 0,
    schedule: c.schedule > 0, email: c.email > 0,
  };
  return { ...c, seeded, allRequiredSeeded: seeded.estimate && seeded.email };
}

export function signalsFromLiveData(input: {
  users: Array<Record<string, unknown>>;
  projectCount: number;
  templates: TemplateSeedingStatus;
  invites: InviteReadiness;
}): OnboardingSignals {
  const staff = input.users.filter((u) => ['admin', 'gc'].includes(norm(u.role)));
  return {
    hasStaffUser: staff.length > 0,
    hasProject: input.projectCount > 0,
    estimateTemplates: input.templates.seeded.estimate,
    selectionsTemplates: input.templates.seeded.selections,
    taskTemplates: input.templates.seeded.tasks,
    scheduleTemplates: input.templates.seeded.schedule,
    emailTemplates: input.templates.seeded.email,
    hasTeamBeyondAdmin: input.users.filter((u) => ['admin','gc','projectmanager'].includes(norm(u.role))).length > 1,
    hasInviteReadyContact: input.invites.inviteReady > 0,
    hasPortalInvite: input.invites.invitesPending + input.invites.invitesUsed > 0,
  };
}
