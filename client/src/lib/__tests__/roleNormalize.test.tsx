/**
 * @jest-environment node
 *
 * Role normalizer tests (isolation round, Dec 14 2026 — P1).
 *
 * The bug: useRoleAccess lowercased the role and then compared it to the
 * camelCase literal 'projectManager', which never matches — every PM fell
 * through to 'client' in useRoleAccess while RoleGuard (a separate copy)
 * called the same user a PM. Both now use shared/roleNormalize.ts.
 *
 * No emulator. RUN: npm run test:role-normalize
 */
import { describe, test, expect } from '@jest/globals';
import { canonicalRole, isGcOnlyRole, isStaffRole } from '@shared/roleNormalize';
import { normalizeRole as serverNormalizeRole } from '../../../../functions/src/middleware/rbac';
import { scopeModeForRole } from '@/lib/projectScope';
import { toUiRole } from '@/lib/roleUi';

describe('canonicalRole', () => {
  test.each([
    ['projectManager', 'projectManager'],
    ['projectmanager', 'projectManager'],
    ['ProjectManager', 'projectManager'],
    ['project_manager', 'projectManager'],
    ['PM', 'projectManager'],
    ['pm', 'projectManager'],
    ['admin', 'admin'],
    ['Admin', 'admin'],
    ['gc', 'gc'],
    ['GC', 'gc'],
    ['client', 'client'],
    ['homeowner', 'client'],
    ['sub', 'sub'],
    ['subcontractor', 'sub'],
    ['designer', 'designer'],
    ['pending_gc', 'pending_gc'],
  ])('%s → %s', (raw, expected) => {
    expect(canonicalRole(raw)).toBe(expected);
  });

  test('unknown / empty / non-string never resolves to a staff role', () => {
    for (const raw of ['', 'accountant', 'employee', 'team', 'superuser', null, undefined, 42, {}]) {
      const r = canonicalRole(raw as any);
      expect(r).toBe('unknown');
      expect(isStaffRole(raw as any)).toBe(false);
    }
  });

  test('GC-only excludes projectManager; staff includes it', () => {
    expect(isGcOnlyRole('projectManager')).toBe(false);
    expect(isStaffRole('projectManager')).toBe(true);
    expect(isGcOnlyRole('gc')).toBe(true);
  });
});

describe('useRoleAccess vocabulary (toUiRole) — the P1 regression', () => {
  test('a stored projectManager role is a PM in the UI, not a client', () => {
    expect(toUiRole('projectManager')).toBe('projectManager');
    expect(toUiRole('project_manager')).toBe('projectManager');
    expect(toUiRole('pm')).toBe('projectManager');
  });
  test('UI vocabulary + least-privileged fallback unchanged', () => {
    expect(toUiRole('sub')).toBe('subcontractor');
    expect(toUiRole('gc')).toBe('gc');
    expect(toUiRole('mystery')).toBe('client');
    expect(toUiRole('pending_gc')).toBe('client');
  });
});

describe('client ↔ server parity (functions/src/middleware/rbac.ts)', () => {
  test.each([
    'admin', 'gc', 'GC', 'projectManager', 'project_manager', 'projectmanager',
    'PM', 'pm', 'client', 'sub', 'subcontractor', 'designer', 'pending_gc',
  ])('%s normalizes identically on client and server', (raw) => {
    expect(serverNormalizeRole(raw)).toBe(canonicalRole(raw));
  });
});

describe('company-wide list scoping by role', () => {
  test('admin/gc all; PM/designer assigned; everyone else none', () => {
    expect(scopeModeForRole('admin')).toBe('all');
    expect(scopeModeForRole('gc')).toBe('all');
    expect(scopeModeForRole('projectManager')).toBe('assigned');
    expect(scopeModeForRole('designer')).toBe('assigned');
    expect(scopeModeForRole('client')).toBe('none');
    expect(scopeModeForRole('sub')).toBe('none');
    expect(scopeModeForRole('')).toBe('none');
  });
});
