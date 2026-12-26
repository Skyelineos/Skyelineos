/**
 * Wave34 rate-limit + token-hash regression tests.
 */
import { describe, test, expect } from '@jest/globals';
import { createRateLimiter, clientIp, canonicalIp } from '../rateLimit';
import { hashBearerToken, timingSafeStringEqual } from '../../lib/tokenHash';

function req(method: string, path: string, ip = '1.2.3.4', auth?: string) {
  return {
    method,
    path,
    headers: {
      'x-forwarded-for': `10.0.0.1, ${ip}, 172.16.0.1`,
      ...(auth ? { authorization: auth } : {}),
    },
  };
}

describe('rate limiter buckets', () => {
  test('public token endpoint: 60/10min per IP, then 429 decision with retry', () => {
    let t = 1_000_000;
    const rl = createRateLimiter(() => t);
    for (let i = 0; i < 60; i++) {
      expect(rl.check(req('GET', '/api/bid-requests/by-token/abc')).allowed).toBe(true);
    }
    const blocked = rl.check(req('GET', '/api/bid-requests/by-token/abc'));
    expect(blocked.allowed).toBe(false);
    expect(blocked.bucket).toBe('public-token');
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
    // Different IP unaffected; window expiry resets.
    expect(rl.check(req('GET', '/api/bid-requests/by-token/abc', '5.6.7.8')).allowed).toBe(true);
    t += 10 * 60_000 + 1;
    expect(rl.check(req('GET', '/api/bid-requests/by-token/abc')).allowed).toBe(true);
  });

  test('public forms capped at 20/hour; secret intake separate bucket', () => {
    const rl = createRateLimiter(() => 2_000_000);
    for (let i = 0; i < 20; i++) {
      expect(rl.check(req('POST', '/api/leads/public-intake')).allowed).toBe(true);
    }
    expect(rl.check(req('POST', '/api/contact')).allowed).toBe(false);
    // Secret-gated intake is its own bucket (Apps Script shared IP).
    expect(rl.check(req('POST', '/api/leads/intake')).allowed).toBe(true);
  });

  test('paid AI keyed by caller, not IP; places has its own generous bucket', () => {
    const rl = createRateLimiter(() => 3_000_000);
    const jwt = (sub: string, sig: string) => `Bearer ${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.${sig}`;
    for (let i = 0; i < 120; i++) {
      expect(rl.check(req('POST', '/api/ai/render', '1.1.1.1', jwt('user-a','sig1'))).allowed).toBe(true);
    }
    // Token refresh (new signature, same sub+IP) does NOT reset bucket.
    expect(rl.check(req('POST', '/api/analyze-bill', '1.1.1.1', jwt('user-a','sig2'))).allowed).toBe(false);
    // Wave35: forged sub from another IP cannot poison victim bucket.
    expect(rl.check(req('POST', '/api/ai/render', '2.2.2.2', jwt('user-a','forged'))).allowed).toBe(true);
    expect(rl.check(req('POST', '/api/ai/render', '1.1.1.1', jwt('user-b','sig1'))).allowed).toBe(true);
    expect(rl.check(req('GET', '/api/places/autocomplete', '1.1.1.1', jwt('user-a','sig1'))).allowed).toBe(true);
  });

  test('ordinary authenticated routes are not limited', () => {
    const rl = createRateLimiter(() => 4_000_000);
    for (let i = 0; i < 500; i++) {
      expect(rl.check(req('GET', '/api/projects')).allowed).toBe(true);
    }
  });

  test('clientIp takes SECOND-LAST x-forwarded-for entry (real client; last is Google edge)', () => {
    expect(clientIp(req('GET', '/x', '9.9.9.9'))).toBe('9.9.9.9');
    // Spoofed prefix + shared edge cannot change/collapse the key.
    expect(clientIp({ headers: { 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 9.9.9.9, 172.16.0.1' } })).toBe('9.9.9.9');
    expect(clientIp({ headers: { 'x-forwarded-for': '9.9.9.9' } })).toBe('9.9.9.9');
    expect(clientIp({ headers: {}, ip: '8.8.8.8' })).toBe('8.8.8.8');
  });

  test('Wave36: direct run.app entrypoint keys on LAST entry (spoof prefix rotatable otherwise)', () => {
    expect(clientIp({ headers: { host: 'api-mtph34upva-uc.a.run.app', 'x-forwarded-for': '1.1.1.1, 9.9.9.9' } })).toBe('9.9.9.9');
    expect(clientIp({ headers: { host: 'skyelineos.web.app', 'x-forwarded-for': '1.1.1.1, 9.9.9.9, 172.16.0.1' } })).toBe('9.9.9.9');
    expect(clientIp({ headers: { 'x-forwarded-for': 'not-an-ip, 9.9.9.9, 172.16.0.1' } })).toBe('9.9.9.9');
  });

  test('Wave36: verified uid keys paid bucket across IPs; public check skips auth buckets', () => {
    const rl = createRateLimiter(() => 6_000_000);
    const asUser = (ip: string) => ({ ...req('POST', '/api/ai/render', ip), user: { uid: 'user-a' } });
    for (let i = 0; i < 120; i++) expect(rl.check(asUser('1.1.1.1'), 'auth').allowed).toBe(true);
    expect(rl.check(asUser('2.2.2.2'), 'auth').allowed).toBe(false);
    // Pre-auth (public) pass must not count paid routes at all.
    expect(rl.check(asUser('3.3.3.3'), 'ip').allowed).toBe(true);
    expect(rl.check(req('OPTIONS', '/api/places/autocomplete')).allowed).toBe(true);
  });

  test('Wave36: IPv6 spellings canonicalize to one bucket identity', () => {
    expect(canonicalIp('2001:0DB8:0000:0000:0000:0000:0000:0001')).toBe('2001:db8::1');
    expect(canonicalIp('2001:db8::1')).toBe('2001:db8::1');
    expect(canonicalIp('::ffff:9.9.9.9')).toBe('9.9.9.9');
    expect(clientIp({ headers: { 'x-forwarded-for': '2001:db8:0:0:0:0:0:1, 172.16.0.1' } })).toBe('2001:db8::1');
  });

  test('path spelling cannot bypass buckets (case / trailing slash)', () => {
    const rl = createRateLimiter(() => 5_000_000);
    for (let i = 0; i < 20; i++) rl.check(req('POST', '/api/leads/public-intake/'));
    expect(rl.check(req('POST', '/API/LEADS/PUBLIC-INTAKE')).allowed).toBe(false);
    expect(rl.check(req('POST', '/api/contact//')).allowed).toBe(false);
  });
});

describe('token hash + constant-time compare', () => {
  test('hashBearerToken is sha256 hex, deterministic, not the token', () => {
    const h = hashBearerToken('some-token-value-123456');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).toBe(hashBearerToken('some-token-value-123456'));
    expect(h).not.toContain('some-token');
  });

  test('timingSafeStringEqual: exact only, fail closed on missing', () => {
    expect(timingSafeStringEqual('secret-value', 'secret-value')).toBe(true);
    expect(timingSafeStringEqual('secret-value', 'secret-valuf')).toBe(false);
    expect(timingSafeStringEqual('secret', 'secret-value')).toBe(false);
    expect(timingSafeStringEqual(undefined, 'secret-value')).toBe(false);
    expect(timingSafeStringEqual('', '')).toBe(false);
    expect(timingSafeStringEqual(null, null)).toBe(false);
    // Length differences of every size fail (hash-then-compare).
    for (const n of [1, 8, 32, 64, 256]) {
      expect(timingSafeStringEqual('x'.repeat(n), 'x'.repeat(n + 1))).toBe(false);
      expect(timingSafeStringEqual('x'.repeat(n), 'x'.repeat(n))).toBe(true);
    }
  });
});
