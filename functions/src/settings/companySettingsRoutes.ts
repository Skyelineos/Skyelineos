// Wave 25-B: real endpoints for two formerly-dead client surfaces.
//
//   GET    /api/branding                                  (any signed-in role)
//   PUT    /api/branding/settings                         (admin/gc setup mode)
//   POST   /api/branding/logo                             (admin/gc, multipart 'logo')
//   DELETE /api/branding/logo                             (admin/gc)
//   GET    /api/system-settings/default_subcontractor_agreement
//                                                         (any signed-in role —
//                                                          subs must read it in
//                                                          DocumentSetup)
//   POST   /api/system-settings/file-upload               (admin/gc, multipart
//                                                          'file', settingKey
//                                                          must be the default
//                                                          agreement key)
//   DELETE /api/system-settings/default_subcontractor_agreement (admin/gc)
//
// Before this wave GET /api/branding returned a hardcoded logo path that
// does not exist in the client bundle, and every write/read of the
// default agreement 404'd. State now lives in Firestore
// `companySettings/{scope}` (scope = orgId, or 'legacy' for the
// pre-tenancy single-company install) with file bytes in Cloud Storage
// under company-settings/{scope}/. Only the storage PATH is persisted;
// reads mint a fresh 7-day signed URL, so a stored URL can never rot or
// leak past its expiry. No file is made public.
//
// Org scoping mirrors the dual-read window used elsewhere: a caller with
// no membership reads/writes the legacy doc; the legacy org ('skyeline')
// falls back to the legacy doc on read until it writes its own; any
// other org only ever sees its own doc. A requested X-Org-Id the caller
// is not a member of is a hard 403 via resolveCallerOrgId.

import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import multer from 'multer';
import { requireGcOnly, requireRole } from '../middleware/rbac';
import {
  resolveCallerOrgId,
  requestedOrgIdFromReq,
  TenantAuthError,
  LEGACY_ORG_ID,
  requireOrgAccess,
  requireRole as requireMembershipRole,
} from '../lib/tenantAuth';

export const DEFAULT_AGREEMENT_KEY = 'default_subcontractor_agreement';
const SIGNED_URL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LOGO_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
});
const agreementUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
});

/** Multer errors (oversize etc.) must be a 400, not an Express 500 HTML page. */
function withUpload(upload: any, field: string) {
  return (req: any, res: any, next: any) => {
    upload.single(field)(req, res, (err: any) => {
      if (err) {
        const msg = err.code === 'LIMIT_FILE_SIZE'
          ? 'File is too large'
          : 'Could not read the uploaded file';
        return res.status(400).json({ error: msg });
      }
      return next();
    });
  };
}

export interface CompanySettingsDeps {
  bucket?: () => any;
  now?: () => number;
}

async function scopeFor(db: any, req: any): Promise<string> {
  const orgId = await resolveCallerOrgId(db, req.user?.uid, requestedOrgIdFromReq(req));
  return orgId ?? 'legacy';
}
/** Writes to a real org require admin/gc membership in THAT org, not
 * merely a global GC role. Legacy single-tenant path unchanged. */
async function scopeForWrite(db: any, req: any): Promise<string> {
  const scope = await scopeFor(db, req);
  if (scope !== 'legacy') {
    const membership = await requireOrgAccess(db, req.user?.uid, scope);
    requireMembershipRole(membership, ['admin', 'gc']);
  }
  return scope;
}

/** Read the caller's settings doc, with the legacy dual-read fallback. */
async function readSettings(db: any, scope: string): Promise<any | null> {
  const snap = await db.collection('companySettings').doc(scope).get();
  if (scope === LEGACY_ORG_ID) {
    const legacy = await db.collection('companySettings').doc('legacy').get();
    if (legacy.exists) return { ...(legacy.data() || {}), ...(snap.exists ? snap.data() || {} : {}) };
  }
  return snap.exists ? snap.data() || {} : null;
}

async function signedUrl(bucket: any, path: unknown): Promise<string | null> {
  if (typeof path !== 'string' || !path) return null;
  try {
    const [url] = await bucket.file(path).getSignedUrl({
      action: 'read',
      expires: Date.now() + SIGNED_URL_TTL_MS,
    });
    return url;
  } catch (err) {
    console.error('[companySettings] signed URL failed:', (err as Error)?.message);
    return null;
  }
}

