// Subcontractor documentation (W-9 / insurance / agreement) routes.
//
//   GET    /api/contacts/:id/documents        status + short signed URLs
//   POST   /api/contacts/:id/documents        multipart upload (PDF ≤10MB)
//   DELETE /api/contacts/:id/documents/:type  remove file + metadata
//
// Wave 26-A: SubcontractorDocuments.tsx called these routes before they
// existed. Files live ONLY as private Storage objects under
// contact-documents/** (no storage.rules match = client deny; Admin SDK
// writes, signed URLs read). The contact doc stores the storage PATH
// plus allowlisted metadata — never a download/public URL. Legacy
// w9FileUrl/insuranceFileUrl/customAgreementUrl values are purged on
// write and never returned; GET mints a fresh 5-minute signed URL.
//
// Access: admin/gc only (requireGcOnly — a PM is excluded; a W-9 carries
// a tax ID), then callerCanAccessContact for the org dual-read scope.
// Auth itself comes from the global /api gate (req.user/userProfile).

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import multer from 'multer';
import { randomBytes } from 'crypto';
import { requireGcOnly } from '../middleware/rbac';
import { callerCanAccessContact } from './contactScope';
import { requestedOrgIdFromReq, TenantAuthError } from '../lib/tenantAuth';

export const SUB_DOC_TYPES = ['w9', 'insurance', 'agreement'] as const;
export type SubDocType = (typeof SUB_DOC_TYPES)[number];

const MAX_BYTES = 10 * 1024 * 1024;
const SIGNED_URL_TTL_MS = 5 * 60 * 1000; // short-lived; W-9 is sensitive

/** Contact-doc legacy flag / compliance key / user-mirror per type. */
const TYPE_META: Record<SubDocType, {
  flag: string; urlField: string; complianceKey: string; userFlag: string;
}> = {
  w9: { flag: 'w9Uploaded', urlField: 'w9FileUrl', complianceKey: 'w9', userFlag: 'w9Filed' },
  insurance: {
    flag: 'insuranceUploaded', urlField: 'insuranceFileUrl',
    complianceKey: 'coi', userFlag: 'insuranceCurrent',
  },
  agreement: {
    flag: 'agreementSigned', urlField: 'customAgreementUrl',
    complianceKey: 'agreement', userFlag: 'agreementSigned',
  },
};

export interface SubDocEntry {
  storagePath: string;
  fileName: string;
  sizeBytes: number;
  mimeType: string;
  uploadedAt: string; // ISO
  uploadedBy: string;
}

/** PDF only: declared type AND magic bytes (a renamed file must fail). */
export function isPdfUpload(file: { mimetype?: string; buffer?: Buffer }): boolean {
  if (!file?.buffer || file.buffer.length < 5) return false;
  if (file.mimetype !== 'application/pdf') return false;
  return file.buffer.subarray(0, 5).toString('latin1') === '%PDF-';
}

function entryFor(contact: Record<string, any>, type: SubDocType): SubDocEntry | null {
  const own = contact?.subcontractorDocuments?.[type];
  if (own && typeof own.storagePath === 'string' && own.storagePath) return own;
  // Sub self-service compliance uploads (compliance/uploadRoute.ts)
  // record the same kind of entry under compliance.{w9|coi|agreement}.
  const legacy = contact?.compliance?.[TYPE_META[type].complianceKey];
  if (legacy && typeof legacy.storagePath === 'string' && legacy.storagePath) {
    return {
      storagePath: legacy.storagePath,
      fileName: legacy.fileName || `${type}.pdf`,
      sizeBytes: Number(legacy.sizeBytes) || 0,
      mimeType: legacy.mimeType || 'application/pdf',
      uploadedAt: typeof legacy.uploadedAt === 'string' ? legacy.uploadedAt : '',
      uploadedBy: legacy.uploadedBy || '',
    };
  }
  return null;
}

function isUploaded(contact: Record<string, any>, type: SubDocType): boolean {
  return !!entryFor(contact, type) || contact?.[TYPE_META[type].flag] === true;
}

function allUploaded(contact: Record<string, any>): boolean {
  return SUB_DOC_TYPES.every((t) => isUploaded(contact, t));
}

function toIso(v: any): string | null {
  if (!v) return null;
  if (typeof v === 'string') return v;
  if (typeof v?.toDate === 'function') return v.toDate().toISOString();
  if (v instanceof Date) return v.toISOString();
  return null;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1 },
});

export interface SubDocDeps {
  /** Injectable for tests; defaults to the Admin SDK default bucket. */
  getBucket?: () => any;
}

