// POST /api/compliance/upload
//
// Sub self-service compliance doc registration. Pairs with the client-side
// Storage upload — the browser uploads the actual file to
//   projects/{projectId}/compliance/{subContactId}/{type}-{ts}.{ext}
// (protected by Stream 1's isOnProject(projectId) rule) and then calls this
// endpoint to write the Firestore side-effects.
//
// Why a separate server endpoint and not a direct client write?
//   1. Server verifies request.auth.uid === contact.linkedUserId so a sub
//      can only register docs on THEIR OWN contact, even if they tried to
//      tamper with subContactId in DevTools.
//   2. Server enforces the size cap (<=10MB) and MIME allowlist
//      (application/pdf, image/*) on the metadata the client claims.
//   3. Server mirrors the per-doc compliance entry into the legacy
//      users/{uid} flags that the D-016 award gate (awardBidRoute.ts) reads —
//      w9Filed, insuranceCurrent, agreementSigned, contractorLicenseNumber.
//      Once a follow-up dispatch updates the gate to read from
//      contacts/{subContactId}.compliance.{type}, this mirror block
//      becomes redundant. Until then, dual-write is the correct move.
//
// Auth: inherits /api authMiddleware from Stream 1 — req.user.uid is set.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { fireTriggerForMany } from '../notifications/fireTrigger';
import { resolveAudience } from '../notifications/audienceResolvers';

const MAX_BYTES = 10 * 1024 * 1024; // 10MB

const ALLOWED_MIME_PREFIXES = ['image/'];
const ALLOWED_MIME_EXACT = new Set(['application/pdf']);

type ComplianceType = 'w9' | 'coi' | 'agreement' | 'contractorLicense';

const VALID_TYPES = new Set<ComplianceType>(['w9', 'coi', 'agreement', 'contractorLicense']);

interface UploadPayload {
  subContactId: string;
  projectId: string;           // path scope under Storage isOnProject rule
  type: ComplianceType;
  storagePath: string;         // projects/{projectId}/compliance/{subContactId}/{type}-{ts}.{ext}
  fileName: string;
  fileUrl: string;
  sizeBytes: number;
  mimeType: string;
  expiresAt?: string;          // ISO date — required for type='coi'
  contractorLicenseNumber?: string; // required for type='contractorLicense'
}

function isMimeAllowed(mime: string): boolean {
  if (!mime) return false;
  if (ALLOWED_MIME_EXACT.has(mime)) return true;
  return ALLOWED_MIME_PREFIXES.some(p => mime.startsWith(p));
}

// ── P0 round 2 / P1: server-side Storage object verification ─────────────
// The route used to trust the client's storagePath/fileUrl/size/mime claims
// and record compliance (and flip the D-016 award-gate flags) even when no
// object existed. The object is now read back with the Admin SDK and the
// RECORDED size/mime come from Storage, not the request body.

/** Strict path shape: projects/{pid}/compliance/{cid}/{type}-{ts}.{ext},
 *  exactly what uploadComplianceDoc.ts builds. No traversal, no extra
 *  segments, ext is the client's sanitizeExt() output ([a-z0-9]+). */
export function isValidCompliancePath(
  storagePath: string,
  projectId: string,
  subContactId: string,
  type: string,
): boolean {
  if (typeof storagePath !== 'string') return false;
  if (storagePath.includes('..') || storagePath.includes('//') || storagePath.includes('\\')) return false;
  if (projectId.includes('/') || subContactId.includes('/')) return false;
  const prefix = `projects/${projectId}/compliance/${subContactId}/`;
  if (!storagePath.startsWith(prefix)) return false;
  const leaf = storagePath.slice(prefix.length);
  return new RegExp(`^${type}-\\d+\\.[a-z0-9]+$`).test(leaf);
}

export interface StoredObjectMeta {
  size?: string | number;
  contentType?: string;
  metadata?: Record<string, any> | null; // customMetadata
}

/** Compares the real Storage object against the caller + request.
 *  Returns null when OK, else a short client-safe reason. */
export function checkComplianceObject(
  meta: StoredObjectMeta | null,
  uid: string,
  claimedSizeBytes: number,
): string | null {
  if (!meta) return 'Uploaded file not found in Storage';
  const size = Number(meta.size);
  if (!Number.isFinite(size) || size <= 0) return 'Uploaded file is empty';
  if (size > MAX_BYTES) return `File too large — max ${MAX_BYTES / 1024 / 1024}MB`;
  if (size !== claimedSizeBytes) return 'Uploaded file does not match the registration (size mismatch)';
  if (!isMimeAllowed(String(meta.contentType || ''))) return 'File type not allowed — PDF or image only';
  // storage.rules bind uploaderUid to request.auth.uid at write time, so
  // this proves the CALLER uploaded the object (not another sub / staff).
  if ((meta.metadata?.uploaderUid ?? '') !== uid) return 'Uploaded file does not belong to you';
  return null;
}