const HEX = /^#[0-9a-fA-F]{6}$/;
const cleanText = (v: unknown, max: number) => typeof v === 'string' ? v.trim().slice(0, max) : '';
function brandingView(settings: any, logoUrl: string | null, scope: string) {
  const color = (v: unknown, fallback: string) => typeof v === 'string' && HEX.test(v) ? v : fallback;
  return {
    orgId: scope === 'legacy' ? null : scope,
    companyName: cleanText(settings?.companyName, 120) || (scope === 'legacy' || scope === LEGACY_ORG_ID ? 'Skyeline Homes' : 'Your Company'),
    tagline: cleanText(settings?.tagline, 160),
    logoUrl, logo: logoUrl,
    primaryColor: color(settings?.primaryColor, '#C9A96E'),
    secondaryColor: color(settings?.secondaryColor, '#657179'),
    accentColor: color(settings?.accentColor, '#C9A96E'),
    contactEmail: cleanText(settings?.contactEmail, 160),
    contactPhone: cleanText(settings?.contactPhone, 40),
    website: cleanText(settings?.website, 200),
    address: cleanText(settings?.address, 240),
    clientWelcome: cleanText(settings?.clientWelcome, 600),
    setupComplete: settings?.setupComplete === true,
    theme: 'light',
  };
}

function tenantError(res: any, err: unknown): boolean {
  if (err instanceof TenantAuthError) {
    res.status(403).json({ error: err.message });
    return true;
  }
  return false;
}

