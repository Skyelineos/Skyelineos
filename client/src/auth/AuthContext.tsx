import { createContext, useContext, useEffect, useState, useCallback, useRef } from "react";
import { auth, db } from "@/lib/firebase";
import { onAuthStateChanged, User as FirebaseUser, signOut } from "firebase/auth";
import {
  doc, getDoc, setDoc, updateDoc, serverTimestamp,
  collection, query, where, getDocs, onSnapshot,
} from "firebase/firestore";
import { resolveClientOrg, LEGACY_MODE, type MembershipDoc } from "../../../shared/tenant-types";
import { logClientActivity } from "@/lib/clientActivity";
import { setActiveOrgSelection, clearActiveOrgSelection } from "@/lib/orgHeader";
import { isUsableContact } from "@shared/contactArchive";
import { hasCanonicalRole } from "@shared/roleNormalize";

// Portal (non-staff) roles whose engagement we log for the GC's activity view.
const PORTAL_ROLES = new Set(["client", "designer", "sub"]);

// Map a contact-card role onto the portal role a freshly-signed-in user should
// get. Clients, subs, and designers are invite-only portal users — they should
// land straight in their portal with NO admin-approval step. Only internal
// team/employee contacts route to the pending-approval screen. Anyone we can't
// classify defaults to the low-privilege client portal (Firestore rules still
// gate every read on linkedUserId/linkedClientId, so this exposes nothing).
// Mirrors functions/src/auth/ensureContactAuth.ts deriveUserRole().
function derivePortalRole(contactRole: string | undefined): string {
  switch ((contactRole || "").toLowerCase()) {
    case "designer":
      return "designer";
    case "team":
    case "employee":
      return "pending_gc";
    case "subcontractor":
    case "sub":
    case "vendor":
    case "supplier":
      return "sub";
    case "client":
    case "homeowner":
    default:
      return "client";
  }
}

// Backend user interface with role and permissions
interface BackendUser {
  id: number;
  email: string;
  role: string;
  name: string;
  permissions: string[];
  firebaseUid?: string;
  navDisabled?: string[]; // hrefs that admin has explicitly hidden for this user
}

// User session interface for session management
interface UserSession {
  sessionId: string;
  deviceName: string;
  ipAddress: string;
  createdAt: string;
  lastActive: string;
  isCurrent: boolean;
}

interface AuthContextType {
  // Firebase user (for authentication)
  firebaseUser: FirebaseUser | null;
  // Backend user (for authorization - roles, permissions)
  user: BackendUser | null;
  // Loading states
  loading: boolean;
  authLoading: boolean;
  // Auth methods
  logout: () => Promise<void>;
  logoutAllDevices: () => Promise<{ revokedTokens: number; revokedSessions: number }>;
  refreshUserData: () => Promise<void>;
  // Token methods (Firebase ID token only - backend uses httpOnly cookies)
  getIdToken: () => Promise<string | null>;
  // Session management
  getUserSessions: () => Promise<UserSession[]>;
  revokeSession: (sessionId: string) => Promise<boolean>;
  // Permission/role checking
  hasPermission: (permission: string) => boolean;
  hasRole: (role: string | string[]) => boolean;
  // Auth state
  isAuthenticated: boolean;
  // Wave 13 org membership (prep; legacy mode until Builder 2 gate)
  memberships: MembershipDoc[];
  activeOrgId: string | null;
  orgStatus: string;
  switchOrg: (orgId: string) => boolean;
  // Token refresh handling
  refreshTokens: () => Promise<boolean>;
}

const AuthCtx = createContext<AuthContextType>({
  firebaseUser: null,
  user: null,
  loading: true,
  authLoading: true,
  logout: async () => {},
  logoutAllDevices: async () => ({ revokedTokens: 0, revokedSessions: 0 }),
  refreshUserData: async () => {},
  getIdToken: async () => null,
  getUserSessions: async () => [],
  revokeSession: async () => false,
  hasPermission: () => false,
  hasRole: () => false,
  isAuthenticated: false,
  memberships: [],
  activeOrgId: null,
  orgStatus: 'unknown',
  switchOrg: () => false,
  refreshTokens: async () => false,
});

