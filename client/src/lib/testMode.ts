// DEV-only test-mode gate — single source of truth.
//
// Wave33: getInitialTestModeState was DEV-gated, but two other readers
// (AuthContext's auth-listener effect and ProtectedRoute) read the
// localStorage flag directly with no DEV check. In a production build,
// setting localStorage.testMode='true' therefore skipped the Firebase
// auth listener, bypassed ProtectedRoute's requireAuth redirect (and
// the pending/deactivated walls), and — because user was null — also
// skipped the allowedRoles check, rendering protected children
// unauthenticated. Firestore rules / API auth still gated data, but
// the client auth wall must not have a localStorage backdoor.
//
// Gate is hostname-based (localhost only) rather than
// import.meta.env.DEV so every reader can share it — including
// ProtectedRoute, which Jest imports under CJS where import.meta is a
// syntax error. A production build served from any real host can
// never enter test mode; `vite dev` on localhost still can.
export function isDevTestMode(): boolean {
  try {
    if (typeof window === 'undefined') return false;
    const host = window.location.hostname;
    const local = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    return local && window.localStorage.getItem('testMode') === 'true';
  } catch {
    return false;
  }
}
