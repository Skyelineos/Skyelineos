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
//
// Two records can back one document type (Claude NO-GO fix, PR #171):
//   own        contacts/{id}.subcontractorDocuments.{type} — staff upload
//              here, object under contact-documents/<org>/<contactId>/
//   compliance contacts/{id}.compliance.{w9|coi|agreement} — sub
//              self-service (compliance/uploadRoute.ts), object under
//              projects/<projectId>/compliance/<contactId>/
// Coherence rules so no pointer ever outlives its object (or vice versa
// in a way that resurrects a dead signed URL):
//   - A stored path is signed/deleted ONLY if it sits under the prefix
//     expected for THIS contact + type (own: contact-documents/<org or
//     legacy>/<contactId>/<type>-…; compliance: the uploadRoute shape).
//     A tampered/foreign path is never signed and its object is never
//     deleted by us; the pointer itself is cleared on DELETE/POST.
//   - POST (staff replace) supersedes both records: the compliance
//     pointer is cleared in the same Firestore update that writes the
//     new own entry (a COI expiresAt is carried into the own entry),
//     and only then are the replaced objects deleted, best-effort.
//   - DELETE removes the own record when one exists; a surviving valid
//     compliance record still satisfies the doc, so flags / user mirror
//     / documentationCompletedAt stay set and the response signs the
//     compliance object (delete again to clear that record too). When
//     ONLY the compliance record exists, staff DELETE clears that entry
//     and the flags together, deleting its object iff the path is under
//     the known compliance prefix for this contact.
//   - Firestore is always updated BEFORE any object deletion, so a
//     failed delete orphans an object instead of leaving a dead pointer
//     with flags still true.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
// Modular FieldValue, NOT admin.firestore.FieldValue: the functions
// emulator proxies firebase-admin and returns admin.firestore as a
// bound function, which drops the statics Object.assign'ed onto it —
// admin.firestore.FieldValue is undefined there (Wave27 smoke: POST
// 500 'Cannot read properties of undefined (reading delete)' at the
// ref.update literal, after the Storage save had already succeeded).
// Production is unaffected, which is why only the emulator caught it.
import { FieldValue } from 'firebase-admin/firestore';
import multer from 'multer';
import { randomBytes } from 'crypto';
import { Readable } from 'stream';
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
  /** COI expiry carried over when a staff upload supersedes a
   *  self-service compliance record (the award gate's user-doc mirror
   *  is left untouched; this keeps the date on the contact too). */
  expiresAt?: string;
}

/** PDF only: declared type AND magic bytes (a renamed file must fail). */
export function isPdfUpload(file: { mimetype?: string; buffer?: Buffer }): boolean {
  if (!file?.buffer || file.buffer.length < 5) return false;
  if (file.mimetype !== 'application/pdf') return false;
  return file.buffer.subarray(0, 5).toString('latin1') === '%PDF-';
}

function orgSegmentFor(contact: Record<string, any>): string {
  return typeof contact?.orgId === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(contact.orgId)
    ? contact.orgId : 'legacy';
}

/** Own-record path must be exactly the tree this route writes for this
 *  contact + type. The org segment may be the contact's current org or
 *  'legacy' (written before the org backfill); any other org's tree —
 *  or another contact's — is refused for sign/delete. */
export function isOwnDocPath(
  storagePath: unknown,
  contact: Record<string, any>,
  contactId: string,
  type: SubDocType,
): boolean {
  if (typeof storagePath !== 'string') return false;
  const parts = storagePath.split('/');
  if (parts.length !== 4) return false;
  const [tree, org, cid, leaf] = parts;
  if (tree !== 'contact-documents' || cid !== contactId) return false;
  if (org !== orgSegmentFor(contact) && org !== 'legacy') return false;
  return new RegExp(`^${type}-[A-Za-z0-9-]+\\.pdf$`).test(leaf);
}

/** Compliance-record path must match the shape compliance/uploadRoute.ts
 *  registers for THIS contact + type:
 *  projects/<projectId>/compliance/<contactId>/<key>-<ts>.<ext>
 *  (projectId is not stored on the entry, so any single safe segment). */
