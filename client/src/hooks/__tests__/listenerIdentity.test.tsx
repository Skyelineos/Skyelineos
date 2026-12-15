/**
 * Listener-identity regression test (SKY-004 root cause, SKY-003 quick win).
 *
 * The Dec 4–7 Firestore burn (~142M reads) was a self-sustaining
 * resubscribe cycle: `useAuth()` and `useRoleAccess()` rebuilt a fresh
 * `user` object / `hasRole` closure on EVERY render, so every `useEffect
 * (..., [user, hasRole])` Firestore subscription unsubscribed and
 * resubscribed on every render — and each snapshot callback calls setState,
 * which re-rendered, which resubscribed again (~1/sec, full result set
 * re-read each time).
 *
 * This test pins the fix with the REAL hooks. It does NOT need the Firestore
 * emulator (run: `npm run test:listener-identity`):
 *
 *  1. Identity stability — the `user` object from `useAuth()` and the
 *     `hasRole` function from `useRoleAccess()` keep the SAME reference
 *     across re-renders when nothing about the user actually changed.
 *  2. Effect re-run simulation — an effect with `[user, hasRole]` deps
 *     that calls setState (exactly what SignoffQueueCard's snapshot
 *     callback does) must run ONCE. If the identities were unstable it
 *     would re-run on every render — the loop, in miniature.
 *
 * What is mocked, and why it does not weaken the test: only the
 * `AuthContext` boundary is stubbed (a stable fake GC user). The bug lived
 * in the DERIVATION (`use-auth.ts` built a fresh object literal per render;
 * `useRoleAccess.ts` built fresh closures per render), and both hooks under
 * test are the real ones. If someone reverts the useMemo/useCallback fix,
 * both tests fail. The `AdminViewProvider` is the real one (plain state).
 */
import { describe, test, expect, jest } from '@jest/globals';
import React, { useEffect, useRef, useState } from 'react';
import { render, waitFor } from '@testing-library/react';
import { useAuth } from '@/hooks/use-auth';
import { useRoleAccess } from '@/hooks/useRoleAccess';
import { AdminViewProvider } from '@/contexts/AdminViewContext';

// Stable fake AuthContext value. Module-level on purpose: its own identity
// must never change, so any instability the test sees comes from the hooks
// under test, not from the fixture.
const mockLogout = jest.fn(async () => {});
const mockHasPermission = jest.fn(() => true);
const mockHasRole = jest.fn(() => true);
const mockAuthValue = {
  user: {
    id: 0,
    email: 'gc@test.local',
    role: 'gc',
    name: 'Test GC',
    permissions: ['all'],
    firebaseUid: 'gc-uid-1',
  },
  firebaseUser: null,
  loading: false,
  authLoading: false,
  logout: mockLogout,
  logoutAllDevices: jest.fn(async () => ({ revokedTokens: 0, revokedSessions: 0 })),
  refreshUserData: jest.fn(async () => {}),
  getIdToken: jest.fn(async () => null),
  getUserSessions: jest.fn(async () => []),
  revokeSession: jest.fn(async () => false),
  hasPermission: mockHasPermission,
  hasRole: mockHasRole,
  isAuthenticated: true,
  refreshTokens: jest.fn(async () => false),
};

jest.mock('@/auth/AuthContext', () => ({ useAuth: () => mockAuthValue }));

type Captured = { user: unknown; hasRole: unknown };

function IdentityProbe({ seen }: { seen: Captured[] }) {
  const { user } = useAuth();
  const { hasRole } = useRoleAccess();
  // Capture after every render (no dep array = runs after each commit).
  useEffect(() => {
    seen.push({ user, hasRole });
  });
  return null;
}

// Simulates SignoffQueueCard's listener effect: deps [user, hasRole], and
// the snapshot callback calls setState. `runs` counts effect invocations.
// Capped at 5 so a regression cannot loop forever inside the test.
const loopRuns = { count: 0 };
function LoopProbe() {
  const { user } = useAuth();
  const { hasRole } = useRoleAccess();
  const runs = useRef(0);
  const [, setTick] = useState(0);
  useEffect(() => {
    runs.current += 1;
    loopRuns.count = runs.current;
    if (runs.current < 5) setTick((t) => t + 1);
  }, [user, hasRole]);
  return null;
}

function Wrapper({ children }: { children: React.ReactNode }) {
  return <AdminViewProvider>{children}</AdminViewProvider>;
}

describe('SKY-004 listener-loop regression: hook identity stability', () => {
  test('useAuth user and useRoleAccess hasRole keep identity across re-renders', async () => {
    const seen: Captured[] = [];
    const { rerender } = render(
      <Wrapper>
        <IdentityProbe seen={seen} />
      </Wrapper>,
    );
    // Force three more renders with new props (nothing about the user changed).
    rerender(
      <Wrapper>
        <IdentityProbe seen={seen} />
      </Wrapper>,
    );
    rerender(
      <Wrapper>
        <IdentityProbe seen={seen} />
      </Wrapper>,
    );
    rerender(
      <Wrapper>
        <IdentityProbe seen={seen} />
      </Wrapper>,
    );
    await waitFor(() => expect(seen.length).toBeGreaterThanOrEqual(4));
    expect(seen.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < seen.length; i++) {
      // Object.is: the SAME reference, not merely an equal value. A fresh
      // object literal per render would fail here — that was the bug.
      expect(Object.is(seen[i].user, seen[0].user)).toBe(true);
      expect(Object.is(seen[i].hasRole, seen[0].hasRole)).toBe(true);
    }
  });

  test('an effect on [user, hasRole] that calls setState runs once, not in a loop', async () => {
    loopRuns.count = 0;
    render(
      <Wrapper>
        <LoopProbe />
      </Wrapper>,
    );
    // Let the setState → re-render → (maybe) re-run cycle settle.
    await waitFor(() => expect(loopRuns.count).toBeGreaterThanOrEqual(1));
    await new Promise((r) => setTimeout(r, 500));
    // With stable identities the effect runs exactly once (mount). With the
    // pre-SKY-004 code it would re-run on every render and hit the cap of 5.
    expect(loopRuns.count).toBe(1);
  });
});
