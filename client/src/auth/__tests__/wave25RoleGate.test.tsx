/**
 * Wave25 UI role gate: deactivated / pending accounts.
 *
 * Before: ProtectedRoute walled only pending_gc; pending_team (SignIn
 * team registration) and deactivated (AuthContext's inactive-profile
 * role) fell through and rendered any route without allowedRoles, and
 * portalTypes.normalizeRole promoted both to 'client' review access in
 * the Designer Portal via its unknown→client default.
 *
 * No emulator. RUN: ./node_modules/.bin/jest \
 *   client/src/auth/__tests__/wave25RoleGate.test.tsx --runInBand
 */
import { describe, test, expect, jest, beforeEach } from '@jest/globals';
import React from 'react';
import { render, screen } from '@testing-library/react';
import {
  canEditDesign,
  canReviewAsClient,
  hasPortalAccess,
  normalizeRole,
} from '@/lib/designer/portalTypes';

let mockRole = 'client';
const mockLogout = jest.fn(async () => {});

jest.mock('../AuthContext', () => ({
  useAuth: () => ({
    user: { id: 0, email: 'gate@test.local', role: mockRole, name: 'Gate', permissions: [] },
    loading: false,
    isAuthenticated: true,
    hasRole: () => false,
    logout: mockLogout,
  }),
}));

// Imported after the mock registration (jest.mock is hoisted).
import ProtectedRoute from '../ProtectedRoute';

beforeEach(() => {
  localStorage.removeItem('testMode');
  mockLogout.mockClear();
});

describe('wave25 ProtectedRoute inert-role screens', () => {
  test.each(['pending_gc', 'pending_team'])('%s sees pending screen, not children', (role) => {
    mockRole = role;
    render(
      <ProtectedRoute>
        <div>secret dashboard</div>
      </ProtectedRoute>,
    );
    expect(screen.getByText('Access Pending Approval')).toBeTruthy();
    expect(screen.queryByText('secret dashboard')).toBeNull();
    expect(screen.getByText('Sign out')).toBeTruthy();
  });

  test('deactivated sees deactivated screen, not children', () => {
    mockRole = 'deactivated';
    render(
      <ProtectedRoute>
        <div>secret dashboard</div>
      </ProtectedRoute>,
    );
    expect(screen.getByText('Account Deactivated')).toBeTruthy();
    expect(screen.queryByText('secret dashboard')).toBeNull();
    expect(screen.getByText('Sign out')).toBeTruthy();
  });

  test('active client still renders children', () => {
    mockRole = 'client';
    render(
      <ProtectedRoute>
        <div>secret dashboard</div>
      </ProtectedRoute>,
    );
    expect(screen.getByText('secret dashboard')).toBeTruthy();
  });
});

describe('wave25 portalTypes normalizeRole inert states', () => {
  test('pending/deactivated never normalize to client', () => {
    expect(normalizeRole('pending_gc')).toBe('pending');
    expect(normalizeRole('pending_team')).toBe('pending');
    expect(normalizeRole('deactivated')).toBe('deactivated');
    for (const role of ['pending', 'deactivated'] as const) {
      expect(canEditDesign(role)).toBe(false);
      expect(canReviewAsClient(role)).toBe(false);
      expect(hasPortalAccess(role)).toBe(false);
    }
  });

  test('known roles unchanged', () => {
    expect(normalizeRole('gc')).toBe('gc');
    expect(normalizeRole('projectManager')).toBe('projectManager');
    expect(normalizeRole('designer')).toBe('designer');
    expect(normalizeRole('client')).toBe('client');
    expect(normalizeRole('sub')).toBe('subcontractor');
    expect(hasPortalAccess('client')).toBe(true);
    expect(canEditDesign('designer')).toBe(true);
  });
});
