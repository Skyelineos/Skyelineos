// Proposal e-sign — API-ready typed-signature flow (feat/70-ai).
//
// No paid provider (no DocuSign): staff mint a single-use sign link for a
// SENT estimate/proposal; the client opens it, types their name as their
// signature, and confirms consent. The signature is bound to a content
// hash of the proposal as issued — if the estimate total/title/lines
// change after the link is minted, signing fails closed (409, reissue).
//
// Security shape mirrors bidInviteTokens but stores only sha256(token) as
// the doc id — the raw token exists solely in the link staff send, never
// at rest, never in logs. Tokens expire (default 14d, cap 30d), are
// single-use, revocable, and reissuing revokes prior pending links for
// the same estimate. Fail-closed expiry via lib/expiry parseExpiryMs.
//
// Routes:
//   POST /api/estimates/:id/sign-link          staff (admin/gc/PM) → {signUrl, expiresAt}
//   POST /api/estimates/:id/sign-link/revoke   staff → revoke pending links
//   GET  /api/proposals/sign/:token            PUBLIC → minimal proposal view
//   POST /api/proposals/sign/:token            PUBLIC {typedSignature, signerName,
//                                              signerEmail?, consent:true} → signed
//
// On sign: estimate status → 'accepted' (same terminal state as the
// portal client-response approve), `signature` audit stamp on the
// estimate, and an estimates/{id}/estimateSignatures audit row carrying
// typed signature, signer identity, timestamp, IP, user-agent, content
// hash, and total — the evidence trail a typed signature needs.

import type { Express } from 'express';
import * as admin from 'firebase-admin';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { createHash, randomBytes } from 'crypto';
import { parseExpiryMs } from '../lib/expiry';
import { resolveOrgIdForWrite, requestedOrgIdFromReq } from '../lib/tenantAuth';
import { staffProjectAccess } from '../bids/pmAssignment';

export const SIGN_TOKEN_COLLECTION = 'proposalSignTokens';
const STAFF_ROLES = new Set(['admin', 'gc', 'projectmanager']);
const DEFAULT_EXPIRY_DAYS = 14;
const MAX_EXPIRY_DAYS = 30;

