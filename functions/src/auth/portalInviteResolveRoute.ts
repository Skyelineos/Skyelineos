// POST /api/portal-invites/resolve  — PUBLIC (registered before the /api gate)
//
// P0 round 4 (Blocker A). The sign-in page used to resolve ?invite=<token>
// by querying `portalInvites` directly, which required `allow read: if true`
// — so anyone could LIST the collection and harvest every outstanding token
// and invitee email (a token is the invitation capability). The collection
// is now GC/admin-read only, and this endpoint is the only way an anonymous
// visitor resolves a token:
//
//   * body { token } — must be a plausible token string (charset + length),
//     else the generic 404 (no Firestore read at all);
//   * exact token lookup via the Admin SDK (never a list / prefix query);
//   * the invite must be status 'pending' and unexpired (isInviteExpired —
//     missing / unparseable expiry FAILS CLOSED, same as post-signup-link);
//   * returns ONLY prefill fields { email, firstName, phone, role } — never
//     the doc id, contactId, invitedBy, timestamps, or the token;
//   * not found / used / revoked / expired / malformed → the SAME generic
//     404 body, so the endpoint is not an oracle for token state;
//   * per-instance in-memory throttle per client IP (best-effort; Cloud
//     Functions instances are ephemeral — the real protection is token
//     entropy + the exact-match lookup).
//
// Redemption (linking + consuming the invite) still happens only in
// POST /api/sub/post-signup-link, inside its transaction.

import type * as admin from 'firebase-admin';
import { isInviteExpired } from '../lib/expiry';

/** Plausible invite token: URL-safe chars, 16–128 long (client mints 22). */
export const INVITE_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

/** The only fields the resolve endpoint ever returns. */
export const INVITE_PREFILL_FIELDS = ['email', 'firstName', 'phone', 'role'] as const;

export const GENERIC_NOT_FOUND = { error: 'Invitation not found or no longer valid' } as const;

// ── best-effort throttle ────────────────────────────────────────────────────
export const RESOLVE_WINDOW_MS = 10 * 60 * 1000;
export const RESOLVE_MAX_PER_WINDOW = 30;
const hits = new Map<string, number[]>();

/** Exported for tests. Returns false when the caller is over the limit. */
export function allowResolveAttempt(key: string, nowMs: number = Date.now()): boolean {
  const recent = (hits.get(key) || []).filter((t) => nowMs - t < RESOLVE_WINDOW_MS);
  if (recent.length >= RESOLVE_MAX_PER_WINDOW) {
    hits.set(key, recent);
    return false;
  }
  recent.push(nowMs);
  hits.set(key, recent);
  // Keep the map bounded on a long-lived instance.
  if (hits.size > 5000) {
    for (const k of hits.keys()) { hits.delete(k); if (hits.size <= 2500) break; }
  }
  return true;
}
/** Test helper. */
export function resetResolveThrottle(): void { hits.clear(); }

function clientKey(req: any): string {
  const fwd = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(req.ip || req.socket?.remoteAddress || 'unknown');
}

/** Pure: the prefill DTO for a redeemable invite, or null (→ generic 404). */
export function invitePrefill(inv: Record<string, any> | null | undefined, nowMs: number = Date.now()): Record<string, string> | null {
  if (!inv || inv.status !== 'pending') return null;
  if (isInviteExpired(inv.expiresAt, nowMs)) return null;
  const out: Record<string, string> = {};
  for (const f of INVITE_PREFILL_FIELDS) out[f] = typeof inv[f] === 'string' ? inv[f] : '';
  // Wave17: prefill role allowlist — never surface admin/gc/pm.
  if (!['sub', 'subcontractor', 'vendor', 'supplier', 'designer', 'client', 'homeowner']
    .includes(out.role.toLowerCase())) out.role = '';
  return out;
}

export function registerPortalInviteResolveRoute(app: any, db: admin.firestore.Firestore): void {
  app.post('/api/portal-invites/resolve', async (req: any, res: any) => {
    try {
      if (!allowResolveAttempt(clientKey(req))) {
        return res.status(429).json({ error: 'Too many requests — try again later' });
      }
      const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
      if (!INVITE_TOKEN_RE.test(token)) return res.status(404).json(GENERIC_NOT_FOUND);

      const snap = await db.collection('portalInvites').where('token', '==', token).limit(1).get();
      if (snap.empty) return res.status(404).json(GENERIC_NOT_FOUND);
      const inv = snap.docs[0].data() || {};
      // Defense in depth: the stored token must equal the presented one.
      if (inv.token !== token) return res.status(404).json(GENERIC_NOT_FOUND);
      const prefill = invitePrefill(inv);
      if (!prefill) return res.status(404).json(GENERIC_NOT_FOUND);
      return res.json(prefill);
    } catch (e: any) {
      // Never log the token.
      console.error('[portal-invites/resolve] error:', e?.message || e);
      return res.status(500).json({ error: 'Failed to resolve invitation' });
    }
  });
}
