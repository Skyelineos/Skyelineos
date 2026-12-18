import { describe, expect, it } from '@jest/globals';
import {
  computeInviteReadiness, computeTemplateSeedingStatus, evaluateOnboarding,
  signalsFromLiveData, validateChecklistInput, ONBOARDING_STEPS,
} from '../onboarding';

describe('evaluateOnboarding', () => {
  it('empty checklist: 0%, required blockers listed, not ready', () => {
    const r = evaluateOnboarding({ steps: {} });
    expect(r.percent).toBe(0);
    expect(r.readyToLaunch).toBe(false);
    expect(r.status).toBe('not_started');
    expect(r.blockers.length).toBe(ONBOARDING_STEPS.filter((s) => s.required).length);
  });

  it('auto signals check steps; manual override wins both ways', () => {
    const auto = evaluateOnboarding({ steps: {} }, { hasProject: true, estimateTemplates: true });
    expect(auto.steps.find((s) => s.id === 'project-created')).toMatchObject({ done: true, source: 'auto' });
    const overriddenOff = evaluateOnboarding(
      { steps: { 'project-created': { done: false } } }, { hasProject: true });
    expect(overriddenOff.steps.find((s) => s.id === 'project-created')).toMatchObject({ done: false, source: 'manual' });
    const manualOn = evaluateOnboarding({ steps: { 'launch-review': { done: true } } });
    expect(manualOn.steps.find((s) => s.id === 'launch-review')).toMatchObject({ done: true, source: 'manual' });
  });

  it('all required done (optional open) => ready, not complete', () => {
    const steps: Record<string, { done: boolean }> = {};
    for (const s of ONBOARDING_STEPS) if (s.required) steps[s.id] = { done: true };
    const r = evaluateOnboarding({ steps });
    expect(r.readyToLaunch).toBe(true);
    expect(r.status).toBe('ready');
    expect(r.blockers).toHaveLength(0);
  });

  it('unknown step ids in stored data are ignored', () => {
    const r = evaluateOnboarding({ steps: { 'nope': { done: true } } });
    expect(r.doneCount).toBe(0);
    expect(r.totalCount).toBe(ONBOARDING_STEPS.length);
  });
});

describe('validateChecklistInput', () => {
  it('requires name and a known kind', () => {
    expect(validateChecklistInput({ name: ' ', kind: 'project' })).toHaveLength(1);
    expect(validateChecklistInput({ name: 'X', kind: 'tenant' })).toHaveLength(1);
    expect(validateChecklistInput({ name: 'X', kind: 'company' })).toHaveLength(0);
  });
});

describe('computeInviteReadiness', () => {
  const now = new Date('2026-12-17T12:00:00Z');
  it('counts invite-ready contacts, invite states, pending approvals', () => {
    const r = computeInviteReadiness(
      [{ email: 'a@x.com' }, { phone: '555' }, { name: 'No info' }, { email: ' ', phone: '' }],
      [
        { status: 'pending', expiresAt: '2027-01-01T00:00:00Z' },
        { status: 'used', expiresAt: '2020-01-01T00:00:00Z' },
        { status: 'pending', expiresAt: '2026-12-01T00:00:00Z' },
      ],
      [{ role: 'admin' }, { role: 'gc' }, { role: 'pending_gc' }, { role: 'client' }, {}],
      now,
    );
    expect(r).toMatchObject({
      contactsTotal: 4, inviteReady: 2, missingContactInfo: 2,
      invitesPending: 1, invitesUsed: 1, invitesExpired: 1, pendingApprovals: 1,
    });
    expect(r.usersByRole).toMatchObject({ admin: 1, gc: 1, pending_gc: 1, client: 1, unknown: 1 });
  });
});

describe('template seeding + signals', () => {
  it('required seeded only when estimate and email templates exist', () => {
    expect(computeTemplateSeedingStatus({ estimate: 1 }).allRequiredSeeded).toBe(false);
    expect(computeTemplateSeedingStatus({ estimate: 1, email: 3 }).allRequiredSeeded).toBe(true);
    expect(computeTemplateSeedingStatus({}).seeded.schedule).toBe(false);
  });

  it('signals derive from live users/projects/templates/invites', () => {
    const templates = computeTemplateSeedingStatus({ estimate: 1, email: 1, schedule: 2 });
    const readiness = computeInviteReadiness([{ email: 'a@x.com' }], [{ status: 'pending' }], []);
    const s = signalsFromLiveData({
      users: [{ role: 'admin' }, { role: 'projectManager' }, { role: 'client' }], projectCount: 2, templates, invites: readiness,
    });
    expect(s).toMatchObject({
      hasStaffUser: true, hasProject: true, estimateTemplates: true,
      selectionsTemplates: false, scheduleTemplates: true,
      hasInviteReadyContact: true, hasPortalInvite: true, hasTeamBeyondAdmin: true,
    });
    const empty = signalsFromLiveData({
      users: [], projectCount: 0,
      templates: computeTemplateSeedingStatus({}),
      invites: computeInviteReadiness([], [], []),
    });
    expect(Object.values(empty).every((v) => v === false)).toBe(true);
  });
});

describe('Claude-check fixes', () => {
  it('company checklist excludes project steps; linked project auto-done', () => {
    const co = evaluateOnboarding({ steps: {}, kind: 'company' });
    expect(co.steps.some((s) => s.id === 'project-created')).toBe(false);
    const pr = evaluateOnboarding({ steps: {}, kind: 'project', projectId: 'p1' });
    expect(pr.steps.find((s) => s.id === 'project-created')).toMatchObject({ done: true, source: 'auto' });
  });
  it('clients do not count as team; revoked/Timestamp invites handled', () => {
    const s = signalsFromLiveData({ users: [{ role: 'admin' }, { role: 'client' }, { role: 'pending_gc' }],
      projectCount: 0, templates: computeTemplateSeedingStatus({}), invites: computeInviteReadiness([], [], []) });
    expect(s.hasTeamBeyondAdmin).toBe(false);
    const r = computeInviteReadiness([], [
      { status: 'revoked', expiresAt: '2027-01-01T00:00:00Z' },
      { status: 'pending', expiresAt: { toDate: () => new Date('2026-12-01T00:00:00Z') } },
      { status: 'pending', expiresAt: { seconds: 1893456000 } },
    ], [], new Date('2026-12-17T12:00:00Z'));
    expect(r).toMatchObject({ invitesPending: 1, invitesExpired: 1, invitesUsed: 0 });
  });
});
