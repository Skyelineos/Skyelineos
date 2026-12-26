/**
 * Isolation round (Dec 14 2026) — server-side P0 #3 / #4 unit tests.
 *
 * No emulator, no network: pure functions + the role middleware run
 * directly against fake req/res objects.
 *
 *  P0 #3 — GET /api/contacts/project/:projectId used to return the WHOLE
 *          contacts collection. projectMemberKeys / isProjectContact /
 *          minimalContact now decide which contacts belong to a project
 *          and strip them to directory fields.
 *  P0 #4 — requireFinance included projectManager with no project check.
 *          Global finance is now admin/gc only; project-scoped capture
 *          (requireProjectFinance) keeps PM but only behind
 *          requireProjectAccess; finance reads (requireProjectFinanceRead)
 *          admit admin/gc/client — never PM, sub, or designer.
 */
import { describe, test, expect } from '@jest/globals';
import {
  isProjectContact,
  minimalContact,
  projectMemberKeys,
} from '../contacts/projectContacts';
import {
  normalizeRole,
  requireFinance,
  requireProjectFinance,
  requireProjectFinanceRead,
} from '../middleware/rbac';

function runGate(gate: (req: any, res: any, next: any) => void, role: string): number {
  let status = 200;
  let passed = false;
  const res: any = {
    status(code: number) { status = code; return res; },
    json() { return res; },
  };
  gate({ user: { uid: 'u1' }, userProfile: { role } }, res, () => { passed = true; });
  return passed ? 200 : status;
}

describe('P0 #4 — finance middleware', () => {
  test('global finance (requireFinance) is admin/gc only', () => {
    expect(runGate(requireFinance, 'admin')).toBe(200);
    expect(runGate(requireFinance, 'gc')).toBe(200);
    expect(runGate(requireFinance, 'projectManager')).toBe(403);
    expect(runGate(requireFinance, 'project_manager')).toBe(403);
    expect(runGate(requireFinance, 'client')).toBe(403);
    expect(runGate(requireFinance, 'sub')).toBe(403);
    expect(runGate(requireFinance, 'designer')).toBe(403);
  });
  test('project finance operations admit PM (paired with requireProjectAccess)', () => {
    expect(runGate(requireProjectFinance, 'projectManager')).toBe(200);
    expect(runGate(requireProjectFinance, 'gc')).toBe(200);
    expect(runGate(requireProjectFinance, 'sub')).toBe(403);
    expect(runGate(requireProjectFinance, 'client')).toBe(403);
  });
  test('project finance reads: admin/gc/client only — not PM, sub, designer', () => {
    expect(runGate(requireProjectFinanceRead, 'client')).toBe(200);
    expect(runGate(requireProjectFinanceRead, 'gc')).toBe(200);
    expect(runGate(requireProjectFinanceRead, 'projectManager')).toBe(403);
    expect(runGate(requireProjectFinanceRead, 'sub')).toBe(403);
    expect(runGate(requireProjectFinanceRead, 'designer')).toBe(403);
  });
  test('server normalizer resolves every PM alias (P1 parity)', () => {
    for (const raw of ['projectManager', 'project_manager', 'projectmanager', 'PM', 'pm']) {
      expect(normalizeRole(raw)).toBe('projectManager');
    }
  });
});

describe('P0 #3 — project-scoped contacts', () => {
  const project = {
    clientIds: ['c-client-a'],
    assignedUserIds: ['uid-pm-a', 'uid-sub-a'],
    assignedDesignerId: 'uid-designer-a',
  };
  const keys = projectMemberKeys(project);

  test('project members are included', () => {
    expect(isProjectContact('projA', keys, 'c-client-a', {})).toBe(true);
    expect(isProjectContact('projA', keys, 'c-sub-a', { linkedUserId: 'uid-sub-a' })).toBe(true);
    expect(isProjectContact('projA', keys, 'c-des-a', { linkedUserId: 'uid-designer-a' })).toBe(true);
    expect(isProjectContact('projA', keys, 'c-vendor', { associatedProjects: ['projA'] })).toBe(true);
  });

  test('everyone else in the company directory is excluded', () => {
    expect(isProjectContact('projA', keys, 'c-client-b', {})).toBe(false);
    expect(isProjectContact('projA', keys, 'c-sub-b', { linkedUserId: 'uid-sub-b' })).toBe(false);
    expect(isProjectContact('projA', keys, 'c-vendor-b', { associatedProjects: ['projB'] })).toBe(false);
    expect(isProjectContact('projA', keys, 'c-unlinked', {})).toBe(false);
  });

  test('returned contacts carry directory fields only', () => {
    const out = minimalContact('c-sub-a', {
      name: 'Sub A', company: 'A Framing', email: 'a@x.test', phone: '555', trade: 'framing',
      taxId: '12-3456789', notes: 'private', linkedUserId: 'uid-sub-a', linkedVia: 'verified_email',
      complianceStatus: 'verified', bankAccount: '0000',
    });
    expect(out).toEqual({
      id: 'c-sub-a', name: 'Sub A', company: 'A Framing', email: 'a@x.test', phone: '555', trade: 'framing', linkedUserId: 'uid-sub-a',
    });
  });

  test('an empty project matches nobody', () => {
    const none = projectMemberKeys({});
    expect(isProjectContact('projZ', none, 'c-any', { linkedUserId: 'uid-any' })).toBe(false);
  });
});
