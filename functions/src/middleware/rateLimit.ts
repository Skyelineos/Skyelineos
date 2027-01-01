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
import { isIP } from 'net';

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
      /^\/api\/trade-progress\/by-token\//.test(p) ||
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
    // OAuth callbacks: state guessing + a Firestore tx per hit.
    name: 'oauth-callback',
    limit: 60,
    windowMs: 10 * MIN,
    keyBy: 'ip',
    test: (_m, p) => p === '/qbo/oauth/callback'
      || /^\/api\/ingestionlab\/oauth\/(gmail|drive|calendar)\/callback$/.test(p),
  },
  {
    name: 'health',
    limit: 120,
    windowMs: 10 * MIN,
    keyBy: 'ip',
    test: (_m, p) => p === '/api/health',
  },
  {
    // Authenticated outbound comms / dispatch: spam + cost surface.
    name: 'outbound-comms',
    limit: 120,
    windowMs: HOUR,
    keyBy: 'auth',
    test: (m, p) => m === 'POST' && (
      p === '/api/sms/send' || p === '/api/send-portal-invite'
      || p === '/api/send-portal-invite-sms'
      || p === '/api/bid-packages/dispatch'
      || p === '/api/bid-requests/send'
      || /^\/api\/estimates\/[^/]+\/send-to-client$/.test(p)
      || /^\/api\/ingestionlab\/(ingest\/|upload)/.test(p)),
  },
  {
    // Default POST cap: unbucketed paths still get a flood ceiling
    // (parser runs before auth on public allowlist; see index.ts).
    name: 'default-post',
    limit: 600,
    windowMs: HOUR,
    keyBy: 'ip',
    test: (m, p) => m === 'POST' && p.startsWith('/api/') && !p.startsWith('/api/places/'),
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
  // Hop count depends on the entrypoint, and both are live:
  //  - Firebase Hosting rewrite: [spoof...], <real client>, <Google edge>
  //    -> real client is SECOND-LAST.
  //  - Direct run.app / cloudfunctions.net (client API base uses it):
  //    [spoof...], <real client> (GFE appends the peer) -> real client
  //    is LAST; second-last would be attacker-supplied and rotatable.
  // Host distinguishes them (Cloud Run rejects unknown Host values,
  // so a direct caller cannot claim the Hosting hostname).
  const xff = req?.headers?.['x-forwarded-for'];
  const raw = Array.isArray(xff) ? xff.join(',') : typeof xff === 'string' ? xff : '';
  const parts = raw.split(',').map((x) => x.trim()).filter(Boolean)
    .map((x) => x.replace(/^\[(.*)\](?::\d+)?$/, '$1').replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1'))
    .filter((x) => isIP(x));
  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '')
    .split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');
  const direct = host.endsWith('.run.app') || host.endsWith('.cloudfunctions.net');
  const picked = parts.length >= 2
    ? (direct ? parts[parts.length - 1] : parts[parts.length - 2])
    : parts[0];
  const fallback = String(req?.ip || req?.socket?.remoteAddress || '').trim()
    .replace(/^::ffff:/, '');
  const ip = picked || (isIP(fallback) ? fallback : 'unknown');
  return canonicalIp(ip);
}

/** Canonical identity key: IPv4-mapped and expanded/compressed IPv6
 *  spellings of one address must share a bucket. */
export function canonicalIp(ip: string): string {
  const v = String(ip || '').trim().toLowerCase().split('%')[0];
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  if (!v.includes(':')) return v || 'unknown';
  const [head, tail] = v.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  if (tail === undefined && headParts.length !== 8) return v;
  const missing = 8 - headParts.length - tailParts.length;
  if (missing < 0) return v;
  const groups = [...headParts, ...Array(missing).fill('0'), ...tailParts]
    .map((g) => parseInt(g || '0', 16).toString(16));
  // Compress longest zero run (>=2).
  let best = -1, bestLen = 0, cur = -1, curLen = 0;
  groups.forEach((g, i) => {
    if (g === '0') { if (cur < 0) { cur = i; curLen = 1; } else curLen++; if (curLen > bestLen) { best = cur; bestLen = curLen; } }
    else { cur = -1; curLen = 0; }
  });
  if (bestLen < 2) return groups.join(':');
  return `${groups.slice(0, best).join(':')}::${groups.slice(best + bestLen).join(':')}`;
}

