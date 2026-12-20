// Bearer-token hashing + constant-time secret comparison (Wave34).
//
// Bid invite tokens are capabilities: anyone holding one can view the
// invitation. Storing them plaintext (doc id + `token` field) meant a
// Firestore read/export leak handed out live magic links. New lookup
// docs are keyed by sha256(token) and carry no plaintext; the public
// endpoint dual-reads legacy plaintext docs and migrates them on use
// so already-emailed links keep working.
import { createHash, timingSafeEqual } from 'crypto';

export function hashBearerToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Constant-time string equality for shared secrets. Both sides are
 * hashed first so timingSafeEqual always compares equal-length
 * buffers and neither length nor prefix leaks through timing.
 * Missing/non-string input is never equal (fail closed).
 */
export function timingSafeStringEqual(a: unknown, b: unknown): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}
