// P0 round 3 (Blocker 5): contact directory routes, extracted from index.ts
// so they can be driven route-level in tests (index.ts boots the whole app
// at import time). Access control lives in ./contactScope.ts.
//
//   GET  /api/contacts                     requireStaff → contactsForCaller
//   POST /api/contacts/list-unclaimed-subs authMiddleware → listUnclaimedSubsForCaller
//   POST /api/contacts/list-mine           authMiddleware → listMineForCaller (P0 round 4, Blocker B)
//   POST /api/contacts                     requireStaff → create (P0 round 4, Blocker E: no
//                                          header/body logging) — registerContactCreateRoute

import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { requireStaff } from '../middleware/rbac';
import { resolveOrgIdForWrite, requestedOrgIdFromReq, TenantAuthError } from '../lib/tenantAuth';
import { contactsForCaller, listUnclaimedSubsForCaller, listMineForCaller, pmContactCreateAllowed, preferredVendorsForCaller } from './contactScope';
import { normalizeRole } from '../middleware/rbac';
import { CONTACT_PROTECTED_FIELDS } from '../middleware/projectScope';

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
      const result = await contactsForCaller(db, req.user.uid, req.userProfile?.role, requestedOrgIdFromReq(req));
      if (result.scope === 'all' && result.contacts.length === 0) {
        res.json(DEFAULT_CONTACTS);
        return;
      }
      res.json(result.contacts);
    } catch (error) {
      if (error instanceof TenantAuthError) { res.status(403).json({ error: error.message }); return; }
      console.error('❌ Firebase Functions get contacts error:', error);
      res.status(500).json({ error: 'Failed to fetch contacts' });
    }
  });

  // Sub-portal claim candidates. Non-GC callers get ONLY the unlinked
  // sub contact(s) whose email exactly matches their verified sign-in
  // email (body.email must equal it). GC/admin keep the bulk list.
  // Preferred vendors for a selection category (designer bid picker).
  app.get('/api/contacts/preferred-vendors', authMiddleware, async (req: any, res: any) => {
    try {
      const result = await preferredVendorsForCaller(db, req.user?.uid, req.userProfile?.role, req.query?.category, requestedOrgIdFromReq(req));
      if (result.ok === false) { res.status(result.status).json({ error: result.error }); return; }
      res.json(result.vendors);
    } catch (error) {
      if (error instanceof TenantAuthError) { res.status(403).json({ error: error.message }); return; }
      console.error('preferred-vendors error:', error);
      res.status(500).json({ error: 'Failed to fetch preferred vendors' });
    }
  });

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
        requestedOrgIdFromReq(req),
      );
      if (!result.ok) {
        const denied = result as { status: number; error: string };
        res.status(denied.status).json({ error: denied.error });
        return;
      }
      res.json({ contacts: result.contacts });
    } catch (e: any) {
      if (e instanceof TenantAuthError) { res.status(403).json({ error: e.message }); return; }
      console.error('[contacts/list-unclaimed-subs]', e);
      res.status(500).json({ error: 'Failed to list contacts' });
    }
  });

  // P0 round 4 (Blocker B): the caller's own contact card(s). Moved out of
  // index.ts. Was: email match regardless of email_verified, contacts linked
  // to a DIFFERENT user included, full contact docs returned. Now:
  //   * linkedUserId == caller uid → always included;
  //   * email / additionalEmails match → ONLY with a VERIFIED token email,
  //     and never a contact linked to another uid;
  //   * rows are the MINE_CONTACT_FIELDS DTO (no notes/taxId/phone/etc.).
  // (No client code calls this route today; kept for the claim UI.)
  app.post('/api/contacts/list-mine', authMiddleware, async (req: any, res: any) => {
    try {
      const contacts = await listMineForCaller(db, {
        uid: req.user?.uid,
        email: req.user?.email,
        emailVerified: req.user?.email_verified,
      });
      res.json({ contacts });
    } catch (e: any) {
      console.error('[contacts/list-mine]', e?.message || e);
      res.status(500).json({ error: 'Failed to list contacts' });
    }
  });
}

/**
 * POST /api/contacts — staff contact create (moved out of index.ts).
 *
 * P0 round 4 (Blocker E): the inline handler logged `req.headers` (the
 * caller's Firebase ID token in Authorization) and the full request body
 * (contact PII) on every call, plus the full doc again before save. Logs now
 * carry only the new doc id and type — never headers, tokens, or the body.
 * Behaviour (validation, role→type mapping, response) is otherwise unchanged.
 */
export function registerContactCreateRoute(
  app: any,
  db: admin.firestore.Firestore,
): void {
  app.post('/api/contacts', requireStaff, async (req: any, res: any) => {
    try {
      const contactData = req.body;

      // Validate that we received actual data
      if (!contactData || typeof contactData !== 'object' || Array.isArray(contactData)) {
        console.warn('[contacts/create] rejected: body is not an object');
        return res.status(400).json({ error: 'Invalid request body - expected JSON object' });
      }

      // Ensure we have required fields
      if (!contactData.name || typeof contactData.name !== 'string' || contactData.name.trim() === '') {
        console.warn('[contacts/create] rejected: missing or invalid name');
        return res.status(400).json({ error: 'Name is required and must be a non-empty string' });
      }

      // Ensure type field exists, map from role if needed
      if (!contactData.type && contactData.role) {
        contactData.type = contactData.role;
      }

      // Default type if none provided
      if (!contactData.type) {
        contactData.type = 'client';
      }

      // Wave 5: PM create only for assigned project(s).
      if (normalizeRole(req.userProfile?.role) === 'projectManager'
        && !(await pmContactCreateAllowed(db, req.user.uid, contactData))) {
        return res.status(403).json({ error: 'PM contacts must belong to an assigned project' });
      }
      const { orgId: _org, ...restContact } = contactData;
      // Wave 6: PM create cannot seed protected identity/compliance fields.
      const safeContact: Record<string, any> = { ...restContact };
      if (normalizeRole(req.userProfile?.role) === 'projectManager') {
        for (const f of CONTACT_PROTECTED_FIELDS) delete safeContact[f];
        delete safeContact.createdBy;
      }
      const contactOrgId = await resolveOrgIdForWrite(db as any, { uid: req.user?.uid, requestedOrgId: requestedOrgIdFromReq(req) });
      const docRef = await db.collection('contacts').add({
        ...safeContact,
        ...(contactOrgId ? { orgId: contactOrgId } : {}),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      });

      const contactDoc = await docRef.get();
      const contact: Record<string, any> = {
        id: contactDoc.id,
        ...contactDoc.data(),
      };

      console.log(`[contacts/create] created contact ${contact.id} (type: ${String(contact.type)})`);
      return res.status(201).json(contact);
    } catch (error) {
      console.error('[contacts/create] error:', (error as Error)?.message || error);
      return res.status(500).json({ error: 'Failed to create contact' });
    }
  });
}