export function hashSignToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Canonical content hash binding a signature to the proposal as issued. */
export function proposalContentHash(estimate: any): string {
  const lines = (Array.isArray(estimate?.lineItems) ? estimate.lineItems : []).map((li: any) => ({
    description: String(li?.description || li?.name || ''),
    total: Number(li?.total ?? li?.amount ?? 0) || 0,
  }));
  const canonical = JSON.stringify({
    title: String(estimate?.title || ''),
    projectId: String(estimate?.projectId || ''),
    totalAmount: Number(estimate?.totalAmount || 0),
    lines,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function normalizeRole(raw: any): string {
  return String(raw || '').toLowerCase().replace(/_/g, '');
}

function cleanStr(v: any, max = 300): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim().slice(0, max);
  return s || null;
}

function normalizeBaseUrl(raw?: string): string {
  let u = (raw || '').trim();
  if (!u) u = 'https://skyelineos.web.app';
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
  return u.replace(/\/+$/, '');
}

function requireStaff(req: any, res: any, next: any): void {
  const role = normalizeRole(req.userProfile?.role || req.user?.role);
  if (!STAFF_ROLES.has(role)) {
    res.status(403).json({ error: 'Only GC, PM, or admin can manage proposal sign links.' });
    return;
  }
  next();
}

async function revokePendingTokens(
  db: admin.firestore.Firestore,
  estimateId: string,
  byUid: string,
): Promise<number> {
  const snap = await db
    .collection(SIGN_TOKEN_COLLECTION)
    .where('estimateId', '==', estimateId)
    .where('status', '==', 'pending')
    .get();
  const now = FieldValue.serverTimestamp();
  await Promise.all(
    snap.docs.map((d) => d.ref.update({ status: 'revoked', revokedAt: now, revokedBy: byUid })),
  );
  return snap.size;
}

/** Staff routes — register AFTER the /api auth gate. */
export function registerProposalSignStaffRoutes(app: Express, db: admin.firestore.Firestore): void {
  app.post('/api/estimates/:id/sign-link', requireStaff, async (req: any, res: any) => {
    try {
      const id = String(req.params.id || '').trim();
      if (!id) return res.status(400).json({ error: 'estimate id required' });
      const uid = req.user?.uid || 'web';

      const estSnap = await db.collection('estimates').doc(id).get();
      if (!estSnap.exists) return res.status(404).json({ error: 'Estimate not found' });
      const estimate = estSnap.data() as any;
      // Wave33: PM must be assigned (unassigned PM could mint a link
      // and sign as the client).
      const access = await staffProjectAccess(db, uid, String(estimate.projectId || ''), { requestedOrgId: requestedOrgIdFromReq(req) });
      if (!access.allowed) return res.status(403).json({ error: 'Not assigned to this project' });
      if (estimate.status !== 'sent') {
        return res.status(409).json({
          error: `Proposal must be sent before a sign link can be issued (current: ${estimate.status || 'unknown'}).`,
        });
      }

      const daysRaw = Number(req.body?.expiresInDays);
      const days = Number.isFinite(daysRaw) && daysRaw > 0
        ? Math.min(MAX_EXPIRY_DAYS, Math.floor(daysRaw))
        : DEFAULT_EXPIRY_DAYS;
      const expiresAtMs = Date.now() + days * 24 * 60 * 60 * 1000;

      // One live link per proposal: reissue revokes the old one.
      await revokePendingTokens(db, id, uid);

      const token = randomBytes(32).toString('base64url');
      const tokenHash = hashSignToken(token);
      const now = FieldValue.serverTimestamp();
      const tokenOrgId = await resolveOrgIdForWrite(db as any, {
        parentOrgId: estimate.orgId, projectId: estimate.projectId || null, uid,
      });
      await db.collection(SIGN_TOKEN_COLLECTION).doc(tokenHash).set({
        ...(tokenOrgId ? { orgId: tokenOrgId } : {}),
        estimateId: id,
        projectId: estimate.projectId || null,
        status: 'pending',
        recipientName: cleanStr(req.body?.recipientName, 200),
        recipientEmail: cleanStr(req.body?.recipientEmail, 200),
        contentHash: proposalContentHash(estimate),
        totalAmount: Number(estimate.totalAmount || 0),
        title: String(estimate.title || 'Proposal'),
        expiresAt: Timestamp.fromMillis(expiresAtMs),
        issuedBy: uid,
        issuedAt: now,
        signedAt: null,
      });
      await db.collection('estimates').doc(id).update({
        signLinkIssuedAt: now,
        signLinkExpiresAt: Timestamp.fromMillis(expiresAtMs),
        updatedAt: now,
      });

      // Canonical client page is /proposals/sign/:token (App.tsx also
      // routes the shorter /sign/:token alias for links already sent).
      const signUrl = `${normalizeBaseUrl(process.env.APP_BASE_URL)}/proposals/sign/${token}`;
      return res.status(201).json({
        ok: true,
        estimateId: id,
        signUrl,
        expiresAt: new Date(expiresAtMs).toISOString(),
      });
    } catch (e: any) {
      console.error('[proposalSign] issue error:', e?.message || e);
      return res.status(500).json({ error: e?.message || 'Failed to issue sign link' });
    }
  });

  app.post('/api/estimates/:id/sign-link/revoke', requireStaff, async (req: any, res: any) => {
    try {
      const id = String(req.params.id || '').trim();
      if (!id) return res.status(400).json({ error: 'estimate id required' });
      const estSnap = await db.collection('estimates').doc(id).get();
      if (!estSnap.exists) return res.status(404).json({ error: 'Estimate not found' });
      const access = await staffProjectAccess(db, req.user?.uid || '', String((estSnap.data() as any).projectId || ''), { requestedOrgId: requestedOrgIdFromReq(req) });
      if (!access.allowed) return res.status(403).json({ error: 'Not assigned to this project' });
      const revoked = await revokePendingTokens(db, id, req.user?.uid || 'web');
      return res.json({ ok: true, revoked });
    } catch (e: any) {
      console.error('[proposalSign] revoke error:', e?.message || e);
      return res.status(500).json({ error: e?.message || 'Failed to revoke sign link' });
    }
  });
}

type TokenResolution =
  | { ok: true; tokenHash: string; tokenData: any; estimate: any }
  | { ok: false; status: number; error: string };

async function resolveSignToken(
  db: admin.firestore.Firestore,
  token: string,
): Promise<TokenResolution> {
  if (!token || token.length < 32) {
    return { ok: false, status: 400, error: 'Invalid sign link.' };
  }
  const tokenHash = hashSignToken(token);
  const snap = await db.collection(SIGN_TOKEN_COLLECTION).doc(tokenHash).get();
  if (!snap.exists) return { ok: false, status: 404, error: 'This sign link is no longer valid.' };
  const tokenData = snap.data() as any;
  if (tokenData.status === 'signed') {
    return { ok: false, status: 409, error: 'This proposal has already been signed.' };
  }
  if (tokenData.status !== 'pending') {
    return { ok: false, status: 410, error: 'This sign link has been revoked. Ask Skyeline Homes for a new link.' };
  }
  const expiresMs = parseExpiryMs(tokenData.expiresAt);
  if (expiresMs == null || expiresMs < Date.now()) {
    return { ok: false, status: 410, error: 'This sign link has expired. Ask Skyeline Homes for a new link.' };
  }
  const estSnap = await db.collection('estimates').doc(String(tokenData.estimateId)).get();
  if (!estSnap.exists) return { ok: false, status: 404, error: 'Proposal not found.' };
  const estimate = estSnap.data() as any;
  if (estimate.status !== 'sent') {
    return { ok: false, status: 409, error: `Proposal is not awaiting signature (current: ${estimate.status || 'unknown'}).` };
  }
  if (proposalContentHash(estimate) !== tokenData.contentHash) {
    return { ok: false, status: 409, error: 'This proposal changed after the link was issued. Ask Skyeline Homes for a new link.' };
  }
  return { ok: true, tokenHash, tokenData, estimate };
}

/** Public routes — register BEFORE the /api auth gate; token is the auth. */
export function registerProposalSignPublicRoutes(app: Express, db: admin.firestore.Firestore): void {
  app.get('/api/proposals/sign/:token', async (req: any, res: any) => {
    try {
      const r = await resolveSignToken(db, String(req.params.token || ''));
      if (r.ok === false) return res.status(r.status).json({ error: r.error });
      // Minimal client-facing view: no margins, sub-costs, or line internals.
      let projectName: string | null = null;
      if (r.estimate.projectId) {
        const p = await db.collection('projects').doc(String(r.estimate.projectId)).get();
        if (p.exists) projectName = String((p.data() as any).name || '') || null;
      }
      return res.json({
        ok: true,
        proposal: {
          title: String(r.estimate.title || 'Proposal'),
          projectName,
          totalAmount: Number(r.estimate.totalAmount || 0),
          recipientName: r.tokenData.recipientName || null,
          expiresAt: new Date(parseExpiryMs(r.tokenData.expiresAt) as number).toISOString(),
        },
      });
    } catch (e: any) {
      console.error('[proposalSign] view error:', e?.message || e);
      return res.status(500).json({ error: 'Failed to load proposal' });
    }
  });

  app.post('/api/proposals/sign/:token', async (req: any, res: any) => {
    try {
      const r = await resolveSignToken(db, String(req.params.token || ''));
      if (r.ok === false) return res.status(r.status).json({ error: r.error });

      const typedSignature = cleanStr(req.body?.typedSignature, 200);
      const signerName = cleanStr(req.body?.signerName, 200) || typedSignature;
      const signerEmail = cleanStr(req.body?.signerEmail, 200);
      if (!typedSignature || !signerName) {
        return res.status(400).json({ error: 'Type your full name as your signature.' });
      }
      if (typedSignature.toLowerCase() !== signerName.toLowerCase()) {
        return res.status(400).json({ error: 'Typed signature must match the signer name.' });
      }
      if (req.body?.consent !== true) {
        return res.status(400).json({ error: 'Consent to sign electronically is required.' });
      }
      if (signerEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(signerEmail)) {
        return res.status(400).json({ error: 'signerEmail is not a valid email address.' });
      }

      const estimateId = String(r.tokenData.estimateId);
      const tokenRef = db.collection(SIGN_TOKEN_COLLECTION).doc(r.tokenHash);
      const estRef = db.collection('estimates').doc(estimateId);
      const now = FieldValue.serverTimestamp();
      const ip = String(
        req.ip || String(req.headers?.['x-forwarded-for'] || '').split(',')[0] || '',
      ).trim() || null;
      const userAgent = cleanStr(req.headers?.['user-agent'], 500);

      // Audit is built inside the transaction from the tx-read estimate,
      // so stamped totals/hash are exactly what was signed (Claude F2).
      let audit: Record<string, any> | null = null;

      await db.runTransaction(async (tx) => {
        const [tokenSnap, estSnap] = await Promise.all([tx.get(tokenRef), tx.get(estRef)]);
        const t = tokenSnap.data() as any;
        const est = estSnap.data() as any;
        // Re-check inside the transaction: single-use + unchanged content.
        if (!tokenSnap.exists || t.status !== 'pending') {
          throw Object.assign(new Error('This sign link is no longer valid.'), { code: 'conflict' });
        }
        if (est.status !== 'sent' || proposalContentHash(est) !== t.contentHash) {
          throw Object.assign(
            new Error('This proposal changed after the link was issued. Ask Skyeline Homes for a new link.'),
            { code: 'conflict' },
          );
        }
        audit = {
          typedSignature,
          signerName,
          signerEmail: signerEmail || t.recipientEmail || null,
          consent: true,
          signedAt: now,
          ip,
          userAgent,
          contentHash: t.contentHash,
          totalAmount: Number(est.totalAmount || 0),
          tokenHashPrefix: r.tokenHash.slice(0, 12),
          method: 'typed_signature_link',
        };
        tx.update(tokenRef, { status: 'signed', signedAt: now, signerName });
        tx.update(estRef, {
          status: 'accepted',
          signature: audit,
          clientResponseAt: now,
          clientResponseAction: 'approve',
          clientResponseByName: signerName,
          updatedAt: now,
        });
        tx.set(estRef.collection('estimateSignatures').doc(), audit);
      });

      return res.json({
        ok: true,
        estimateId,
        status: 'accepted',
        signerName,
        totalAmount: (audit as any).totalAmount,
      });
    } catch (e: any) {
      if (e?.code === 'conflict') return res.status(409).json({ error: e.message });
      console.error('[proposalSign] sign error:', e?.message || e);
      return res.status(500).json({ error: 'Failed to sign proposal' });
    }
  });
}