/** fileUrl must be a download URL for THIS object (not an arbitrary link). */
export function fileUrlMatchesPath(fileUrl: string, storagePath: string): boolean {
  try {
    const u = new URL(fileUrl);
    if (u.protocol !== 'https:') return false;
    return u.pathname.endsWith(`/o/${encodeURIComponent(storagePath)}`);
  } catch {
    return false;
  }
}

const DOC_KIND_LABELS: Record<ComplianceType, string> = {
  w9: 'W-9',
  coi: 'certificate of insurance',
  agreement: 'subcontractor agreement',
  contractorLicense: 'contractor license',
};

export function complianceDocKindLabel(type: ComplianceType): string {
  return DOC_KIND_LABELS[type] ?? type;
}

/**
 * Wave28: fire the catalog's `compliance_doc_uploaded` trigger (the
 * route carried a TODO for this since Dispatch 6 — staff were never
 * told a sub uploaded paperwork, so award-gate docs sat unreviewed).
 * Audience is the same staff_on_project resolution fireTriggerRoute
 * uses for this kind (admins + GCs + project PM, deactivated/archived
 * dropped server-side); the uploader is excluded. Best-effort: the
 * caller catches, a notification failure never fails the upload.
 */
export async function notifyComplianceDocUploaded(
  db: admin.firestore.Firestore,
  input: {
    projectId: string;
    subContactId: string;
    subName?: string;
    type: ComplianceType;
    uploaderUid: string;
  },
): Promise<string[]> {
  const recipients = (await resolveAudience(db, 'staff_on_project', {
    projectId: input.projectId,
  })).filter((uid) => uid && uid !== input.uploaderUid);
  if (!recipients.length) return [];
  await fireTriggerForMany(
    {
      db,
      triggerKey: 'compliance_doc_uploaded',
      audience: 'team',
      projectId: input.projectId,
      fromUserName: input.subName || undefined,
      variables: {
        subName: input.subName || 'A subcontractor',
        docKind: complianceDocKindLabel(input.type),
        link: `/contacts/${input.subContactId}`,
      },
    },
    recipients,
  );
  return recipients;
}

