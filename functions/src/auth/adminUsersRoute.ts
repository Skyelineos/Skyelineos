// Admin user-management endpoints (GET / PATCH role / DELETE).
//
// SKY-003 round-9 follow-up (F2, Claude round-9 verification): these
// handlers verified their own Firebase token but could not be
// regression-tested — they lived inline in functions/src/index.ts, which
// boots the whole app at import time (admin.initializeApp() runs at
// import). They are extracted here with NO behavior change — same routes,
// same checks, same registration order — so each gets a direct old-token
// test in functions/src/__tests__/sessionCutoffRoutes.test.ts.
// (The auth-exchange handlers moved the same way into
// ./authExchangeRoute.ts; POST /api/auth/profile moved in round 6 into
// ./profileRoute.ts.)

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { isSessionAfterCutoff, resolveUserProfile } from '../middleware/authMiddleware';

export function registerAdminUsersRoutes(app: Express, db: admin.firestore.Firestore): void {
  // GET /api/admin/users — list all users from Firestore
  app.get('/api/admin/users', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ error: 'No token' });
      const decoded = await admin.auth().verifyIdToken(authHeader.substring(7));
      // SKY-003 round 9 (Issue 2): enforce the emergency session cutoff
      // inside this handler too — it verifies its own token, so it must
      // not depend on the global /api middleware having run first. A
      // pre-cutoff session is rejected with 401 before any role check
      // or write.
      if (!isSessionAfterCutoff(decoded)) {
        return res.status(401).json({ error: 'Session expired — please sign in again' });
      }
      const caller = await resolveUserProfile(db, decoded);
      // Per docs/decisions.md §D-001: projectManager is GC's delegate for project-operational work
      // including sub management. Listing users (for assignment to projects, contracts, etc.) is operational.
      if (caller.role !== 'admin' && caller.role !== 'gc' && caller.role !== 'projectManager') {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const snapshot = await db.collection('users').get();
      const users = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data(),
        createdAt: doc.data().createdAt?.toDate?.()?.toISOString() || null,
        updatedAt: doc.data().updatedAt?.toDate?.()?.toISOString() || null,
      }));
      res.json(users);
    } catch (error) {
      console.error('❌ admin/users error:', error);
      res.status(500).json({ error: 'Failed to fetch users' });
    }
  });

  // PATCH /api/admin/users/:uid/role — update a user's role (approve pending_gc → gc, etc.)
  app.patch('/api/admin/users/:uid/role', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ error: 'No token' });
      const decoded = await admin.auth().verifyIdToken(authHeader.substring(7));
      // SKY-003 round 9 (Issue 2): enforce the emergency session cutoff
      // inside this handler too — it verifies its own token, so it must
      // not depend on the global /api middleware having run first. A
      // pre-cutoff session is rejected with 401 before any role check
      // or write.
      if (!isSessionAfterCutoff(decoded)) {
        return res.status(401).json({ error: 'Session expired — please sign in again' });
      }
      const caller = await resolveUserProfile(db, decoded);
      if (caller.role !== 'admin') {
        return res.status(403).json({ error: 'Only admins can change roles' });
      }
      const { uid } = req.params;
      const { role } = req.body;
      const allowed = ['admin', 'gc', 'projectManager', 'client', 'sub', 'designer', 'pending_gc'];
      if (!allowed.includes(role)) return res.status(400).json({ error: 'Invalid role' });
      // PM is GC's project-operational delegate (docs/decisions.md §D-001). It gets
      // read+write like gc; the billing/settings/contract carve-outs are enforced
      // at the data layer by isGCOnly() in firestore.rules, not by this string.
      const permissions = role === 'admin'
        ? ['all']
        : (role === 'gc' || role === 'projectManager') ? ['read', 'write']
        : ['read'];
      await db.collection('users').doc(uid).update({
        role,
        permissions,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
      res.json({ success: true, uid, role });
    } catch (error) {
      console.error('❌ admin/users role update error:', error);
      res.status(500).json({ error: 'Failed to update role' });
    }
  });

  // DELETE /api/admin/users/:uid — delete user from Auth + Firestore (admin only)
  app.delete('/api/admin/users/:uid', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ error: 'No token' });
      const decoded = await admin.auth().verifyIdToken(authHeader.substring(7));
      // SKY-003 round 9 (Issue 2): enforce the emergency session cutoff
      // inside this handler too — it verifies its own token, so it must
      // not depend on the global /api middleware having run first. A
      // pre-cutoff session is rejected with 401 before any role check
      // or write.
      if (!isSessionAfterCutoff(decoded)) {
        return res.status(401).json({ error: 'Session expired — please sign in again' });
      }
      const caller = await resolveUserProfile(db, decoded);
      if (caller.role !== 'admin') return res.status(403).json({ error: 'Only admins can delete users' });
      const { uid } = req.params;
      await admin.auth().deleteUser(uid);
      await db.collection('users').doc(uid).delete();
      res.json({ success: true, uid });
    } catch (error) {
      console.error('❌ admin/users delete error:', error);
      res.status(500).json({ error: 'Failed to delete user' });
    }
  });
}