// Check test mode synchronously at module load.
//
// SECURITY: Test mode is DEV-ONLY. Previously this code ran in production builds,
// which meant any user who could open DevTools could grant themselves admin by
// setting two localStorage keys. Per `docs/decisions.md` §D-008/D-009, this is
// now gated behind import.meta.env.DEV so it's a no-op in production builds.
//
// Activating in dev: localStorage.setItem('testMode', 'true'); localStorage.setItem('testUser', JSON.stringify({ role: 'admin', email: 'me@dev.local' }));
const getInitialTestModeState = (): { isTestMode: boolean; testUser: BackendUser | null } => {
  // Hard gate: only available in development builds.
  if (!import.meta.env.DEV) {
    return { isTestMode: false, testUser: null };
  }
  try {
    const testMode = localStorage.getItem('testMode') === 'true';
    if (testMode) {
      const testUserData = localStorage.getItem('testUser');
      if (testUserData) {
        const parsedUser = JSON.parse(testUserData);
        return {
          isTestMode: true,
          testUser: {
            id: parsedUser.id || 999,
            email: parsedUser.email || 'testuser@skyelinehomes.com',
            role: parsedUser.role || 'admin',
            name: parsedUser.name || 'Test User',
            permissions: ['all'],
          }
        };
      }
    }
  } catch (e) {
    // Ignore errors
  }
  return { isTestMode: false, testUser: null };
};

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const initialState = getInitialTestModeState();
  
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [user, setUser] = useState<BackendUser | null>(initialState.testUser);
  const [loading, setLoading] = useState(!initialState.isTestMode);
  const [authLoading, setAuthLoading] = useState(!initialState.isTestMode);
  const [isTestMode, setIsTestMode] = useState(initialState.isTestMode);
  const [memberships, setMemberships] = useState<MembershipDoc[]>([]);
  const [activeOrgId, setActiveOrgId] = useState<string | null>(null);
  const [orgStatus, setOrgStatus] = useState('unknown');

  // Wave 13: live membership listener so revocation is visible without
  // re-login. Persisted selection is only a request — resolver validates
  // it against active memberships; forged/stale selection = deny.
  // Legacy mode ON (single-tenant today); Builder 2 gate turns it off.
  useEffect(() => {
    if (!firebaseUser) { setMemberships([]); setActiveOrgId(null); setOrgStatus('unknown'); localStorage.removeItem('activeOrgId'); clearActiveOrgSelection(); return; }
    const uid = firebaseUser.uid;
    const q = query(collection(db, 'orgMemberships'), where('userId', '==', uid));
    return onSnapshot(q, (snap) => {
      const docs = snap.docs.map(d => ({ id: d.id, ...(d.data() as any) })) as MembershipDoc[];
      let requested = localStorage.getItem(`activeOrgId:${uid}`) || undefined;
      if (requested && !docs.some(d => d.orgId === requested && d.status === 'active')) {
        localStorage.removeItem(`activeOrgId:${uid}`); localStorage.removeItem('activeOrgId'); requested = undefined;
      }
      const res = resolveClientOrg(docs, uid, { requestedOrgId: requested, legacyMode: LEGACY_MODE });
      setMemberships(res.memberships);
      setActiveOrgId(res.activeOrgId);
      setOrgStatus(res.status);
      // Wave17: AuthContext owns selection; fetchers read orgHeader.
      // Deny clears the per-uid key so a stale/forged
      // selection cannot wedge every later sign-in.
      if (res.status === 'deny') localStorage.removeItem(`activeOrgId:${uid}`);
      setActiveOrgSelection(uid, res.activeOrgId, res.status);
      if (res.activeOrgId) localStorage.setItem('activeOrgId', res.activeOrgId);
      else localStorage.removeItem('activeOrgId');
    }, () => { setMemberships([]); setActiveOrgId(null); setOrgStatus('deny'); localStorage.removeItem('activeOrgId'); localStorage.removeItem(`activeOrgId:${uid}`); clearActiveOrgSelection(); });
  }, [firebaseUser]);

  // SKY-003 round 5 (Finding 10): the verified-later link recovery
  // (below) runs once per browser session per uid — a Set of uids
  // already attempted, so a profile reload after an upgrade does not
  // re-fire it.
  const linkRecoveryTriedRef = useRef<Set<string>>(new Set());

  // Log test mode activation
  useEffect(() => {
    if (isTestMode) {
      console.log('🧪 Test mode activated');
    }
  }, [isTestMode]);

  // Load user profile directly from Firestore
  const loadUserProfile = useCallback(async (firebaseUser: FirebaseUser) => {
    try {
      setAuthLoading(true);
      // Bound the profile read. A hung Firestore Listen/Write channel (blocked
      // by an ad-blocker, corporate proxy, or flaky network) can leave getDoc
      // pending forever — neither resolving nor rejecting — which would pin the
      // whole app on the boot spinner since setLoading(false) runs only after
      // this await completes. If the read doesn't land in time we reject and let
      // the catch below resolve loading with a basic fallback instead of hanging.
      const userDoc = await Promise.race([
        getDoc(doc(db, 'users', firebaseUser.uid)),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('profile-load-timeout')), 8000),
        ),
      ]);

      if (userDoc.exists()) {
        const data = userDoc.data();
        const deactivated = data.active === false || data.isActive === false || data.archived === true || ['deactivated','disabled','inactive','suspended','archived'].includes(String(data.status || '').toLowerCase());
        const role = deactivated ? 'deactivated' : (data.role || 'client');
        setUser({
          id: 0,
          email: data.email || firebaseUser.email || '',
          name: data.name || data.fullName || firebaseUser.displayName || '',
          role,
          permissions: deactivated ? [] : (data.permissions || []),
          firebaseUid: firebaseUser.uid,
          navDisabled: data.navDisabled || [],
        });
        // SKY-003 round 5 (Finding 10): verified-later recovery. A user
        // who registered unverified (or via an invite the server could
        // not resolve at the time) has role 'client' and no
        // linkedContactId. Once their email is verified, the server can
        // link them to their contact and upgrade the role (sub/designer)
        // — ask it to, once per session, and only when a contact with
        // their email actually exists (the contacts read carve-out in
        // firestore.rules lets a verified user read exactly that doc).
        // The server re-checks everything; this call never grants a role
        // by itself. If the server upgrades the role, reload the profile
        // so the router lands them in the right portal.
        if (role === 'client' && !data.linkedContactId && firebaseUser.emailVerified
          && !linkRecoveryTriedRef.current.has(firebaseUser.uid)) {
          linkRecoveryTriedRef.current.add(firebaseUser.uid);
          (async () => {
            try {
              const emailLower = (firebaseUser.email || '').toLowerCase().trim();
              const rawEmail = (firebaseUser.email || '').trim();
              const found = new Map<string, any>();
              for (const v of [...new Set([rawEmail, emailLower].filter(Boolean))]) {
                (await getDocs(query(collection(db, 'contacts'), where('email', '==', v))))
                  .docs.forEach((d) => found.set(d.id, d));
              }
              const usable = [...found.values()].filter((d) => isUsableContact(d.data()));
              if (usable.length === 0) return; // ambiguous (>1): server queues for review
              const idToken = await firebaseUser.getIdToken();
              const resp = await fetch('/api/sub/post-signup-link', {
                method: 'POST',
                headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ vendorName: data.name || firebaseUser.displayName || '' }),
              });
              if (!resp.ok) return;
              const out = await resp.json().catch(() => ({}));
              if (out?.outcome === 'email_match' || out?.outcome === 'invite_match') {
                await loadUserProfile(firebaseUser);
              }
            } catch { /* best-effort — the portal still works unlinked */ }
          })();
        }
        // Record a portal sign-in (once per browser session) so the GC can see
        // engagement on the project's Portal Activity panel. Fire-and-forget.
        if (PORTAL_ROLES.has(role)) {
          logClientActivity({
            uid: firebaseUser.uid,
            type: 'login',
            role,
            contactId: data.linkedContactId || undefined,
            once: `login:${firebaseUser.uid}`,
          });
        }
      } else {
        // No Firestore profile yet (first sign-in — e.g. a sub arriving via a
        // bid magic-link, or any Google sign-in that never ran the registration
        // form). Resolve the right portal role from an existing contact card so
        // invited clients / subs / designers land in their portal WITHOUT
        // waiting on admin approval. Previously every cold sign-in defaulted to
        // `pending_gc`, which walled legitimate portal users behind the
        // "Access Pending Approval" screen — the bug this fixes.
        // SKY-003 round 5 (Findings 1 + 2 + 10): the contact lookup is
        // the first-sign-in role resolver — it only runs when the auth
        // email is VERIFIED. An unverified email proves nothing (anyone
        // can register with someone else's unregistered email), so an
        // unverified first sign-in creates a plain 'client' profile with
        // no link; the recovery above links them on a later sign-in once
        // they verify. The contacts read carve-out in firestore.rules
        // lets a verified user read ONLY the contact whose email equals
        // their verified auth email — the queries below are constrained
        // to that email, so the engine can prove them. Try the raw
        // (token-exact) email first, then the lowercased form.
        const emailLower = (firebaseUser.email || '').toLowerCase().trim();
        let resolvedRole = 'client';
        let linkedContactId: string | null = null;
        if (emailLower && firebaseUser.emailVerified) {
          try {
            const rawEmail = (firebaseUser.email || '').trim();
            const found = new Map<string, any>();
            for (const v of [...new Set([rawEmail, emailLower].filter(Boolean))]) {
              (await getDocs(query(collection(db, 'contacts'), where('email', '==', v))))
                .docs.forEach((d) => found.set(d.id, d));
            }
            const usableMatches = [...found.values()].filter((d) => isUsableContact(d.data()));
            const match = usableMatches.length === 1 ? usableMatches[0] : undefined;
            if (match) {
              const c = match.data() as any;
              // Never claim a contact already linked to a DIFFERENT user
              // — the link belongs to them; this sign-in stays unlinked
              // (staff can reconcile it via the link review queue).
              const linkedToOther = !!c.linkedUserId && c.linkedUserId !== firebaseUser.uid;
              if (!linkedToOther) {
                resolvedRole = derivePortalRole(c.role);
                // Pending roles (team/employee contacts) NEVER carry a
                // contact link on the user doc — the users-create rule
                // denies pending_* with a linkedContactId. The contact
                // still gets stamped below, so the admin approval flow
                // can see the association.
                if (resolvedRole !== 'pending_team' && resolvedRole !== 'pending_gc') {
                  linkedContactId = match.id;
                }
                // Stamp linkedUserId so bid-request + portal queries resolve
                // this user by contact ID on the very next load
                // (best-effort). linkedVia is REQUIRED by the tightened
                // auto-link rule — it is the provenance /api/bids/submit
                // trusts when resolving a vendor row through a contact.
                if (!c.linkedUserId) {
                  updateDoc(doc(db, 'contacts', match.id), {
                    linkedUserId: firebaseUser.uid,
                    linkedAt: serverTimestamp(),
                    linkedVia: 'verified_email',
                  }).catch(() => {});
                }
              }
            }
          } catch (e) {
            console.warn('Contact role resolution failed; defaulting to client', e);
          }
        }
        const newProfile = {
          email: firebaseUser.email || '',
          name: firebaseUser.displayName || firebaseUser.email?.split('@')[0] || '',
          role: resolvedRole,
          permissions: [],
          firebaseUid: firebaseUser.uid,
          linkedContactId,
          provider: firebaseUser.providerData[0]?.providerId || 'unknown',
          active: true,
          status: 'active',
          createdAt: serverTimestamp(),
        };
        await setDoc(doc(db, 'users', firebaseUser.uid), newProfile);
        setUser({
          id: 0,
          ...newProfile,
          role: resolvedRole,
        });
      }
    } catch (error) {
      console.error('Error loading user profile from Firestore:', error);
      // Fallback: let the user in with basic info so they aren't stuck
      setUser({
        id: 0,
        email: firebaseUser.email || '',
        name: firebaseUser.displayName || '',
        role: 'client',
        permissions: [],
        firebaseUid: firebaseUser.uid,
      });
    } finally {
      setAuthLoading(false);
    }
  }, []);

  // Refresh user data from Firestore
  const refreshUserData = useCallback(async () => {
    if (!firebaseUser) return;
    await loadUserProfile(firebaseUser);
  }, [firebaseUser, loadUserProfile]);

  // Handle Firebase auth state changes
  useEffect(() => {
    // Skip Firebase auth listener if test mode is active
    const testMode = localStorage.getItem('testMode') === 'true';
    if (testMode) {
      console.log('🧪 Skipping Firebase auth listener (test mode active)');
      return;
    }
    
    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
      setFirebaseUser(firebaseUser);
      
      if (firebaseUser) {
        await loadUserProfile(firebaseUser);
      } else {
        if (localStorage.getItem('testMode') !== 'true') {
          setUser(null);
          setAuthLoading(false);
        }
      }

      setLoading(false);
    });

    return unsubscribe;
  }, [loadUserProfile]);

  // Auto-clear cached auth ONLY after both the Firestore profile timeout (8s)
  // AND a generous buffer have elapsed. Previously this fired at 2s, which
  // raced against loadUserProfile and signed users out mid-load on slow connections.
  useEffect(() => {
    const checkAuthIntegrity = async () => {
      if (isTestMode) return;
      // Only act if firebase user exists but no user profile resolved — and
      // authLoading is done (meaning loadUserProfile already finished/failed).
      if (firebaseUser && !user && !authLoading) {
        if (import.meta.env.DEV) console.warn('Auth mismatch after timeout — clearing cache');
        try {
          await signOut(auth);
          sessionStorage.clear();
          setFirebaseUser(null);
          setUser(null);
          setLoading(false);
          setAuthLoading(false);
        } catch (error) {
          console.error('Clear auth error:', error);
        }
      }
    };
    // 15s: well beyond the 8s Firestore timeout so we never fire while loading
    const timeoutId = setTimeout(checkAuthIntegrity, 15000);
    return () => clearTimeout(timeoutId);
  }, [firebaseUser, user, authLoading, isTestMode]);

  // DEV-only debug logging — stripped from production builds
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    console.log('Auth state:', {
      firebaseUser: !!firebaseUser,
      user: !!user,
      userRole: user?.role,
      loading,
      authLoading,
    });
  }, [firebaseUser, user, loading, authLoading]);

  // Firebase Auth SDK handles token refresh automatically.
  // This is intentionally a no-op — the old /api/auth/refresh route no longer
  // exists and calling it caused an infinite 401 logout loop.
  const refreshTokens = useCallback(async (): Promise<boolean> => {
    return false;
  }, []);

  // Clear authentication function - force logout and clear all cache
  const clearAuth = useCallback(async () => {
    try {
      console.log('🧹 Clearing all authentication state...');
      
      // Sign out from Firebase
      await signOut(auth);
      
      // Clear local storage and session storage
      localStorage.clear();
      sessionStorage.clear();
      
      // Clear Firebase persistence data
      if ('indexedDB' in window) {
        try {
          const dbs = await indexedDB.databases();
          await Promise.all(
            dbs.map(db => {
              if (db.name?.includes('firebase')) {
                return indexedDB.deleteDatabase(db.name);
              }
            })
          );
        } catch (e) {
          console.warn('Could not clear Firebase IndexedDB:', e);
        }
      }
      
      // Clear local auth state
      setFirebaseUser(null);
      setUser(null);
      setLoading(false);
      setAuthLoading(false);
      
      console.log('✅ Authentication state cleared');
    } catch (error) {
      console.error('Clear auth error:', error);
      // Force clear state even if errors occur
      setFirebaseUser(null);
      setUser(null);
      setLoading(false);
      setAuthLoading(false);
    }
  }, []);

  // Logout function with Firebase signout
  const logout = useCallback(async () => {
    try {
      // Clear test mode if active
      localStorage.removeItem('testMode');
      localStorage.removeItem('testUser');
      setIsTestMode(false);
      
      // Use the clear auth function for complete cleanup
      await clearAuth();
      
      // Optionally call backend logout
      try {
        const response = await fetch('/api/auth/logout', {
          method: 'POST',
        });
        
        if (response.ok) {
          console.log('✅ Backend logout successful');
        }
      } catch (backendError) {
        console.warn('Backend logout failed:', backendError);
      }
    } catch (error) {
      console.error('Logout error:', error);
      // Clear state even if request fails for security
      localStorage.removeItem('testMode');
      localStorage.removeItem('testUser');
      setIsTestMode(false);
      setFirebaseUser(null);
      setUser(null);
    }
  }, [clearAuth]);

  // Logout from all devices function
  const logoutAllDevices = useCallback(async (): Promise<{ revokedTokens: number; revokedSessions: number }> => {
    try {
      const response = await fetch('/api/auth/logout-all', {
        method: 'POST',
        credentials: 'include',
      });
      
      if (response.ok) {
        const data = await response.json();
        console.log(`✅ Logged out from all devices. Revoked ${data.revokedTokens} tokens and ${data.revokedSessions} sessions.`);
        
        // Sign out from Firebase and clear local state
        await signOut(auth);
        setFirebaseUser(null);
        setUser(null);
        
        return {
          revokedTokens: data.revokedTokens,
          revokedSessions: data.revokedSessions
        };
      } else {
        throw new Error('Failed to logout from all devices');
      }
    } catch (error) {
      console.error('Logout all devices error:', error);
      return { revokedTokens: 0, revokedSessions: 0 };
    }
  }, []);

  // Get user sessions for session management
  const getUserSessions = useCallback(async (): Promise<UserSession[]> => {
    try {
      const response = await fetch('/api/auth/sessions', {
        credentials: 'include',
      });
      
      if (response.ok) {
        const data = await response.json();
        return data.sessions || [];
      } else {
        console.warn('Failed to get user sessions');
        return [];
      }
    } catch (error) {
      console.error('Get sessions error:', error);
      return [];
    }
  }, []);

  // Revoke specific session
  const revokeSession = useCallback(async (sessionId: string): Promise<boolean> => {
    try {
      const response = await fetch(`/api/auth/sessions/${sessionId}/revoke`, {
        method: 'POST',
        credentials: 'include',
      });
      
      if (response.ok) {
        console.log(`✅ Session ${sessionId} revoked successfully`);
        return true;
      } else {
        console.warn(`Failed to revoke session ${sessionId}`);
        return false;
      }
    } catch (error) {
      console.error('Revoke session error:', error);
      return false;
    }
  }, []);

  // Get Firebase ID token
  const getIdToken = useCallback(async (): Promise<string | null> => {
    if (firebaseUser) {
      try {
        return await firebaseUser.getIdToken();
      } catch (error) {
        console.error('Error getting Firebase ID token:', error);
        return null;
      }
    }
    return null;
  }, [firebaseUser]);


  // Permission checking
  const hasPermission = useCallback((permission: string): boolean => {
    if (!user || !user.permissions) return false;
    return user.permissions.includes(permission) || user.permissions.includes('all');
  }, [user]);

  // Role checking
  // Wave20: canonical comparison both sides (shared/roleNormalize).
  // Raw lowercase compare made 'projectManager' != 'project_manager'
  // and 'sub' != 'subcontractor', silently hiding staff/sub actions.
  const hasRole = useCallback((role: string | string[]): boolean => {
    if (!user) return false;
    return hasCanonicalRole(user.role, role);
  }, [user]);

  const isAuthenticated = Boolean((firebaseUser && user) || isTestMode);

  // Automatic token refresh on API errors (401 responses).
  // isRefreshingRef prevents re-entrant refresh loops (e.g. if the refresh
  // endpoint itself returns 401 we'd recurse infinitely without this guard).
  // Global fetch interceptor intentionally removed.
  // It called the deleted /api/auth/refresh route on every 401,
  // which always failed and triggered signOut — logging everyone out.

  // Wave15 org switcher: selection is only a request; resolver validates
  // against active memberships on next snapshot. Forged id = no-op.
  const switchOrg = (orgId: string): boolean => {
    if (!firebaseUser || !memberships.some((m) => m.orgId === orgId && m.status === 'active')) return false;
    localStorage.setItem(`activeOrgId:${firebaseUser.uid}`, orgId);
    localStorage.setItem('activeOrgId', orgId);
    setActiveOrgId(orgId); setOrgStatus('active');
    setActiveOrgSelection(firebaseUser.uid, orgId, 'active');
    return true;
  };

  const value: AuthContextType = {
    firebaseUser,
    user,
    loading,
    authLoading,
    logout,
    logoutAllDevices,
    refreshUserData,
    getIdToken,
    getUserSessions,
    revokeSession,
    hasPermission,
    hasRole,
    isAuthenticated,
    memberships,
    activeOrgId,
    orgStatus,
    switchOrg,
    refreshTokens,
  };

  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

export const useAuth = () => useContext(AuthCtx);