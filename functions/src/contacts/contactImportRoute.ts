// Wave 25-B: POST /api/contacts/import — CSV contact import.
//
// GC/admin only (bulk directory write; a PM's contact create is scoped
// to assigned projects, which a bulk file cannot express). Rows whose
// email already exists in the caller's org scope are skipped and
// reported, never duplicated or overwritten. Response reports real
// counts: { created, skippedDuplicates, errors } — the modal shows
// them instead of reloading the page on any 200.

import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import multer from 'multer';
import { requireGcOnly } from '../middleware/rbac';
import {
  resolveCallerOrgId,
  requestedOrgIdFromReq,
  TenantAuthError,
  LEGACY_ORG_ID,
} from '../lib/tenantAuth';
import { parseContactImportCsv } from './contactImport';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
});

export function registerContactImportRoute(app: any, db: admin.firestore.Firestore): void {
  app.post(
    '/api/contacts/import',
    requireGcOnly,
    (req: any, res: any, next: any) => {
      upload.single('file')(req, res, (err: any) => {
        if (err) {
          return res.status(400).json({
            error: err.code === 'LIMIT_FILE_SIZE' ? 'File is too large (max 2MB)' : 'Could not read the uploaded file',
          });
        }
        return next();
      });
    },
    async (req: any, res: any) => {
      try {
        const file = req.file;
        if (!file) return res.status(400).json({ error: 'No file provided' });
        const name = String(file.originalname || '').toLowerCase();
        if (!name.endsWith('.csv') && file.mimetype !== 'text/csv') {
          return res.status(400).json({
            error: 'Only CSV files can be imported. Save the spreadsheet as CSV and try again.',
          });
        }
        const { contacts, errors } = parseContactImportCsv(file.buffer.toString('utf8'));
        if (contacts.length === 0) {
          return res.status(400).json({
            error: errors[0]?.error || 'No importable contacts found',
            created: 0, skippedDuplicates: 0, errors,
          });
        }

        const orgId = await resolveCallerOrgId(db as any, req.user?.uid, requestedOrgIdFromReq(req));

        // Existing emails in scope, for duplicate skipping. Dual-read:
        // legacy caller (orgId null) sees legacy docs; the legacy org
        // sees legacy + its own; any other org sees only its own.
        const snap = await db.collection('contacts').select('email', 'orgId').get();
        const existing = new Set<string>();
        for (const doc of snap.docs) {
          const d = doc.data() as any;
          const docOrg = typeof d.orgId === 'string' && d.orgId ? d.orgId : null;
          const inScope = orgId === null
            ? docOrg === null || docOrg === LEGACY_ORG_ID
            : orgId === LEGACY_ORG_ID
              ? docOrg === null || docOrg === LEGACY_ORG_ID
              : docOrg === orgId;
          if (inScope && typeof d.email === 'string' && d.email) {
            existing.add(d.email.toLowerCase());
          }
        }

        let created = 0;
        let skippedDuplicates = 0;
        const seenInFile = new Set<string>();
        for (const contact of contacts) {
          if (contact.email) {
            if (existing.has(contact.email) || seenInFile.has(contact.email)) {
              skippedDuplicates++;
              continue;
            }
            seenInFile.add(contact.email);
          }
          await db.collection('contacts').add({
            ...contact,
            associatedProjects: [],
            tags: [],
            ...(orgId ? { orgId } : {}),
            importedBy: req.user?.uid || null,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
          created++;
        }
        console.log(`[contacts/import] created=${created} skippedDuplicates=${skippedDuplicates} rowErrors=${errors.length}`);
        return res.json({ success: true, created, skippedDuplicates, errors });
      } catch (err) {
        if (err instanceof TenantAuthError) return res.status(403).json({ error: err.message });
        console.error('[contacts/import] error:', (err as Error)?.message);
        return res.status(500).json({ error: 'Failed to import contacts' });
      }
    },
  );
}
