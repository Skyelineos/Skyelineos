// POST /api/sub/link-queue/:id/resolve
//
// Staff-side endpoint to resolve a linkReviewQueue entry (D-012-h).
//
// Actions:
//   - 'link' { contactId } → set users/{queue.userId}.linkedContactId,
//                             set contacts/{contactId}.linkedUserId
//   - 'new_contact' { newContactData? } → create a fresh contact from the
//                                          sub's signup info, link both ways
//   - 'no_match' → just close the queue entry without linking
//
// All actions stamp the queue doc with reviewedBy + reviewedAt + action +
// (resolvedContactId where applicable) and flip status to 'resolved'.
//
// Authorized: gc / projectManager / admin (validated via users/{uid}.role).

import type { Express } from 'express';
import { effectiveRole } from '../middleware/authMiddleware';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { isSessionAfterCutoff } from '../middleware/authMiddleware';
import { roleFromContactRole } from './postSignupLinkRoute';
import { isUsableContact } from '../contacts/archivedContact';
import { resolveOrgIdForWrite, requestedOrgIdFromReq } from '../lib/tenantAuth';

type ResolverAction = 'link' | 'new_contact' | 'no_match';

interface ResolvePayload {
  action: ResolverAction;
  contactId?: string;
  newContactData?: Partial<{
    name: string;
    email: string;
    phone: string;
    company: string;
    trade: string;
    trades: string[];
    role: string;
  }>;
  notes?: string;
}

const STAFF_ROLES = new Set(['gc', 'admin', 'projectManager']);