export function registerCompanySettingsRoutes(
  app: any,
  db: admin.firestore.Firestore,
  deps: CompanySettingsDeps = {},
): void {
  const bucket = deps.bucket ?? (() => admin.storage().bucket());
  const now = deps.now ?? (() => Date.now());

  app.get('/api/branding', async (req: any, res: any) => {
    try {
      const scope = await scopeFor(db, req);
      const settings = await readSettings(db, scope);
      const logoUrl = await signedUrl(bucket(), settings?.logoPath);
      res.json(brandingView(settings, logoUrl, scope));
    } catch (err) {
      if (tenantError(res, err)) return;
      console.error('[branding] get error:', (err as Error)?.message);
      res.status(500).json({ error: 'Failed to load branding' });
    }
  });

  app.put('/api/branding/settings', requireGcOnly, async (req: any, res: any) => {
    try {
      const b = req.body || {};
      const allowed = ['companyName','tagline','primaryColor','secondaryColor','accentColor','contactEmail','contactPhone','website','address','clientWelcome','setupComplete'];
      const unknown = Object.keys(b).filter((k) => !allowed.includes(k));
      if (unknown.length) return res.status(400).json({ error: `Unsupported branding field: ${unknown[0]}` });
      for (const k of ['primaryColor','secondaryColor','accentColor']) {
        if (b[k] !== undefined && (typeof b[k] !== 'string' || !HEX.test(b[k]))) {
          return res.status(400).json({ error: `${k} must be a #RRGGBB color` });
        }
      }
      if (b.contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.contactEmail).trim())) {
        return res.status(400).json({ error: 'contactEmail must be a valid email' });
      }
      if (b.website && !/^https:\/\/[^\s]+$/i.test(String(b.website).trim())) {
        return res.status(400).json({ error: 'website must start with https://' });
      }
      if (b.setupComplete !== undefined && typeof b.setupComplete !== 'boolean') {
        return res.status(400).json({ error: 'setupComplete must be true or false' });
      }
      const scope = await scopeForWrite(db, req);
      const patch: any = {
        ...(scope !== 'legacy' ? { orgId: scope } : {}),
        updatedAt: FieldValue.serverTimestamp(), updatedBy: req.user?.uid || null,
      };
      const limits: Record<string, number> = { companyName:120, tagline:160, contactEmail:160, contactPhone:40, website:200, address:240, clientWelcome:600 };
      for (const [k,max] of Object.entries(limits)) if (b[k] !== undefined) patch[k] = cleanText(b[k], max);
      for (const k of ['primaryColor','secondaryColor','accentColor']) if (b[k] !== undefined) patch[k] = b[k];
      if (b.setupComplete !== undefined) patch.setupComplete = b.setupComplete;
      if (patch.setupComplete === true && !patch.companyName) {
        const existing = await readSettings(db, scope);
        if (!cleanText(existing?.companyName, 120)) return res.status(400).json({ error: 'Company name is required to finish setup' });
      }
      await db.collection('companySettings').doc(scope).set(patch, { merge: true });
      const settings = await readSettings(db, scope);
      const logoUrl = await signedUrl(bucket(), settings?.logoPath);
      return res.json({ success: true, branding: brandingView(settings, logoUrl, scope) });
    } catch (err) {
      if (tenantError(res, err)) return;
      console.error('[branding] settings error:', (err as Error)?.message);
      return res.status(500).json({ error: 'Failed to save branding' });
    }
  });

  app.post('/api/branding/logo', requireGcOnly, withUpload(logoUpload, 'logo'), async (req: any, res: any) => {
    try {
      const file = req.file;
      if (!file) return res.status(400).json({ error: 'No logo file provided' });
      const ext = LOGO_TYPES[file.mimetype];
      if (!ext) return res.status(400).json({ error: 'Logo must be a PNG, JPG, GIF, or WebP image' });
      const scope = await scopeForWrite(db, req);
      const path = `company-settings/${scope}/logo-${now()}.${ext}`;
      await bucket().file(path).save(file.buffer, {
        contentType: file.mimetype,
        resumable: false,
        metadata: { cacheControl: 'private, max-age=3600' },
      });
      const ref = db.collection('companySettings').doc(scope);
      const prior = (await ref.get()).data()?.logoPath;
      await ref.set({
        logoPath: path,
        ...(scope !== 'legacy' ? { orgId: scope } : {}),
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: req.user?.uid || null,
      }, { merge: true });
      if (typeof prior === 'string' && prior && prior !== path) {
        await bucket().file(prior).delete().catch(() => undefined);
      }
      const logoUrl = await signedUrl(bucket(), path);
      return res.json({ success: true, logoUrl });
    } catch (err) {
      if (tenantError(res, err)) return;
      console.error('[branding] logo upload error:', (err as Error)?.message);
      return res.status(500).json({ error: 'Failed to upload logo' });
    }
  });

  app.delete('/api/branding/logo', requireGcOnly, async (req: any, res: any) => {
    try {
      const scope = await scopeForWrite(db, req);
      const ref = db.collection('companySettings').doc(scope);
      const prior = (await ref.get()).data()?.logoPath;
      await ref.set({
        logoPath: null,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: req.user?.uid || null,
      }, { merge: true });
      if (typeof prior === 'string' && prior) {
        await bucket().file(prior).delete().catch(() => undefined);
      }
      return res.json({ success: true, logoUrl: null });
    } catch (err) {
      if (tenantError(res, err)) return;
      console.error('[branding] logo delete error:', (err as Error)?.message);
      return res.status(500).json({ error: 'Failed to remove logo' });
    }
  });

  // Wave38: signed-URL minting is staff + sub only (the agreement's
  // actual readers); client/designer/no-profile accounts get 403.
  app.get(`/api/system-settings/${DEFAULT_AGREEMENT_KEY}`, requireRole('admin', 'gc', 'projectManager', 'sub'), async (req: any, res: any) => {
    try {
      const scope = await scopeFor(db, req);
      const settings = await readSettings(db, scope);
      const settingValue = await signedUrl(bucket(), settings?.defaultAgreementPath);
      // settingValue null = honestly "no default agreement set"; the
      // client already renders that state.
      res.json({ settingKey: DEFAULT_AGREEMENT_KEY, settingValue });
    } catch (err) {
      if (tenantError(res, err)) return;
      console.error('[system-settings] get error:', (err as Error)?.message);
      res.status(500).json({ error: 'Failed to load default agreement' });
    }
  });

  app.post('/api/system-settings/file-upload', requireGcOnly, withUpload(agreementUpload, 'file'), async (req: any, res: any) => {
    try {
      // Only the one known setting is writable through this route; it is
      // not a generic file/setting store.
      if (req.body?.settingKey !== DEFAULT_AGREEMENT_KEY) {
        return res.status(400).json({ error: 'Unsupported settingKey' });
      }
      const file = req.file;
      if (!file) return res.status(400).json({ error: 'No file provided' });
      if (file.mimetype !== 'application/pdf') {
        return res.status(400).json({ error: 'Default agreement must be a PDF' });
      }
      const scope = await scopeForWrite(db, req);
      const path = `company-settings/${scope}/default-agreement-${now()}.pdf`;
      await bucket().file(path).save(file.buffer, {
        contentType: 'application/pdf',
        resumable: false,
        metadata: { cacheControl: 'private, max-age=3600' },
      });
      const ref = db.collection('companySettings').doc(scope);
      const prior = (await ref.get()).data()?.defaultAgreementPath;
      await ref.set({
        defaultAgreementPath: path,
        ...(scope !== 'legacy' ? { orgId: scope } : {}),
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: req.user?.uid || null,
      }, { merge: true });
      if (typeof prior === 'string' && prior && prior !== path) {
        await bucket().file(prior).delete().catch(() => undefined);
      }
      const settingValue = await signedUrl(bucket(), path);
      return res.json({ success: true, settingKey: DEFAULT_AGREEMENT_KEY, settingValue });
    } catch (err) {
      if (tenantError(res, err)) return;
      console.error('[system-settings] upload error:', (err as Error)?.message);
      return res.status(500).json({ error: 'Failed to upload default agreement' });
    }
  });

  app.delete(`/api/system-settings/${DEFAULT_AGREEMENT_KEY}`, requireGcOnly, async (req: any, res: any) => {
    try {
      const scope = await scopeForWrite(db, req);
      const ref = db.collection('companySettings').doc(scope);
      const prior = (await ref.get()).data()?.defaultAgreementPath;
      await ref.set({
        defaultAgreementPath: null,
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: req.user?.uid || null,
      }, { merge: true });
      if (typeof prior === 'string' && prior) {
        await bucket().file(prior).delete().catch(() => undefined);
      }
      return res.json({ success: true, settingKey: DEFAULT_AGREEMENT_KEY, settingValue: null });
    } catch (err) {
      if (tenantError(res, err)) return;
      console.error('[system-settings] delete error:', (err as Error)?.message);
      return res.status(500).json({ error: 'Failed to remove default agreement' });
    }
  });
}
