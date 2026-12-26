// Wave 25-B: unknown project progress renders not-set, never fake 0%,
// and the dead admin-create surface stays removed.
import { describe, test, expect, jest } from '@jest/globals';

// progressUtils imports Firestore at module load; stub it out — this
// suite only exercises the pure description/helper logic.
jest.mock('../firebase', () => ({ db: {}, auth: {} }));
jest.mock('../queryClient', () => ({ apiRequest: jest.fn() }));
import * as fs from 'fs';
import * as path from 'path';
import { knownProgress, formatProgress, progressBarValue } from '../projectProgress';
import { getProgressDescription } from '../progressUtils';

const src = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

describe('knownProgress / formatProgress', () => {
  test('missing/invalid is unknown; a real 0 is known', () => {
    for (const v of [undefined, null, NaN, Infinity, '42', -1, 101, {}]) {
      expect(knownProgress(v)).toBeNull();
      expect(formatProgress(v)).toBe('Not set');
      expect(progressBarValue(v)).toBe(0);
    }
    expect(knownProgress(0)).toBe(0);
    expect(formatProgress(0)).toBe('0%');
    expect(formatProgress(42.6)).toBe('43%');
    expect(formatProgress(100)).toBe('100%');
  });

  test('progress description distinguishes unknown from planning-phase 0', () => {
    const base = {
      completedTasks: 0, totalTasks: 0, timelineProgress: null,
      estimateProgress: null, budgetUtilization: null,
      details: { completedMilestones: [], upcomingMilestones: [], overdueTasks: [] },
    };
    expect(getProgressDescription({ ...base, completionPercentage: null })).toContain('not set');
    expect(getProgressDescription({ ...base, completionPercentage: 0 })).toContain('planning');
  });

  test('progressUtils returns null (not 0) with no basis / on failure', () => {
    const utils = src('../progressUtils.ts');
    expect(utils).toContain('completionPercentage: null');
    expect(utils).not.toContain('completionPercentage: 0');
  });
});

describe('main surfaces do not fabricate 0%', () => {
  const surfaces: Array<[string, string[]]> = [
    ['../../pages/Projects.tsx', ['formatProgress(displayProgress)', 'formatProgress(project.progress)']],
    ['../../pages/ProjectOverview.tsx', ['formatProgress(liveProgress?.completionPercentage)']],
    ['../../components/client-portal/ClientDashboard.tsx', ['knownProgress(project?.progress)', 'formatProgress(progress)']],
    ['../../components/client-portal/ClientTimeline.tsx', ['knownProgress(project?.progress)']],
    ['../../components/client-portal/ClientFinancials.tsx', ['knownProgress(project.progress)', 'formatProgress(progress)']],
    ['../../pages/Reports.tsx', ["r.pct === null ? 'Not set'"]],
  ];
  for (const [rel, needles] of surfaces) {
    test(rel, () => {
      const text = src(rel);
      for (const n of needles) expect(text).toContain(n);
      expect(text).not.toContain('progress ?? 0');
      expect(text).not.toContain('completionPercentage || 0');
      expect(text).not.toContain('project.progress || 0');
    });
  }
});

describe('dead admin-create surface removed', () => {
  test('no CreateUserModal, no POST /api/admin/users caller, honest copy', () => {
    expect(fs.existsSync(path.join(__dirname, '../../components/admin/CreateUserModal.tsx'))).toBe(false);
    const um = src('../../components/admin/UserManagement.tsx');
    expect(um).not.toContain('CreateUserModal');
    expect(um).not.toContain('<span>Create User</span>');
    expect(um).toContain('New users sign up themselves');
  });

  test('contact import modal is authenticated and CSV-only', () => {
    const modal = src('../../components/contacts/ContactImportModal.tsx');
    expect(modal).toContain("authFetch('/api/contacts/import'");
    expect(modal).not.toContain('window.location.reload');
    expect(modal).not.toContain('.xlsx');
  });

  test('apiRequest passes FormData through without a JSON content type', () => {
    const qc = src('../queryClient.ts');
    expect(qc).toContain('options.body instanceof FormData');
    expect(qc).toContain("delete headers['Content-Type']");
  });
});
