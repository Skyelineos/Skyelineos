// P0 round 3 (Blocker 5): contact directory routes, extracted from index.ts
// so they can be driven route-level in tests (index.ts boots the whole app
// at import time). Access control lives in ./contactScope.ts.
//
//   GET  /api/contacts                     requireStaff → contactsForCaller
//   POST /api/contacts/list-unclaimed-subs authMiddleware → listUnclaimedSubsForCaller

import type * as admin from 'firebase-admin';
import { requireStaff } from '../middleware/rbac';
import { contactsForCaller, listUnclaimedSubsForCaller } from './contactScope';

// Placeholder directory shown to GC/admin on an empty install (legacy
// behavior, unchanged). Never shown to a PM.
const DEFAULT_CONTACTS = [
  {
    id: '1',
    name: 'ABC Construction',
    type: 'subcontractor',
    role: 'subcontractor',
    trade: 'Electrical',
    email: 'contact@abcconstruction.com',
    phone: '(555) 123-4567',
    associatedProjects: [],
    tags: [],
    trades: ['Electrical'],
  },
  {
    id: '2',
    name: 'Johnson Family',
    type: 'client',
    role: 'client',
    email: 'johnsons@email.com',
    phone: '(555) 987-6543',
    associatedProjects: [],
    tags: [],
    trades: [],
  },
];

export function registerContactDirectoryRoutes(
  app: any,
  db: admin.firestore.Firestore,
  authMiddleware: any,
): void {
  // GC/admin: the full CRM directory (unchanged). PM: only contacts tied to
  // their assigned projects, directory fields only. Client/designer/sub:
  // 403 at requireStaff.
  app.get('/api/contacts', requireStaff, async (req: any, res: any) => {
    try {
      const result = await contactsForCaller(db, req.user.uid, req.userProfile?.role);
      if (result.scope === 'all' && result.contacts.length === 0) {
        res.json(DEFAULT_CONTACTS);
        return;
      }
      res.json(result.contacts);
    } catch (error) {
      console.error('❌ Firebase Functions get contacts error:', error);
      res.status(500).json({ error: 'Failed to fetch contacts' });
    }
  });

  // Sub-portal claim candidates. Non-GC callers get ONLY the unlinked
  // sub contact(s) whose email exactly matches their verified sign-in
  // email (body.email must equal it). GC/admin keep the bulk list.
  app.post('/api/contacts/list-unclaimed-subs', authMiddleware, async (req: any, res: any) => {
    try {
      const result = await listUnclaimedSubsForCaller(
        db,
        {
          uid: req.user?.uid,
          role: req.userProfile?.role,
          email: req.user?.email,
          emailVerified: req.user?.email_verified,
        },
        req.body?.email,
      );
      if (!result.ok) {
        const denied = result as { status: number; error: string };
        res.status(denied.status).json({ error: denied.error });
        return;
      }
      res.json({ contacts: result.contacts });
    } catch (e: any) {
      console.error('[contacts/list-unclaimed-subs]', e);
      res.status(500).json({ error: 'Failed to list contacts' });
    }
  });
}
