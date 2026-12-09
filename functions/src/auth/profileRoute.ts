// POST /api/auth/profile
//
// Creates the caller's Firestore user profile on first sign-in.
//
// SKY-003 round 6 (Priority 1, ChatGPT fifth review — CRITICAL): the old
// inline handler in index.ts accepted `role` straight from the request
// body and wrote it with the Admin SDK, bypassing every Firestore rule —
// a fresh account could request `admin` and get permissions ['all'].
// That endpoint is now CLOSED to role injection: it creates ONLY a plain
// client profile (role 'client', permissions ['read']) and NEVER reads a
// role from the request body. Sub/designer roles come only from the
// trusted paths — a verified contact match or a server-issued invite via
// POST /api/sub/post-signup-link, or an admin action — never from this
// endpoint. An existing profile is never modified here (role upgrades
// happen only through those trusted paths).
//
// Caller audit (2026-12-09): NO client code calls POST /api/auth/profile
// — the client reads its profile via GET /api/auth/me and writes its
// user doc directly through the Firestore SDK (AuthContext/SignIn, gated
// by the round-4/round-5 users rules). This endpoint is retained as the
// plain-client creator for first sign-in flows that need a server-side
// profile row; nothing legitimate needs a privileged role through it.
//
// Extracted from index.ts into this module so it can be regression-tested
// without importing index.ts (which boots the whole app at import time).

import type { Express } from 'express';
import * as admin from 'firebase-admin';

// Shared helper: resolve user profile from Firestore, fallback to token
// claims. Same logic as the helper previously inline in index.ts; the db
// is injected so this module stays testable. (SKY-003 round 6, P4 will
// unify this with the auth-middleware copy.)
async function resolveUserProfile(
  db: admin.firestore.Firestore,
  decodedToken: any,
): Promise<any> {
  const uid = decodedToken.uid;
  try {
    const userDoc = await db.collection('users').doc(uid).get();
    if (userDoc.exists) {
      const data = userDoc.data() as any;
      return {
        id: uid,
        email: data.email || decodedToken.email,
        role: data.role || 'client',
        name: data.name || decodedToken.name || decodedToken.email,
        permissions: data.permissions || (data.role === 'admin' ? ['all'] : ['read']),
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

export function registerProfileRoute(app: Express, db: admin.firestore.Firestore): void {
  app.post('/api/auth/profile', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'No token provided' });
      }
      const token = authHeader.substring(7);
      const decodedToken = await admin.auth().verifyIdToken(token);
      const uid = decodedToken.uid;
      // SKY-003 round 6 (P1): NEVER accept a role from the request body.
      // The body may carry a display name only. A fresh profile is always
      // a plain client; privileged roles come only from the trusted
      // server paths (verified contact / invite / admin).
      const { name } = (req.body || {}) as { name?: string };

      const userRef = db.collection('users').doc(uid);
      const existing = await userRef.get();
      if (!existing.exists) {
        await userRef.set({
          email: decodedToken.email,
          name: name || decodedToken.name || decodedToken.email,
          role: 'client',
          permissions: ['read'],
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
      const updated = await resolveUserProfile(db, decodedToken);
      res.json({ user: updated });
    } catch (error) {
      console.error('❌ Profile update failed:', error);
      res.status(500).json({ error: 'Failed to update profile' });
    }
  });
}