export function registerComplianceUploadRoute(
  app: Express,
  db: admin.firestore.Firestore,
) {
  app.post('/api/compliance/upload', async (req: any, res: any) => {
    try {
      // req.user is set by /api authMiddleware (Stream 1).
      const uid: string | undefined = req.user?.uid;
      if (!uid) return res.status(401).json({ error: 'Sign in required' });

      const data = req.body as UploadPayload;

      // ── Shape validation ──────────────────────────────────────────────
      if (!data?.subContactId || !data?.type || !data?.storagePath || !data?.fileUrl) {
        return res.status(400).json({ error: 'Missing subContactId, type, storagePath, or fileUrl' });
      }
      if (!VALID_TYPES.has(data.type)) {
        return res.status(400).json({ error: `Invalid type — must be one of: ${[...VALID_TYPES].join(', ')}` });
      }
      if (!data.projectId) {
        return res.status(400).json({ error: 'projectId required (Storage path is project-scoped)' });
      }
      if (typeof data.sizeBytes !== 'number' || data.sizeBytes <= 0) {
        return res.status(400).json({ error: 'sizeBytes required' });
      }
      if (data.sizeBytes > MAX_BYTES) {
        return res.status(400).json({ error: `File too large — max ${MAX_BYTES / 1024 / 1024}MB` });
      }
      if (!isMimeAllowed(data.mimeType)) {
        return res.status(400).json({ error: 'File type not allowed — PDF or image only' });
      }
      // Server-side enforce the path shape so a tampered client can't
      // register a file that landed outside the rule's project scope.
      if (!isValidCompliancePath(data.storagePath, String(data.projectId), String(data.subContactId), data.type)) {
        return res.status(400).json({
          error: 'storagePath must be projects/{projectId}/compliance/{subContactId}/{type}-{ts}.{ext}',
        });
      }
      if (!fileUrlMatchesPath(String(data.fileUrl), data.storagePath)) {
        return res.status(400).json({ error: 'fileUrl does not point at storagePath' });
      }

      // Type-specific required fields
      if (data.type === 'coi' && !data.expiresAt) {
        return res.status(400).json({ error: 'COI requires an expiresAt date' });
      }
      if (data.type === 'contractorLicense' && !String(data.contractorLicenseNumber || '').trim()) {
        return res.status(400).json({ error: 'Contractor license requires contractorLicenseNumber' });
      }

      // ── Ownership: sub uploads to their OWN contact only ─────────────
      const contactRef = db.collection('contacts').doc(data.subContactId);
      const contactSnap = await contactRef.get();
      if (!contactSnap.exists) {
        return res.status(404).json({ error: 'Contact not found' });
      }
      const contact = contactSnap.data() as any;
      if (contact.linkedUserId !== uid) {
        // Don't leak whose contact this is.
        return res.status(403).json({ error: 'You can only upload compliance docs to your own contact record' });
      }

      // ── Verify the actual Storage object (Admin SDK) ─────────────────
      // Reject when the object is missing, is not the caller's upload, or
      // does not match the claimed size / an allowed type.
      let objMeta: StoredObjectMeta | null = null;
      try {
        const [m] = await admin.storage().bucket().file(data.storagePath).getMetadata();
        objMeta = m as StoredObjectMeta;
      } catch (e: any) {
        if (e?.code !== 404) throw e;
        objMeta = null;
      }
      const objProblem = checkComplianceObject(objMeta, uid, data.sizeBytes);
      if (objProblem) {
        const status = objMeta == null ? 404 : objProblem.includes('belong') ? 403 : 400;
        return res.status(status).json({ error: objProblem });
      }
      // Record what Storage actually holds, not what the client claimed.
      data.sizeBytes = Number(objMeta!.size);
      data.mimeType = String(objMeta!.contentType);

      // ── Write to Firestore ────────────────────────────────────────────
      const now = FieldValue.serverTimestamp();
      const entry: Record<string, any> = {
        uploadedAt: now,
        fileUrl: data.fileUrl,
        fileName: data.fileName || data.storagePath.split('/').pop() || 'doc',
        storagePath: data.storagePath,
        sizeBytes: data.sizeBytes,
        mimeType: data.mimeType,
      };
      if (data.expiresAt) entry.expiresAt = data.expiresAt;
      if (data.contractorLicenseNumber) {
        entry.contractorLicenseNumber = String(data.contractorLicenseNumber).trim();
      }

      // Batch write: contact compliance entry + legacy user-doc gate flags.
      const batch = db.batch();
      batch.set(
        contactRef,
        {
          compliance: { [data.type]: entry },
          updatedAt: now,
        },
        { merge: true },
      );

      // Mirror to users/{uid} so the D-016 award gate in
      // awardBidRoute.ts (which reads users/{uid}.w9Filed etc.) sees the
      // upload immediately. Keep this in sync with the gate's field names.
      const userRef = db.collection('users').doc(uid);
      const userMirror: Record<string, any> = { complianceUpdatedAt: now };
      if (data.type === 'w9') userMirror.w9Filed = true;
      if (data.type === 'coi') {
        userMirror.insuranceCurrent = true;
        if (data.expiresAt) userMirror.insuranceExpiresAt = data.expiresAt;
      }
      if (data.type === 'agreement') {
        userMirror.agreementSigned = true;
        userMirror.agreementSignedAt = new Date().toISOString();
      }
      if (data.type === 'contractorLicense' && data.contractorLicenseNumber) {
        userMirror.contractorLicenseNumber = String(data.contractorLicenseNumber).trim();
        if (data.expiresAt) userMirror.contractorLicenseExpiresAt = data.expiresAt;
      }
      batch.set(userRef, userMirror, { merge: true });
      await batch.commit();

      // Wave28: notify staff (admins/GCs/project PM) through the
      // trigger engine. Best-effort — the upload already committed,
      // so a notification failure must not turn it into a 500.
      try {
        await notifyComplianceDocUploaded(db, {
          projectId: String(data.projectId),
          subContactId: data.subContactId,
          subName: contact.name || contact.companyName || undefined,
          type: data.type,
          uploaderUid: uid,
        });
      } catch (notifyErr) {
        console.warn('[complianceUpload] notification failed (non-blocking):', notifyErr);
      }

      return res.json({
        ok: true,
        type: data.type,
        subContactId: data.subContactId,
        // Tell the client which legacy flags we mirrored so it can update
        // its local view of users/{uid} without a re-read round trip.
        mirroredUserFlags: Object.keys(userMirror).filter(k => k !== 'complianceUpdatedAt'),
      });
    } catch (err: any) {
      console.error('[complianceUpload] failed', err);
      return res.status(500).json({ error: err?.message || 'Upload registration failed' });
    }
  });
}
