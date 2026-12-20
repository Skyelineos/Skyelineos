// Rate limiting for public + paid routes (Wave34).
//
// Before this, no route had any limit: public forms could be spammed,
// token endpoints brute-forced for free, and every Anthropic-backed
// route was a cost amplifier for any signed-in account.
//
// Design: fixed-window counters in process memory, keyed by a hash of
// (bucket, client IP) for public routes and (bucket, Authorization
// header) for authenticated paid routes — the raw IP/token is never
// stored. Honest limitation: Cloud Functions runs many instances, so
// the effective cap is per-instance, not global. This is a first line
// that makes single-source floods/brute-force expensive and caps a
// runaway client loop; App Check / Cloud Armor remains the global
// gate (Tyler-gated infra, not code).
//
// Buckets are deliberately generous for legitimate use (a sub
// refreshing a bid link, a designer batch-rendering, Places
// autocomplete while typing) and tight only where a human cannot
// plausibly hit them (public form posts, token guessing).

import { createHash } from 'crypto';

export interface RateLimitBucket {
  name: string;
  limit: number;
  windowMs: number;
  /** 'ip' for public routes, 'auth' for signed-in paid routes. */
  keyBy: 'ip' | 'auth';
  test: (method: string, path: string) => boolean;
}

const MIN = 60_000;
const HOUR = 60 * MIN;

const PAID_AI_PATHS: RegExp[] = [
  /^\/api\/ai\/render$/,
  /^\/api\/analyze-bill$/,
  /^\/api\/content\/analyze-media$/,
  /^\/api\/extract-estimate$/,
  /^\/api\/bid-compare\/(extract-bid|analyze)$/,
  /^\/api\/communications\/(threads\/[^/]+\/(analyze|summarize)|summarize-project)$/,
  /^\/api\/designer\/ai\/[^/]+$/,
  /^\/api\/marketing\/ai-draft$/,
  /^\/api\/sms\/generate$/,
  /^\/api\/ingestionLab\/brain\/process$/,
  /^\/api\/ap\/(scan|ocr-backfill|backfill)$/,
  /^\/api\/expenses\/capture$/,
  /^\/api\/ai-inbox\/[^/]+\/reprocess$/,
];

export const RATE_LIMIT_BUCKETS: RateLimitBucket[] = [
  {
    // Token-as-auth guessing: bid magic links, proposal sign links,
    // portal invites. 60/10min per IP is far above a human clicking
    // an emailed link, far below useful brute force of 144-bit tokens.
    name: 'public-token',
    limit: 60,
    windowMs: 10 * MIN,
    keyBy: 'ip',
    test: (_m, p) =>
      /^\/api\/bid-requests\/by-token\//.test(p) ||
      /^\/api\/proposals\/sign\//.test(p) ||
      p === '/api/portal-invites/resolve',
  },
  {
    // Public form posts (spam/client-doc flooding).
    name: 'public-form',
    limit: 20,
    windowMs: HOUR,
    keyBy: 'ip',
    test: (m, p) =>
      m === 'POST' &&
      (p === '/api/contact' || p === '/api/feedback/guest' || p === '/api/leads/public-intake'),
  },
  {
    // Secret-gated lead intake: Apps Script shares egress IPs, so the
    // cap is higher, but secret guessing still gets throttled.
    name: 'lead-intake-secret',
    limit: 120,
    windowMs: HOUR,
    keyBy: 'ip',
    test: (m, p) => m === 'POST' && p === '/api/leads/intake',
  },
  {
    // Signed webhooks (Twilio/QBO/Stripe): signature is the gate;
    // this only caps a flood. Generous so a busy call day never trips.
    name: 'webhook',
    limit: 600,
    windowMs: 10 * MIN,
    keyBy: 'ip',
    test: (_m, p) =>
      p === '/api/sms/inbound' ||
      p === '/api/sms/webhook' ||
      p.startsWith('/api/voice/') ||
      p === '/api/qbo/webhook' ||
      p === '/api/stripe/webhook',
  },
  {
    // Anthropic-backed routes, per signed-in caller.
    name: 'paid-ai',
    limit: 120,
    windowMs: HOUR,
    keyBy: 'auth',
    test: (m, p) => m === 'POST' && PAID_AI_PATHS.some((re) => re.test(p)),
  },
  {
    // Google Places proxy: autocomplete fires per keystroke burst.
    name: 'places',
    limit: 600,
    windowMs: HOUR,
    keyBy: 'auth',
    test: (_m, p) => p.startsWith('/api/places/'),
  },
];

interface WindowEntry {
  count: number;
  resetAt: number;
}