export function isComplianceDocPath(
  storagePath: unknown,
  contactId: string,
  type: SubDocType,
): boolean {
  if (typeof storagePath !== 'string') return false;
  const key = TYPE_META[type].complianceKey;
  return new RegExp(
    `^projects/[A-Za-z0-9][A-Za-z0-9_-]*/compliance/${contactId}/${key}-\\d+\\.[a-z0-9]+$`,
  ).test(storagePath);
}

/** Raw stored entries, unvalidated (DELETE must still clear a pointer
 *  whose path is invalid — it just must not sign/delete that object). */
function rawOwnEntry(contact: Record<string, any>, type: SubDocType): any | null {
  const own = contact?.subcontractorDocuments?.[type];
  return own && typeof own.storagePath === 'string' && own.storagePath ? own : null;
}
function rawComplianceEntry(contact: Record<string, any>, type: SubDocType): any | null {
  const entry = contact?.compliance?.[TYPE_META[type].complianceKey];
  return entry && typeof entry.storagePath === 'string' && entry.storagePath ? entry : null;
}

/** The entry GET may sign: own first, then compliance — each only when
 *  its stored path is under the expected prefix for this contact. An
 *  invalid own path falls through to a valid compliance record rather
 *  than signing (or hiding behind) a foreign object. */
