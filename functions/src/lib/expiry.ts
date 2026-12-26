/**
 * Shared expiry parsing for invitation capabilities
 * (SKY-003 round 10, F1 — ChatGPT ninth review).
 *
 * Used by both redemption paths that honor an invitation capability:
 *   - POST /api/sub/post-signup-link (portalInvites)
 *   - GET /api/bid-requests/by-token/:token (bidInviteTokens)
 *
 * One parser, one fail-closed rule, so the two surfaces cannot drift
 * apart again (round 6 fixed the portal path's string-only check while
 * the token endpoint still treated a missing expiry as live, and
 * round 8 grandfathered missing expiries on the portal path).
 *
 * FAIL-CLOSED RULE: a missing, empty, or unparseable expiry is treated
 * as EXPIRED. This reverses the round-8 grandfathering decision (old
 * no-expiry invites "remain valid until used or revoked") — the ninth
 * review found that a non-expiring invitation capability is itself the
 * vulnerability. Staff reissue legitimate old invitations with a fresh
 * 30-day expiry; nothing is auto-revoked or reissued here.
 */
export function parseExpiryMs(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof (value as any)?.toMillis === 'function') {
    try {
      const t = (value as any).toMillis();
      return typeof t === 'number' && Number.isFinite(t) ? t : null;
    } catch {
      return null;
    }
  }
  if (typeof (value as any)?.toDate === 'function') {
    try {
      const d = (value as any).toDate();
      return d instanceof Date && Number.isFinite(d.getTime()) ? d.getTime() : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Is an invitation capability expired? Missing, empty, or unparseable
 * expiry FAILS CLOSED (treated as expired). A present, parseable
 * expiry is expired when it is in the past.
 */
export function isInviteExpired(value: unknown, nowMs: number = Date.now()): boolean {
  const ms = parseExpiryMs(value);
  if (ms === null) return true;
  return ms < nowMs;
}
