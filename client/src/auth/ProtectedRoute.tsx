import { ReactNode, useEffect, useState } from 'react';
import { Redirect } from "wouter";
import { useAuth } from "./AuthContext";
import { isDevTestMode } from "@/lib/testMode";

interface ProtectedRouteProps {
  children: ReactNode;
  allowedRoles?: string[];
  requireAuth?: boolean;
  fallbackComponent?: ReactNode;
}

export default function ProtectedRoute({ 
  children, 
  allowedRoles = [],
  requireAuth = true,
  fallbackComponent
}: ProtectedRouteProps) {
  const { user, loading, isAuthenticated, hasRole, logout } = useAuth();

  // DEV-only test mode (wave33: was a raw localStorage read, so the
  // flag bypassed requireAuth/role/pending/deactivated walls in prod).
  const isTestMode = isDevTestMode();

  // Safety net: if auth hasn't resolved after 8 seconds, treat it as a stuck
  // load and force a re-flow. Common cause: stale Firebase cache from a
  // previous build. The "Reset" button wipes site data + reloads.
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    if (!loading) return;
    const t = setTimeout(() => setStuck(true), 8000);
    return () => clearTimeout(t);
  }, [loading]);

  // Show loading state while checking auth (skip if test mode)
  if (loading && !isTestMode) {
    return (
      <div className="flex items-center justify-center min-h-screen p-6">
        <div className="flex flex-col items-center space-y-4">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
          <div className="text-sm text-muted-foreground">Verifying authentication...</div>
          {stuck && (
            <div className="text-center max-w-sm pt-4 space-y-3">
              <p className="text-xs text-amber-700">
                Auth is taking unusually long. Something may be cached. Try a reset:
              </p>
              <button
                type="button"
                className="px-3 py-1.5 rounded border border-amber-400 bg-amber-50 text-amber-900 text-sm hover:bg-amber-100"
                onClick={async () => {
                  try {
                    localStorage.clear();
                    sessionStorage.clear();
                    // Best-effort IndexedDB wipe for Firebase persistent caches.
                    const dbs = (indexedDB as any).databases ? await (indexedDB as any).databases() : [];
                    for (const d of dbs) {
                      if (d?.name) indexedDB.deleteDatabase(d.name);
                    }
                  } catch {}
                  window.location.href = '/sign-in';
                }}
              >
                Reset and go to sign-in
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  // If authentication is required but no user (and not in test mode), redirect to sign-in.
  // Preserve the originally requested URL as a `?next=` query param so the
  // sign-in page can bounce the user back here after authenticating
  // (used by emailed deep links into the sub portal).
  if (requireAuth && !isAuthenticated && !isTestMode) {
    console.debug('ProtectedRoute: Redirecting unauthenticated user to /sign-in');
    if (typeof window !== 'undefined') {
      const intended = window.location.pathname + window.location.search;
      if (intended && intended !== '/sign-in' && !intended.startsWith('/sign-in?')) {
        const target = `/sign-in?next=${encodeURIComponent(intended)}`;
        return <Redirect to={target} />;
      }
    }
    return <Redirect to="/sign-in" />;
  }

  // Wave25: block inert roles on EVERY protected route, not just
  // role-gated ones. pending_gc was already walled here; pending_team
  // (SignIn team registration) and deactivated (AuthContext maps an
  // inactive/archived profile to role 'deactivated') fell through and
  // rendered any route without allowedRoles. Both get a plain screen
  // with a sign-out escape (previously the pending screen had none —
  // the account was stuck signed in).
  const signOut = async () => {
    try { await logout(); } catch { /* still leave */ }
    window.location.href = '/sign-in';
  };
  if ((user?.role === 'pending_gc' || user?.role === 'pending_team') && !isTestMode) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-gray-50 p-6">
        <div className="max-w-md w-full bg-white rounded-lg shadow p-8 text-center space-y-4">
          <div className="text-4xl">⏳</div>
          <h2 className="text-xl font-semibold text-gray-800">Access Pending Approval</h2>
          <p className="text-gray-500 text-sm">
            Your Skyeline Team Member account is awaiting admin review. You'll receive access once a team admin approves your request.
          </p>
          <p className="text-gray-400 text-xs">Signed in as {user.email}</p>
          <button
            type="button"
            onClick={signOut}
            className="px-3 py-1.5 rounded border border-gray-300 bg-white text-gray-700 text-sm hover:bg-gray-50"
          >
            Sign out
          </button>
        </div>
      </div>
    );
  }
  if (user?.role === 'deactivated' && !isTestMode) {
    return (
      <div className="flex items-center justify-center min-h-screen bg-gray-50 p-6">
        <div className="max-w-md w-full bg-white rounded-lg shadow p-8 text-center space-y-4">
          <div className="text-4xl">🚫</div>
          <h2 className="text-xl font-semibold text-gray-800">Account Deactivated</h2>
          <p className="text-gray-500 text-sm">
            This account has been deactivated and no longer has access. If you believe this is a mistake, contact your Skyeline admin.
          </p>
          <p className="text-gray-400 text-xs">Signed in as {user.email}</p>
          <button
            type="button"
            onClick={signOut}
            className="px-3 py-1.5 rounded border border-gray-300 bg-white text-gray-700 text-sm hover:bg-gray-50"
          >
            Sign out
          </button>
        </div>
      </div>
    );
  }

  // If specific roles are required, check user role
  if (allowedRoles.length > 0) {
    const hasPermission = allowedRoles.some(role => hasRole(role));
    
    if (!hasPermission) {
      console.debug(`ProtectedRoute: User role '${user?.role ?? 'none'}' not in allowed roles [${allowedRoles.join(', ')}]`);
      return fallbackComponent || <Redirect to="/not-authorized" />;
    }
  }

  // All checks passed, render children
  console.debug('ProtectedRoute: Auth checks passed, rendering children');
  return <>{children}</>;
}