function entryFor(
  contact: Record<string, any>,
  contactId: string,
  type: SubDocType,
): SubDocEntry | null {
  const own = rawOwnEntry(contact, type);
  if (own && isOwnDocPath(own.storagePath, contact, contactId, type)) return own;
  const legacy = rawComplianceEntry(contact, type);
  if (legacy && isComplianceDocPath(legacy.storagePath, contactId, type)) {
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

function isUploaded(
  contact: Record<string, any>,
  contactId: string,
  type: SubDocType,
): boolean {
  return !!entryFor(contact, contactId, type) || contact?.[TYPE_META[type].flag] === true;
}

function allUploaded(contact: Record<string, any>, contactId: string): boolean {
  return SUB_DOC_TYPES.every((t) => isUploaded(contact, contactId, t));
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

/** Multipart parse that works in both Cloud Functions worlds.
 *  Gen2 (firebase-functions/v2 onRequest, this app) leaves a
 *  multipart/form-data body as a readable stream — the global
 *  express.json/urlencoded parsers skip it — so multer/busboy reads it
 *  directly, the same pattern feedback/contactImport/companySettings
 *  already ship. But if the runtime ever buffers the body first (gen1
 *  style: stream consumed, bytes on req.rawBody), multer on the spent
 *  stream would hang/fail; replay rawBody through multer instead.
 *  Either way the same size/file limits and error mapping apply. */
export function parseSubDocUpload(req: any, res: any, next: any): void {
  const done = (err: any) => {
    if (err) {
      return res.status(400).json({
        error: err.code === 'LIMIT_FILE_SIZE'
          ? 'File is too large (max 10MB)'
          : 'Could not read the uploaded file',
      });
    }
    return next();
  };
  const contentType = String(req.headers?.['content-type'] || '');
  if (Buffer.isBuffer(req.rawBody) && req.rawBody.length > 0
    && /^multipart\/form-data\b/i.test(contentType)) {
    const replay: any = Readable.from([req.rawBody]);
    // content-length restated: multer's type-is check requires a body
    // header, and a buffering runtime may have dropped the original.
    replay.headers = { ...req.headers, 'content-length': String(req.rawBody.length) };
    upload.single('file')(replay, res, (err: any) => {
      if (!err) {
        req.file = replay.file;
        req.body = replay.body;
      }
      done(err);
    });
    return;
  }
  upload.single('file')(req, res, done);
}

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

  async function statusPayload(contact: Record<string, any>, contactId: string) {
    const urls: Record<SubDocType, string | null> = {
      w9: null, insurance: null, agreement: null,
    };
    for (const type of SUB_DOC_TYPES) {
      const entry = entryFor(contact, contactId, type);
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
      w9Uploaded: isUploaded(contact, contactId, 'w9'),
      insuranceUploaded: isUploaded(contact, contactId, 'insurance'),
      agreementSigned: isUploaded(contact, contactId, 'agreement'),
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
  function completedAtValue(contact: Record<string, any>, contactId: string): any {
    if (!allUploaded(contact, contactId)) return FieldValue.delete();
    return contact.documentationCompletedAt
      || FieldValue.serverTimestamp();
  }

  /** Mirror the award-gate flag on the linked user doc, if any. The
   *  caller passes the FINAL uploaded state (after any surviving
   *  compliance record is accounted for), so the mirror can never
   *  disagree with the contact flags. */
  async function mirrorUserFlag(contact: Record<string, any>, type: SubDocType, value: boolean) {
    const uid = contact.linkedUserId;
    if (typeof uid !== 'string' || !uid) return;
    try {
      await db.collection('users').doc(uid).set(
        {
          [TYPE_META[type].userFlag]: value,
          complianceUpdatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    } catch (e) {
      console.warn('[subDocs] user flag mirror failed', (e as Error)?.message);
    }
  }

  /** Best-effort object removal AFTER the Firestore pointer is gone:
   *  a failure orphans the object, never leaves a dead pointer. */
  async function deleteObjectQuietly(storagePath: string): Promise<void> {
    try {
      await bucket().file(storagePath).delete();
    } catch (e: any) {
      if (e?.code !== 404) {
        console.warn('[subDocs] object delete failed (orphaned)', storagePath, e?.message);
      }
    }
  }

  app.get('/api/contacts/:id/documents', requireGcOnly, async (req: any, res: any) => {
    try {
      const loaded = await loadContact(req, res);
      if (!loaded) return;
      return res.json(await statusPayload(loaded.contact, loaded.contactId));
    } catch (err) {
      if (err instanceof TenantAuthError) return res.status(403).json({ error: err.message });
      console.error('[subDocs] GET error:', (err as Error)?.stack || err);
      return res.status(500).json({ error: 'Failed to load documents' });
    }
  });

  app.post(
    '/api/contacts/:id/documents',
    requireGcOnly,
    parseSubDocUpload,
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

        storagePath = `contact-documents/${orgSegmentFor(contact)}/${contactId}/`
          + `${type}-${Date.now()}-${randomBytes(6).toString('hex')}.pdf`;
        const previousOwn = rawOwnEntry(contact, type);
        const previousCompliance = rawComplianceEntry(contact, type);
        const entry: SubDocEntry = {
          storagePath,
          fileName: String(file.originalname || `${type}.pdf`).slice(0, 200),
          sizeBytes: file.size,
          mimeType: 'application/pdf',
          uploadedAt: new Date().toISOString(),
          uploadedBy: req.user.uid,
          ...(typeof previousCompliance?.expiresAt === 'string' && previousCompliance.expiresAt
            ? { expiresAt: previousCompliance.expiresAt } : {}),
        };
        await bucket().file(storagePath).save(file.buffer, {
          contentType: 'application/pdf',
          metadata: { metadata: { uploaderUid: req.user.uid, contactId, documentType: type } },
        });

        // Staff upload supersedes BOTH records: clear the compliance
        // pointer in the same update that writes the own entry, so the
        // replaced compliance object (deleted below) never leaves a
        // dead pointer that a later own-delete would resurrect.
        const nextCompliance = { ...(contact.compliance || {}) };
        delete nextCompliance[TYPE_META[type].complianceKey];
        const nextContact = {
          ...contact,
          subcontractorDocuments: { ...(contact.subcontractorDocuments || {}), [type]: entry },
          compliance: nextCompliance,
          [TYPE_META[type].flag]: true,
        };
        await ref.update({
          subcontractorDocuments: nextContact.subcontractorDocuments,
          ...(previousCompliance
            ? { [`compliance.${TYPE_META[type].complianceKey}`]: FieldValue.delete() }
            : {}),
          [TYPE_META[type].flag]: true,
          // Purge any legacy stored URL: paths only, signed on read.
          [TYPE_META[type].urlField]: FieldValue.delete(),
          documentationCompletedAt: completedAtValue(nextContact, contactId),
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: req.user.uid,
        });
        const committedPath = storagePath;
        storagePath = null; // committed; no rollback
        // Replaced objects go only now, and only under their expected
        // prefix for this contact — a foreign stored path is left alone.
        if (previousOwn && previousOwn.storagePath !== committedPath
          && isOwnDocPath(previousOwn.storagePath, contact, contactId, type)) {
          await deleteObjectQuietly(previousOwn.storagePath);
        }
        if (previousCompliance && previousCompliance.storagePath !== committedPath
          && isComplianceDocPath(previousCompliance.storagePath, contactId, type)) {
          await deleteObjectQuietly(previousCompliance.storagePath);
        }
        await mirrorUserFlag(contact, type, true);
        return res.json({
          success: true,
          documentType: type,
          ...(await statusPayload({
            ...nextContact,
            documentationCompletedAt: allUploaded(nextContact, contactId)
              ? (contact.documentationCompletedAt || entry.uploadedAt)
              : null,
          }, contactId)),
        });
      } catch (err) {
        if (storagePath) await deleteObjectQuietly(storagePath);
        if (err instanceof TenantAuthError) return res.status(403).json({ error: err.message });
        console.error('[subDocs] POST error:', (err as Error)?.stack || err);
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
        const { contactId, ref, contact } = loaded;
        const own = rawOwnEntry(contact, type);
        const compliance = rawComplianceEntry(contact, type);
        if (!own && !compliance && !isUploaded(contact, contactId, type)) {
          return res.status(404).json({ error: 'Document not found' });
        }

        // Decide which records this DELETE clears:
        //  - own present: clear own only; a valid compliance record
        //    survives and keeps the doc satisfied. An INVALID (or
        //    same-path) compliance pointer is cleared with it so no
        //    dead pointer resurfaces once the own record is gone.
        //  - compliance only (or flag only): clear the compliance
        //    entry and the flags together.
        const complianceSurvives = !!own && !!compliance
          && compliance.storagePath !== own.storagePath
          && isComplianceDocPath(compliance.storagePath, contactId, type);
        const clearCompliance = !!compliance && !complianceSurvives;

        const docs = { ...(contact.subcontractorDocuments || {}) };
        delete docs[type];
        const nextCompliance = { ...(contact.compliance || {}) };
        if (clearCompliance) delete nextCompliance[TYPE_META[type].complianceKey];
        const nextContact: Record<string, any> = {
          ...contact,
          subcontractorDocuments: docs,
          compliance: nextCompliance,
          // Flag follows the surviving record, never blindly false:
          // clearing it under a live compliance doc was the NO-GO.
          [TYPE_META[type].flag]: complianceSurvives,
        };
        const stillUploaded = isUploaded(nextContact, contactId, type);
        await ref.update({
          subcontractorDocuments: docs,
          ...(clearCompliance
            ? { [`compliance.${TYPE_META[type].complianceKey}`]: FieldValue.delete() }
            : {}),
          [TYPE_META[type].flag]: complianceSurvives,
          [TYPE_META[type].urlField]: FieldValue.delete(),
          documentationCompletedAt: completedAtValue(nextContact, contactId),
          updatedAt: FieldValue.serverTimestamp(),
          updatedBy: req.user.uid,
        });
        // Objects after pointers, each only under its expected prefix.
        if (own && isOwnDocPath(own.storagePath, contact, contactId, type)) {
          await deleteObjectQuietly(own.storagePath);
        }
        if (clearCompliance && compliance
          && isComplianceDocPath(compliance.storagePath, contactId, type)) {
          await deleteObjectQuietly(compliance.storagePath);
        }
        await mirrorUserFlag(contact, type, stillUploaded);
        return res.json({
          success: true,
          documentType: type,
          ...(await statusPayload({
            ...nextContact,
            documentationCompletedAt: allUploaded(nextContact, contactId)
              ? (contact.documentationCompletedAt || null)
              : null,
          }, contactId)),
        });
      } catch (err) {
        if (err instanceof TenantAuthError) return res.status(403).json({ error: err.message });
        console.error('[subDocs] DELETE error:', (err as Error)?.stack || err);
        return res.status(500).json({ error: 'Failed to remove document' });
      }
    },
  );
}
