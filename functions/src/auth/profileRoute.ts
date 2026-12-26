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
import { FieldValue } from 'firebase-admin/firestore';
import { isSessionAfterCutoff } from '../middleware/authMiddleware';
import { resolveUserProfile } from '../middleware/authMiddleware';

export function registerProfileRoute(app: Express, db: admin.firestore.Firestore): void {
  app.post('/api/auth/profile', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'No token provided' });
      }
      const token = authHeader.substring(7);
      const decodedToken = await admin.auth().verifyIdToken(token);
      // SKY-003 round 9 (Issue 2): enforce the emergency session cutoff
      // inside this handler too — it verifies its own token, so it must
      // not depend on the global /api middleware having run first. A
      // pre-cutoff session is rejected with 401 before any role check
      // or write.
      if (!isSessionAfterCutoff(decodedToken)) {
        return res.status(401).json({ error: 'Session expired — please sign in again' });
      }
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
          createdAt: FieldValue.serverTimestamp(),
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