/** Express routing is case-insensitive + trailing-slash tolerant, so
 *  bucket matching must normalize the same way or /api/leads/intake/
 *  and /API/AI/RENDER reach handlers with no limit. */
export function normalizeRatePath(raw: string): string {
  let p = String(raw || '').split('?')[0];
  try { p = decodeURIComponent(p); } catch { /* keep raw */ }
  p = p.toLowerCase().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  // Strip ;path-params and resolve dot segments so alternate
  // spellings of a bucketed route cannot slip past matching.
  const segs: string[] = [];
  for (const seg of p.split('/')) {
    const clean = seg.split(';')[0];
    if (!clean || clean === '.') continue;
    if (clean === '..') { segs.pop(); continue; }
    segs.push(clean);
  }
  return '/' + segs.join('/');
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

function bucketIdentityIp(req: any): string {
  const ip = clientIp(req);
  if (ip.includes(':')) {
    // Collapse IPv6 to /64: privacy-address rotation within a LAN
    // must not mint fresh buckets.
    const groups = ip.split('::')[0].split(':').filter(Boolean);
    return groups.slice(0, 4).join(':') + '::/64';
  }
  return ip;
}

function bucketKey(bucket: RateLimitBucket, req: any): string {
  let identity = bucketIdentityIp(req);
  if (bucket.keyBy === 'auth') {
    // Verified uid (set by authMiddleware) is the only unforgeable,
    // IP-rotation-proof key. The unverified-sub+IP fallback exists
    // only for direct unit checks; in production the auth buckets
    // run in authenticatedRateLimitMiddleware AFTER the auth gate,
    // so a forged sub is rejected before it can poison a bucket.
    const uid = req?.user?.uid;
    if (typeof uid === 'string' && uid) identity = `uid:${uid}`;
    else {
      const sub = authSubject(req);
      if (sub) identity = `${sub}@${bucketIdentityIp(req)}`;
    }
  }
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
    check(req: any, keyBy?: 'ip' | 'auth'): RateLimitDecision {
      const method = String(req?.method || 'GET').toUpperCase();
      if (method === 'OPTIONS') return { allowed: true }; // CORS preflight
      const path = normalizeRatePath(String(req?.path || req?.url || ''));
      const bucket = RATE_LIMIT_BUCKETS.find(
        (b) => (!keyBy || b.keyBy === keyBy) && b.test(method, path));
      if (!bucket) return { allowed: true };
      const t = now();
      // Hard cap: sweep expired, then evict oldest-reset entries so
      // rotating keys cannot grow the map unboundedly in a window.
      if (windows.size > 10_000) {
        for (const [k, v] of windows) if (v.resetAt <= t) windows.delete(k);
        if (windows.size > 10_000) {
          const sorted = [...windows.entries()].sort((a, b) => a[1].resetAt - b[1].resetAt);
          for (const [k] of sorted.slice(0, windows.size - 10_000)) windows.delete(k);
        }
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

/** Public/IP buckets. Mount before the body parser in index.ts. */
export function rateLimitMiddleware(req: any, res: any, next: any) {
  return applyDecision(shared.check(req, 'ip'), res, next);
}

/** Paid/auth buckets. Mount AFTER the /api auth gate so req.user.uid
 *  is verified — forged JWT subs never reach the counter. */
export function authenticatedRateLimitMiddleware(req: any, res: any, next: any) {
  return applyDecision(shared.check(req, 'auth'), res, next);
}

function applyDecision(decision: RateLimitDecision, res: any, next: any) {
  if (decision.allowed) return next();
  res.setHeader?.('Retry-After', String(decision.retryAfterSec));
  return res.status(429).json({
    error: 'Too many requests — please wait and try again.',
    retryAfterSec: decision.retryAfterSec,
  });
}
