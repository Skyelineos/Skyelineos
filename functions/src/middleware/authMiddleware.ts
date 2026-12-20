// Auth middleware + profile resolution for the Functions Express app.
//
// SKY-003 round 6 (Priority 4, ChatGPT fifth review): authMiddleware
// verifies the Firebase ID token AND enforces the emergency session
// cutoff — the token's auth_time must be AFTER the cutoff, the same
// threshold as the Firestore rules (firestore.rules:18,
// auth_time > 1796582400). Before this, an otherwise valid older
// session could still reach authenticated API write endpoints, because
// the cutoff lived only in the rules (which the Admin SDK bypasses).
//
// Extracted from index.ts into this module so the cutoff + profile
// resolution are regression-testable without importing index.ts (which
// boots the whole app at import time). index.ts imports
// createAuthMiddleware / resolveUserProfile from here; profileRoute.ts
// (round 6, P1) uses the shared resolveUserProfile too, instead of its
// own copy.

import * as admin from 'firebase-admin';

// The emergency session cutoff, as a Firebase Auth `auth_time` (seconds
// since epoch). MUST stay in sync with firestore.rules:18
// (request.auth.token.auth_time > 1796582400). Any session minted at or
// before this instant is treated as pre-cutoff and rejected with 401.
export const SESSION_CUTOFF_AUTH_TIME = 1796582400;

/** True when the decoded token's auth_time is after the cutoff. */
export function isSessionAfterCutoff(decodedToken: any): boolean {
  const authTime = decodedToken?.auth_time;
  // Missing or non-numeric auth_time: fail closed — the session cannot
  // prove it was minted after the cutoff.
  return typeof authTime === 'number' && Number.isFinite(authTime) && authTime > SESSION_CUTOFF_AUTH_TIME;
}

/** Wave 11 revocation: explicit deactivation strips the role everywhere.
 * Legacy docs missing active/status stay active (no mass lockout). */
export function isDeactivatedProfile(data: any): boolean {
  return data?.active === false || data?.isActive === false || data?.archived === true
    || ['deactivated','disabled','inactive','suspended','archived'].includes(String(data?.status || '').toLowerCase());
}
/** Wave15: the ONLY raw-profile role read. Archived/deactivated => 'deactivated'. */
export function effectiveRole(data: any): string {
  return isDeactivatedProfile(data) ? 'deactivated' : String(data?.role || 'client');
}

/** Wave25: inert pending-approval roles (admin has not approved yet). */
export function isPendingRole(role: unknown): boolean {
  return role === 'pending_gc' || role === 'pending_team';
}

// Wave25 central block: a deactivated or pending-approval account must
// not reach authenticated API endpoints just because a route forgot its
// own role check (resolveUserProfile already strips deactivated
// permissions, but next() still ran). The ONLY paths that stay reachable
// are the identity/onboarding ones a blocked account legitimately needs:
//   * GET  /auth/me, GET /auth/profile   — learn own role/status (the UI
//     pending/deactivated screens are driven by this profile)
//   * POST /auth/profile                 — first-sign-in plain-client
//     profile creation; existing profiles are never modified there, so
//     it cannot reactivate or upgrade a blocked account
//   * POST /auth/firebase-exchange       — returns the caller's profile
//   * POST /auth/logout(-all)            — sign out
//   * POST /sub/post-signup-link         — PENDING only: the signup
//     linking flow SignIn/AuthContext run right after registration; the
//     handler itself 403s deactivated accounts and never upgrades a
//     pending team role (admin approval is the only way out of pending)
// Everything else (projects, bids, money, contacts/claim,
// designer/request-access, feedback, admin, ...) is 403 for both.
// Paths arrive either mount-stripped (global app.use('/api', ...) gate:
// req.path === '/auth/me') or full (per-route authMiddleware:
// req.path === '/api/contacts/claim'), so normalize both shapes.
const BLOCKED_ROLE_ALLOWLIST: ReadonlyArray<{ methods: string[]; path: string; pendingOnly?: boolean }> = [
  { methods: ['GET', 'HEAD'], path: '/auth/me' },
  { methods: ['GET', 'HEAD'], path: '/auth/profile' },
  { methods: ['POST'], path: '/auth/profile' },
  { methods: ['POST'], path: '/auth/firebase-exchange' },
  { methods: ['POST'], path: '/auth/logout' },
  { methods: ['POST'], path: '/auth/logout-all' },
  { methods: ['POST'], path: '/sub/post-signup-link', pendingOnly: true },
];