export function registerLinkQueueResolveRoute(
  app: Express,
  db: admin.firestore.Firestore,
) {
  app.post('/api/sub/link-queue/:id/resolve', async (req: any, res: any) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Sign in required' });
      }
      const decoded = await admin.auth().verifyIdToken(authHeader.substring(7));
      // SKY-003 round 9 (Issue 2): enforce the emergency session cutoff
      // inside this handler too — it verifies its own token, so it must
      // not depend on the global /api middleware having run first. A
      // pre-cutoff session is rejected with 401 before any role check
      // or write.
      if (!isSessionAfterCutoff(decoded)) {
        return res.status(401).json({ error: 'Session expired — please sign in again' });
      }
      const reviewerUid = decoded.uid;

      // Authz: caller must be staff
      const reviewerSnap = await db.collection('users').doc(reviewerUid).get();
      const reviewerRole = reviewerSnap.exists ? effectiveRole(reviewerSnap.data()) : null;
      if (!reviewerRole || !STAFF_ROLES.has(String(reviewerRole))) {
        return res.status(403).json({ error: 'Not authorized to resolve link queue entries' });
      }

      const { id } = req.params;
      const payload = (req.body || {}) as ResolvePayload;
      if (!id || !payload?.action) {
        return res.status(400).json({ error: 'Missing queue id or action' });
      }

      const queueRef = db.collection('linkReviewQueue').doc(id);
      const queueSnap = await queueRef.get();
      if (!queueSnap.exists) {
        return res.status(404).json({ error: 'Queue entry not found' });
      }
      const queue = queueSnap.data() as any;

      if (queue.status !== 'pending') {
        return res.status(409).json({
          error: `Queue entry already resolved (status: ${queue.status})`,
        });
      }

      const subUid: string = queue.userId;
      const now = FieldValue.serverTimestamp();

      // SKY-003 round 6 (P2d): staff approval also upgrades the user's
      // role — the same rule as postSignupLinkRoute's linkContact: a user
      // whose role is still 'client' becomes the approved contact's
      // portal role (sub/designer). Before this, an approved
      // different-email claimant stayed 'client' even though their
      // contact was linked with trusted provenance, so they could not
      // use the sub portal (and the rules' isSub() gate denied them).
      // The upgrade applies ONLY from 'client' — an existing sub,
      // designer, GC, or admin role is never changed here.
      const userSnap = await db.collection('users').doc(subUid).get();
      const currentRole = userSnap.exists ? effectiveRole(userSnap.data()) : null;
      if (currentRole === 'deactivated') {
        return res.status(409).json({ error: 'User is deactivated/archived — reactivate before resolving link' });
      }
      let appliedRole: string | null = currentRole === 'deactivated'
        ? ((userSnap.data() as any)?.role ?? null) : (typeof currentRole === 'string' ? currentRole : null);
      const maybeUpgradeRole = (contactRole: string | undefined) => {
        const newRole = roleFromContactRole(contactRole);
        if (newRole && newRole !== 'client' && currentRole === 'client') {
          appliedRole = newRole;
          return newRole;
        }
        return undefined;
      };

      let resolvedContactId: string | null = null;

      if (payload.action === 'link') {
        if (!payload.contactId) {
          return res.status(400).json({ error: 'Missing contactId for link action' });
        }
        // Verify contact exists
        const contactRef = db.collection('contacts').doc(payload.contactId);
        const contactSnap = await contactRef.get();
        if (!contactSnap.exists) {
          return res.status(404).json({ error: 'Contact not found' });
        }
        // Wave17: archived/blacklisted contact cannot be linked; a PM
        // may not override an existing link to a different uid
        // (GC/admin override stays, audited via linkUpdatedBy).
        if (!isUsableContact(contactSnap.data())) {
          return res.status(409).json({ error: 'Contact is archived or blacklisted — restore it before linking' });
        }
        const existingLink = (contactSnap.data() as any)?.linkedUserId;
        if (existingLink && existingLink !== subUid && !['gc', 'admin'].includes(String(reviewerRole))) {
          return res.status(403).json({ error: 'Only GC/admin can override an existing contact link' });
        }
        // Bidirectional link, transactional with rechecks (wave17
        // TOCTOU): usable + override gate re-evaluated inside the tx.
        // SKY-003 round 5 (Finding 3): staff approval is a trusted
        // provenance — stamp linkedVia 'staff_approved'.
        const ABORT = 'link-queue-tx-abort';
        try {
          await db.runTransaction(async (tx: any) => {
            const queueNow = await tx.get(queueRef);
            if (!queueNow.exists || (queueNow.data() as any)?.status !== 'pending') {
              throw new Error(ABORT);
            }
            const cur = await tx.get(contactRef);
            if (!cur.exists || !isUsableContact(cur.data())) throw new Error(ABORT);
            const linkNow = (cur.data() as any)?.linkedUserId;
            if (linkNow && linkNow !== subUid && !['gc', 'admin'].includes(String(reviewerRole))) {
              throw new Error(ABORT);
            }
            tx.set(contactRef, {
              linkedUserId: subUid,
              linkedVia: 'staff_approved',
              hasPortalAccess: true,
              updatedAt: now,
              linkUpdatedBy: reviewerUid,
            }, { merge: true });
            const userUpdate: Record<string, any> = {
              linkedContactId: payload.contactId,
              updatedAt: now,
              linkUpdatedBy: reviewerUid,
            };
            const upgraded = maybeUpgradeRole((cur.data() as any)?.role);
            if (upgraded) userUpdate.role = upgraded;
            tx.set(db.collection('users').doc(subUid), userUpdate, { merge: true });
          });
        } catch (e: any) {
          if (e?.message === ABORT) {
            return res.status(409).json({ error: 'Contact changed during review — reload and retry' });
          }
          throw e;
        }
        resolvedContactId = payload.contactId;
      } else if (payload.action === 'new_contact') {
        // Use the queue's stored user info as the seed; staff can pass overrides.
        const seed = {
          name: queue.userVendorName || '',
          email: queue.userEmail || '',
          phone: queue.userPhone || '',
          company: queue.userCompany || '',
          role: 'sub',
          isActive: true,
          hasPortalAccess: true,
        };
        // Wave17: newContactData is allowlisted — no role escalation
        // (role canonicalized to sub/designer/client), no linkage,
        // archive/blacklist, org or portal fields from the caller.
        const rawNew = (payload.newContactData || {}) as Record<string, any>;
        const cleanNew: Record<string, any> = {};
        for (const f of ['name', 'email', 'phone', 'company', 'trade']) {
          if (typeof rawNew[f] === 'string') cleanNew[f] = rawNew[f].slice(0, 300);
        }
        if (Array.isArray(rawNew.trades)) {
          cleanNew.trades = rawNew.trades.filter((x: any) => typeof x === 'string').slice(0, 20);
        }
        const cleanRole = roleFromContactRole(rawNew.role);
        if (cleanRole) cleanNew.role = cleanRole;
        const newContactData = { ...seed, ...cleanNew };
        // Builder2: stamp the reviewer's org (validated membership /
        // X-Org-Id selection, same helper as POST /api/contacts).
        // Legacy reviewer with no membership stays unstamped.
        const contactOrgId = await resolveOrgIdForWrite(db as any, {
          uid: reviewerUid,
          requestedOrgId: requestedOrgIdFromReq(req),
        });
        const contactRef = await db.collection('contacts').add({
          ...newContactData,
          ...(contactOrgId ? { orgId: contactOrgId } : {}),
          linkedUserId: subUid,
          linkedVia: 'staff_approved',
          createdAt: now,
          updatedAt: now,
          createdBy: reviewerUid,
        });
        const userUpdate: Record<string, any> = {
          linkedContactId: contactRef.id,
          updatedAt: now,
          linkUpdatedBy: reviewerUid,
        };
        const upgraded = maybeUpgradeRole(newContactData.role);
        if (upgraded) userUpdate.role = upgraded;
        await db.collection('users').doc(subUid).set(userUpdate, { merge: true });
        resolvedContactId = contactRef.id;
      } else if (payload.action === 'no_match') {
        // No-op on user/contact docs; just close out the queue entry.
      } else {
        return res.status(400).json({ error: `Unknown action: ${payload.action}` });
      }

      // Mark queue entry resolved
      await queueRef.set(
        {
          status: 'resolved',
          action: payload.action,
          resolvedContactId,
          reviewerNotes: payload.notes || null,
          reviewedBy: reviewerUid,
          reviewedAt: now,
        },
        { merge: true },
      );

      return res.json({
        ok: true,
        action: payload.action,
        resolvedContactId,
        role: appliedRole,
      });
    } catch (e: any) {
      console.error('link-queue resolve error:', e);
      return res.status(500).json({ error: e?.message || 'Internal error' });
    }
  });
}
