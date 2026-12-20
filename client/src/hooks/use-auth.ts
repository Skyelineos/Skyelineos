import { useMemo } from 'react';
import { useAuth as useAuthContext } from '@/auth/AuthContext';
import { applyOrgHeader } from '@/lib/orgHeader';

// Legacy User interface for backward compatibility.
//
// NOTE (T0-3): `id` is still typed `number` for backward compatibility with
// older callers that do arithmetic on it (e.g. `createdBy: user?.id || 1`).
// At runtime after the T0-3 fix below it is actually the Firebase Auth UID
// (a string). All new code should use `.toString()` and treat it as opaque.
interface User {
  id: number;
  email: string;
  role: string;
  name: string;
  firstName?: string;
  lastName?: string;
  permissions: string[];
  firebaseUid?: string;
  navDisabled?: boolean;
}

// Legacy AuthContextType interface for backward compatibility
interface AuthContextType {
  user: User | null;
  login: (email: string, password: string) => Promise<boolean>;
  logout: () => Promise<void>;
  isAuthenticated: boolean;
  isLoading: boolean;
  hasPermission: (permission: string) => boolean;
  hasRole: (role: string | string[]) => boolean;
  activeOrgId: string | null;
  orgStatus: string;
  memberships: { orgId: string; status: string; role: string }[];
  switchOrg: (orgId: string) => boolean;
}

// Direct login is not supported — Firebase handles authentication.
// Components should use the SignIn page. Module scope so the reference is stable.
const legacyLogin = async (_email: string, _password: string): Promise<boolean> => {
  console.warn('Direct login through useAuth is not supported. Use the SignIn page or Firebase auth directly.');
  return false;
};

/**
 * Legacy useAuth hook that maps the new unified auth system
 * to the old interface for backward compatibility with existing components.
 *
 * This hook consumes the real AuthContext and provides a consistent interface
 * that existing components expect while using the unified auth system under the hood.
 *
 * SKY-004 (Dec 8, 2026) — LISTENER-LOOP FIX: `legacyUser` and the returned
 * object used to be rebuilt on EVERY render (fresh object literals). Any
 * component with a `useEffect(..., [user])` subscription (GCTodayFeed,
 * NotificationCenter, RemindersCard, SignoffQueueCard, ...) therefore
 * unsubscribed + resubscribed its Firestore listener on every render — and
 * because each snapshot callback calls setState, the re-render → resubscribe
 * cycle was self-sustaining at ~1/sec, re-reading the full result set from
 * the server each time (~70k reads/min Dec 4–7, 142M reads total). Both the
 * user object and the returned object are now memoized so their identity
 * only changes when the underlying AuthContext user actually changes.
 */
export function useAuth(): AuthContextType {
  const auth = useAuthContext();

  // Map the new AuthContext user to the legacy User interface.
  //
  // T0-3 FIX (Skyelineos_CTO_Audit_2026-06-16.md Workflow 6): `auth.user.id`
  // is a Drizzle-era SQL serial hardcoded to 0 in AuthContext.loadUserProfile
  // (BackendUser.id: number is a historical type — the system migrated to
  // Firebase Auth string UIDs but the field is still typed `number`).
  // Mapping `id: auth.user.id` here meant every downstream
  // `user.id?.toString()` site read literal "0" — silently breaking the
  // walkthrough notification chain (sub never sees Tyler's assignments),
  // bid `subUserId` writes, and every `createdBy` / `actorUid` audit field.
  //
  // Fix: prefer `firebaseUid` so callers get the real Firebase auth uid via
  // the legacy interface. TS allows the `string | undefined` to flow into a
  // `number`-typed field because we widen at the call sites with
  // `.toString()`. The `BackendUser.id: number` type itself stays wrong on
  // paper — tighten it in a follow-up sweep (T0 cleanup).
  //
  // SKY-004: memoized on auth.user (AuthContext state — stable identity
  // unless setUser runs on an auth change). Previously this object literal
  // was rebuilt on every render, which made every `[user]`-dep effect
  // resubscribe its Firestore listener on every render.
  const legacyUser: User | null = useMemo(() => auth.user ? {
    id: (auth.user.firebaseUid || auth.user.id) as any,
    email: auth.user.email,
    role: auth.user.role,
    name: auth.user.name,
    firstName: auth.user.name?.split(' ')[0],
    lastName: auth.user.name?.split(' ').slice(1).join(' ') || undefined,
    permissions: auth.user.permissions || [],
    // Expose firebaseUid so messaging + any caller that needs the real Firebase
    // Auth UID (not the legacy numeric id) can access it without importing AuthContext.
    firebaseUid: auth.user.firebaseUid,
  } : null, [auth.user]);

  // SKY-004: memoize the returned object too — every field in it is either
  // the memoized user or a stable AuthContext callback, so consumers that
  // destructure it get stable references.
  return useMemo(() => ({
    user: legacyUser,
    login: legacyLogin,
    logout: auth.logout,
    isAuthenticated: auth.isAuthenticated,
    isLoading: auth.loading || auth.authLoading,
    hasPermission: auth.hasPermission,
    hasRole: auth.hasRole,
    activeOrgId: auth.activeOrgId,
    orgStatus: auth.orgStatus,
    memberships: auth.memberships,
    switchOrg: auth.switchOrg,
  }), [legacyUser, auth.logout, auth.isAuthenticated, auth.loading, auth.authLoading, auth.hasPermission, auth.hasRole, auth.activeOrgId, auth.orgStatus, auth.memberships, auth.switchOrg]);
}

/**
 * @deprecated Use useAuth() instead. This function is kept for backward compatibility.
 */
export function useAuthProvider(): AuthContextType {
  console.warn('useAuthProvider is deprecated. Use useAuth() instead.');
  return useAuth();
}

export async function authenticatedFetch(url: string, options: RequestInit = {}): Promise<Response> {
  // Wave17: Bearer + X-Org-Id (active selection only, via orgHeader).
  const headers = new Headers(options.headers);
  try {
    // Lazy: static firebase import breaks jest (import.meta) in hook tests.
    const { auth } = await import('@/lib/firebase');
    const token = auth.currentUser ? await auth.currentUser.getIdToken() : null;
    if (token) headers.set('Authorization', `Bearer ${token}`);
  } catch { /* continue unauthenticated; server decides */ }
  applyOrgHeader(headers);
  return fetch(url, { ...options, credentials: 'include', headers });
}