export function clientIp(req: any): string {
  // Behind Firebase Hosting / Cloud Run the chain is
  //   [client-supplied spoof...], <real client>, <Google edge>
  // so the trustworthy client is the SECOND-LAST entry (the last is
  // Google's shared edge — keying on it collapses every visitor into
  // one bucket an attacker can exhaust for everyone; keying on the
  // first lets an attacker rotate a fake prefix for a fresh bucket).
  // A single entry (emulator/direct) is the client itself.
  const xff = req?.headers?.['x-forwarded-for'];
  const raw = Array.isArray(xff) ? xff.join(',') : typeof xff === 'string' ? xff : '';
  const parts = raw.split(',').map((x) => x.trim()).filter(Boolean);
  const picked = parts.length >= 2 ? parts[parts.length - 2] : parts[0];
  const ip = String(picked || req?.ip || req?.socket?.remoteAddress || 'unknown').trim();
  return ip || 'unknown';
}

/** Express routing is case-insensitive + trailing-slash tolerant, so
 *  bucket matching must normalize the same way or /api/leads/intake/
 *  and /API/AI/RENDER reach handlers with no limit. */
export function normalizeRatePath(raw: string): string {
  let p = String(raw || '').split('?')[0];
  try { p = decodeURIComponent(p); } catch { /* keep raw */ }
  p = p.toLowerCase().replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p;
}

/**
 * Stable per-user key for paid routes: the JWT `sub` claim. Keying on
 * the raw Authorization header let a caller reset their bucket by
 * refreshing their ID token (new header, same user). The sub is read
 * unverified ONLY for bucketing — paid routes still verify the token
 * downstream. The bucket key also includes the client IP (below), so
 * a forged sub from another network cannot exhaust the victim's
 * bucket; same-NAT forgery remains a bounded residual.
 */
export function authSubject(req: any): string | null {
  const auth = String(req?.headers?.authorization || '');
  const m = auth.match(/^Bearer\s+([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\./);
  if (!m) return null;
  try {
    const payload = JSON.parse(Buffer.from(m[2], 'base64url').toString('utf8'));
    const sub = payload?.sub || payload?.user_id;
    return typeof sub === 'string' && sub ? `uid:${sub}` : null;
  } catch { return null; }
}

function bucketKey(bucket: RateLimitBucket, req: any): string {
  const sub = bucket.keyBy === 'auth' ? authSubject(req) : null;
  const identity = sub ? `${sub}@${clientIp(req)}` : clientIp(req);
  return createHash('sha256').update(`${bucket.name}:${identity}`).digest('hex');
}

export interface RateLimitDecision {
  allowed: boolean;
  bucket?: string;
  limit?: number;
  remaining?: number;
  retryAfterSec?: number;
}

/** Pure-ish limiter core, exported for tests with an injected clock. */
export function createRateLimiter(now: () => number = Date.now) {
  const windows = new Map<string, WindowEntry>();
  return {
    check(req: any): RateLimitDecision {
      const method = String(req?.method || 'GET').toUpperCase();
      const path = normalizeRatePath(String(req?.path || req?.url || ''));
      const bucket = RATE_LIMIT_BUCKETS.find((b) => b.test(method, path));
      if (!bucket) return { allowed: true };
      const t = now();
      // Opportunistic sweep so the map cannot grow unbounded.
      if (windows.size > 10_000) {
        for (const [k, v] of windows) if (v.resetAt <= t) windows.delete(k);
      }
      const key = bucketKey(bucket, req);
      let entry = windows.get(key);
      if (!entry || entry.resetAt <= t) {
        entry = { count: 0, resetAt: t + bucket.windowMs };
        windows.set(key, entry);
      }
      entry.count += 1;
      if (entry.count > bucket.limit) {
        return {
          allowed: false,
          bucket: bucket.name,
          limit: bucket.limit,
          remaining: 0,
          retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - t) / 1000)),
        };
      }
      return {
        allowed: true,
        bucket: bucket.name,
        limit: bucket.limit,
        remaining: bucket.limit - entry.count,
      };
    },
    _size: () => windows.size,
  };
}

const shared = createRateLimiter();

/** Express middleware. Mount before public routes in index.ts. */
export function rateLimitMiddleware(req: any, res: any, next: any) {
  const decision = shared.check(req);
  if (decision.allowed) return next();
  res.setHeader?.('Retry-After', String(decision.retryAfterSec));
  return res.status(429).json({
    error: 'Too many requests — please wait and try again.',
    retryAfterSec: decision.retryAfterSec,
  });
}
