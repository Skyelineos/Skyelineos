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
      next();
    } catch {
      return res.status(401).json({ error: 'Invalid token' });
    }
  };
}