export function registerSubcontractorDocumentsRoutes(
  app: Express,
  db: admin.firestore.Firestore,
  deps: SubDocDeps = {},
): void {
  const bucket = () => (deps.getBucket ? deps.getBucket() : admin.storage().bucket());

  /** Load contact + enforce org scope and subcontractor-ness. */
  async function loadContact(req: any, res: any) {
    const contactId = String(req.params.id || '');
    if (!/^[A-Za-z0-9_-]+$/.test(contactId)) {
      res.status(400).json({ error: 'Invalid contact id' });
      return null;
    }
    const ref = db.collection('contacts').doc(contactId);
    const snap = await ref.get();
    if (!snap.exists) {
      res.status(404).json({ error: 'Contact not found' });
      return null;
    }
    const contact = (snap.data() || {}) as Record<string, any>;
    const ok = await callerCanAccessContact(
      db, req.user?.uid, req.userProfile?.role, contactId, contact,
      requestedOrgIdFromReq(req),
    );
    if (!ok) {
      res.status(404).json({ error: 'Contact not found' });
      return null;
    }
    const kind = String(contact.role || contact.type || '').toLowerCase();
    if (!['subcontractor', 'sub', 'vendor'].includes(kind)) {
      res.status(400).json({ error: 'Contact is not a subcontractor' });
      return null;
    }
    return { contactId, ref, contact };
  }

  async function statusPayload(contact: Record<string, any>) {
    const urls: Record<SubDocType, string | null> = {
      w9: null, insurance: null, agreement: null,
    };
    for (const type of SUB_DOC_TYPES) {
      const entry = entryFor(contact, type);
      if (!entry) continue;
      try {
        const [url] = await bucket().file(entry.storagePath).getSignedUrl({
          action: 'read',
          expires: Date.now() + SIGNED_URL_TTL_MS,
        });
        urls[type] = url;
      } catch (e) {
        console.warn('[subDocs] signed URL failed', type, (e as Error)?.message);
      }
    }
    return {
      w9Uploaded: isUploaded(contact, 'w9'),
      insuranceUploaded: isUploaded(contact, 'insurance'),
      agreementSigned: isUploaded(contact, 'agreement'),
      // Fresh short-lived signed URLs (never a stored/public URL).
      w9FileUrl: urls.w9,
      insuranceFileUrl: urls.insurance,
      customAgreementUrl: urls.agreement,
      documentationCompletedAt: toIso(contact.documentationCompletedAt),
      signedUrlExpiresInSeconds: SIGNED_URL_TTL_MS / 1000,
    };
  }

  /** documentationCompletedAt: set when the last required doc lands,
   *  cleared when any doc is removed. Returns the value to store. */
  function completedAtValue(contact: Record<string, any>): any {
    if (!allUploaded(contact)) return admin.firestore.FieldValue.delete();
    return contact.documentationCompletedAt
      || admin.firestore.FieldValue.serverTimestamp();
  }

  /** Mirror the award-gate flag on the linked user doc, if any. */
  async function mirrorUserFlag(contact: Record<string, any>, type: SubDocType, value: boolean) {
    const uid = contact.linkedUserId;
    if (typeof uid !== 'string' || !uid) return;
    // On removal, a surviving self-service compliance entry still
    // satisfies the gate — don't clear the flag out from under it.
    if (!value && contact?.compliance?.[TYPE_META[type].complianceKey]?.storagePath
      && !contact?.subcontractorDocuments?.[type]) return;
    try {
      await db.collection('users').doc(uid).set(
        {
          [TYPE_META[type].userFlag]: value,
          complianceUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    } catch (e) {
      console.warn('[subDocs] user flag mirror failed', (e as Error)?.message);
    }
  }

  app.get('/api/contacts/:id/documents', requireGcOnly, async (req: any, res: any) => {
    try {
      const loaded = await loadContact(req, res);
      if (!loaded) return;
      return res.json(await statusPayload(loaded.contact));
    } catch (err) {
      if (err instanceof TenantAuthError) return res.status(403).json({ error: err.message });
      console.error('[subDocs] GET error:', (err as Error)?.message);
      return res.status(500).json({ error: 'Failed to load documents' });
    }
  });

  app.post(
    '/api/contacts/:id/documents',
    requireGcOnly,
    (req: any, res: any, next: any) => {
      upload.single('file')(req, res, (err: any) => {
        if (err) {
          return res.status(400).json({
            error: err.code === 'LIMIT_FILE_SIZE'
              ? 'File is too large (max 10MB)'
              : 'Could not read the uploaded file',
          });
        }
        return next();
      });
    },
    async (req: any, res: any) => {
      let storagePath: string | null = null;
      try {
        const type = String(req.body?.documentType || '') as SubDocType;
        if (!SUB_DOC_TYPES.includes(type)) {
          return res.status(400).json({
            error: `documentType must be one of: ${SUB_DOC_TYPES.join(', ')}`,
          });
        }
        const file = req.file;
        if (!file) return res.status(400).json({ error: 'No file provided' });
        if (!isPdfUpload(file)) {
          return res.status(400).json({ error: 'Only PDF files are accepted' });
        }
        const loaded = await loadContact(req, res);
        if (!loaded) return;
        const { contactId, ref, contact } = loaded;

        const orgSegment = typeof contact.orgId === 'string'
          && /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(contact.orgId)
          ? contact.orgId : 'legacy';
        storagePath = `contact-documents/${orgSegment}/${contactId}/`
          + `${type}-${Date.now()}-${randomBytes(6).toString('hex')}.pdf`;
        const entry: SubDocEntry = {
          storagePath,
          fileName: String(file.originalname || `${type}.pdf`).slice(0, 200),
          sizeBytes: file.size,
          mimeType: 'application/pdf',
          uploadedAt: new Date().toISOString(),
          uploadedBy: req.user.uid,
        };
        await bucket().file(storagePath).save(file.buffer, {
          contentType: 'application/pdf',
          metadata: { metadata: { uploaderUid: req.user.uid, contactId, documentType: type } },
        });

        const previous = entryFor(contact, type);
        const nextContact = {
          ...contact,
          subcontractorDocuments: { ...(contact.subcontractorDocuments || {}), [type]: entry },
          [TYPE_META[type].flag]: true,
        };
        await ref.update({
          subcontractorDocuments: nextContact.subcontractorDocuments,
          [TYPE_META[type].flag]: true,
          // Purge any legacy stored URL: paths only, signed on read.
          [TYPE_META[type].urlField]: admin.firestore.FieldValue.delete(),
          documentationCompletedAt: completedAtValue(nextContact),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedBy: req.user.uid,
        });
        storagePath = null; // committed; no rollback
        if (previous && previous.storagePath !== entry.storagePath) {
          await bucket().file(previous.storagePath).delete().catch(() => {});
        }
        await mirrorUserFlag(contact, type, true);
        return res.json({
          success: true,
          documentType: type,
          ...(await statusPayload({
            ...nextContact,
            documentationCompletedAt: allUploaded(nextContact)
              ? (contact.documentationCompletedAt || entry.uploadedAt)
              : null,
          })),
        });
      } catch (err) {
        if (storagePath) await bucket().file(storagePath).delete().catch(() => {});
        if (err instanceof TenantAuthError) return res.status(403).json({ error: err.message });
        console.error('[subDocs] POST error:', (err as Error)?.message);
        return res.status(500).json({ error: 'Failed to upload document' });
      }
    },
  );

  app.delete(
    '/api/contacts/:id/documents/:type',
    requireGcOnly,
    async (req: any, res: any) => {
      try {
        const type = String(req.params.type || '') as SubDocType;
        if (!SUB_DOC_TYPES.includes(type)) {
          return res.status(400).json({
            error: `type must be one of: ${SUB_DOC_TYPES.join(', ')}`,
          });
        }
        const loaded = await loadContact(req, res);
        if (!loaded) return;
        const { ref, contact } = loaded;
        const entry = entryFor(contact, type);
        if (!entry && !isUploaded(contact, type)) {
          return res.status(404).json({ error: 'Document not found' });
        }
        if (entry) {
          await bucket().file(entry.storagePath).delete().catch((e: any) => {
            if (e?.code !== 404) throw e;
          });
        }
        const docs = { ...(contact.subcontractorDocuments || {}) };
        delete docs[type];
        const nextContact = {
          ...contact,
          subcontractorDocuments: docs,
          [TYPE_META[type].flag]: false,
        };
        await ref.update({
          subcontractorDocuments: docs,
          [TYPE_META[type].flag]: false,
          [TYPE_META[type].urlField]: admin.firestore.FieldValue.delete(),
          documentationCompletedAt: completedAtValue(nextContact),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          updatedBy: req.user.uid,
        });
        await mirrorUserFlag(contact, type, false);
        return res.json({
          success: true,
          documentType: type,
          ...(await statusPayload({ ...nextContact, documentationCompletedAt: null })),
        });
      } catch (err) {
        if (err instanceof TenantAuthError) return res.status(403).json({ error: err.message });
        console.error('[subDocs] DELETE error:', (err as Error)?.message);
        return res.status(500).json({ error: 'Failed to remove document' });
      }
    },
  );
}