/** Normalize an Express req.path to the '/auth/me' shape (no /api prefix). */
export function normalizeApiPath(rawPath: unknown): string {
  let p = typeof rawPath === 'string' ? rawPath : '';
  if (p === '/api') p = '/';
  else if (p.startsWith('/api/')) p = p.slice(4);
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/**
 * Wave25: null when the role may proceed; otherwise the block reason.
 * Unknown/legacy roles are NOT blocked here (route role checks own
 * those) — only the two inert states with a defined meaning.
 */
export function blockedRoleReason(role: unknown, method: unknown, rawPath: unknown): 'deactivated' | 'pending' | null {
  const kind = role === 'deactivated' ? 'deactivated' : isPendingRole(role) ? 'pending' : null;
  if (!kind) return null;
  const m = String(method || 'GET').toUpperCase();
  const p = normalizeApiPath(rawPath);
  const allowed = BLOCKED_ROLE_ALLOWLIST.some(
    (e) => e.path === p && e.methods.includes(m) && (!e.pendingOnly || kind === 'pending'),
  );
  return allowed ? null : kind;
}

// Shared helper: resolve user profile from Firestore, fallback to token
// claims. (Moved verbatim from index.ts; the db is injected so this
// module stays testable.)
export async function resolveUserProfile(
  db: admin.firestore.Firestore,
  decodedToken: any,
): Promise<any> {
  const uid = decodedToken.uid;
  try {
    const userDoc = await db.collection('users').doc(uid).get();
    if (userDoc.exists) {
      const data = userDoc.data() as any;
      const deactivated = isDeactivatedProfile(data);
      return {
        id: uid,
        email: data.email || decodedToken.email,
        role: deactivated ? 'deactivated' : (data.role || 'client'),
        name: data.name || decodedToken.name || decodedToken.email,
        permissions: deactivated ? [] : (data.permissions || (data.role === 'admin' ? ['all'] : ['read'])),
        active: !deactivated,
        firebaseUid: uid,
      };
    }
  } catch (e) {
    console.warn('⚠️ Could not read users collection, using token claims');
  }
  // No Firestore profile yet — treat as client with minimal permissions.
  return {
    id: uid,
    email: decodedToken.email,
    role: 'client',
    name: decodedToken.name || decodedToken.email,
    permissions: ['read'],
    firebaseUid: uid,
  };
}

// Factory: the Express middleware. The db is injected so tests can pass
// a fake. Verifies the caller's Firebase ID token, enforces the
// emergency session cutoff, and populates req.user + req.userProfile.
export function createAuthMiddleware(db: admin.firestore.Firestore) {
  return async function authMiddleware(req: any, res: any, next: any) {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ error: 'No token' });
    try {
      const decoded = await admin.auth().verifyIdToken(authHeader.substring(7));
      // SKY-003 round 6 (P4): enforce the emergency session cutoff
      // BEFORE resolving the profile — a pre-cutoff session must not
      // reach any authenticated API endpoint, including writes.
      if (!isSessionAfterCutoff(decoded)) {
        return res.status(401).json({ error: 'Session expired — please sign in again' });
      }
      req.user = decoded;
      req.userProfile = await resolveUserProfile(db, decoded);
      // Wave25 central block (see blockedRoleReason): deactivated and
      // pending-approval accounts stop here, before any route handler,
      // except the identity/onboarding allowlist. req.user/userProfile
      // stay populated so the allowlisted handlers + logging see who
      // called; the 403 body carries a machine-readable code the UI
      // can branch on without parsing the message.
      const blocked = blockedRoleReason(req.userProfile?.role, req.method, req.path);
      if (blocked === 'deactivated') {
        return res.status(403).json({ error: 'Account is deactivated', code: 'account_deactivated' });
      }
      if (blocked === 'pending') {
        return res.status(403).json({ error: 'Account is pending approval', code: 'account_pending_approval' });
      }
      next();
    } catch {
      return res.status(401).json({ error: 'Invalid token' });
    }
  };
}
