// Auth exchange + current-user endpoints.
//
// SKY-003 round-9 follow-up (F2, Claude round-9 verification): these
// handlers verified their own Firebase token but could not be
// regression-tested — they lived inline in functions/src/index.ts, which
// boots the whole app at import time (admin.initializeApp() runs at
// import). They are extracted here with NO behavior change — same routes,
// same checks, same registration order — so each gets a direct old-token
// test in functions/src/__tests__/sessionCutoffRoutes.test.ts.
// (The admin-users handlers moved the same way into
// ./adminUsersRoute.ts; POST /api/auth/profile moved in round 6 into
// ./profileRoute.ts.)
//
// POST /api/auth/firebase-exchange exchanges a Firebase ID token carried
// in the REQUEST BODY for the caller's profile. The global /api gate
// only checks the Authorization header token, so the in-handler cutoff
// check on the body token below is the SOLE protection for that token —
// it must never be removed (see the body-token test in
// sessionCutoffRoutes.test.ts).

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { isSessionAfterCutoff, resolveUserProfile } from '../middleware/authMiddleware';

export function registerAuthExchangeRoutes(app: Express, db: admin.firestore.Firestore): void {
  // Authentication endpoints
  app.post('/api/auth/firebase-exchange', async (req: any, res: any) => {
    try {
      const { firebaseToken } = req.body;
      if (!firebaseToken) {
        return res.status(400).json({ error: 'Firebase token required' });
      }
      const decodedToken = await admin.auth().verifyIdToken(firebaseToken);
      // SKY-003 round 9 (Issue 2): enforce the emergency session cutoff
      // inside this handler too — it verifies its own token, so it must
      // not depend on the global /api middleware having run first. A
      // pre-cutoff session is rejected with 401 before any role check
      // or write.
      if (!isSessionAfterCutoff(decodedToken)) {
        return res.status(401).json({ error: 'Session expired — please sign in again' });
      }
      const user = await resolveUserProfile(db, decodedToken);
      console.log(`✅ Firebase token exchange for: ${user.email} (role: ${user.role})`);
      res.json({ user, token: firebaseToken });
    } catch (error) {
      console.error('❌ Firebase token exchange failed:', error);
      res.status(401).json({ error: 'Invalid Firebase token' });
    }
  });

  // GET /api/auth/me and /api/auth/profile both return the current user
  async function handleGetUser(req: any, res: any) {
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
      const user = await resolveUserProfile(db, decodedToken);
      res.json({ user });
    } catch (error) {
      console.error('❌ Auth verification failed:', error);
      res.status(401).json({ error: 'Invalid token' });
    }
  }

  app.get('/api/auth/me', handleGetUser);
  app.get('/api/auth/profile', handleGetUser);
}
