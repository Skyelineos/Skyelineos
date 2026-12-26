// Wave38: Twilio webhook replay defense.
//
// Twilio's signature is HMAC-SHA1 over URL + sorted params with no
// timestamp/nonce — a captured valid request validates forever, and
// Twilio's own timeout-retry re-executes slow handlers. Dedupe is
// the only defense: an atomic claim doc per event, created BEFORE
// any side effect. Duplicate delivery returns the stored response
// (or empty TwiML) with zero side effects.
//
// Crash semantics: claim-first is at-most-once. A `processing` claim
// older than the lease may be reclaimed (the first attempt died);
// money-adjacent writes use deterministic ids so a reclaim cannot
// double-create. Completed SMS claims are kept indefinitely —
// expiring them would reopen old-START-after-STOP opt-out replay.

import { createHash } from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';

export const TWILIO_CLAIMS = 'twilio_webhook_events';
const DEFAULT_LEASE_MS = 5 * 60 * 1000;

export interface ClaimResult {
  claimed: boolean;
  /** Stored TwiML from the first delivery, when completed. */
  response: string | null;
}

export function twilioClaimId(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/**
 * Atomically claim `key`. Returns claimed:false for a duplicate
 * (completed, or still processing within the lease). With
 * replayWindowMs, a completed claim older than the window may be
 * reclaimed — for voice gather turns, where the same phrase can
 * legitimately repeat minutes later on a live call.
 */
export async function claimTwilioEvent(
  db: any,
  key: string,
  opts: { leaseMs?: number; replayWindowMs?: number; nowMs?: number } = {},
): Promise<ClaimResult> {
  const now = opts.nowMs ?? Date.now();
  const leaseMs = opts.leaseMs ?? DEFAULT_LEASE_MS;
  const ref = db.collection(TWILIO_CLAIMS).doc(twilioClaimId(key));
  return db.runTransaction(async (tx: any) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const data = snap.data() || {};
      const claimedAt = typeof data.claimedAtMs === 'number' ? data.claimedAtMs : 0;
      const completedAt = typeof data.completedAtMs === 'number' ? data.completedAtMs : 0;
      if (data.status === 'completed') {
        const window = opts.replayWindowMs;
        if (!window || now - completedAt <= window) {
          return {
            claimed: false,
            response: typeof data.response === 'string' ? data.response : null,
          };
        }
        // Window passed: fall through and reclaim.
      } else if (now - claimedAt <= leaseMs) {
        return { claimed: false, response: null };
      }
      // Stale processing claim (crashed attempt) or expired window:
      // reclaim below.
    }
    tx.set(ref, {
      status: 'processing',
      claimedAtMs: now,
      completedAtMs: null,
      response: null,
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { claimed: true, response: null };
  });
}

export async function completeTwilioEvent(
  db: any,
  key: string,
  response: string | null,
  nowMs?: number,
): Promise<void> {
  const ref = db.collection(TWILIO_CLAIMS).doc(twilioClaimId(key));
  await ref.set({
    status: 'completed',
    completedAtMs: nowMs ?? Date.now(),
    response,
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true });
}

/** Release a claim whose processing failed before side effects
 *  completed, so Twilio's retry can reprocess. */
export async function releaseTwilioEvent(db: any, key: string): Promise<void> {
  const ref = db.collection(TWILIO_CLAIMS).doc(twilioClaimId(key));
  await ref.delete().catch(() => undefined);
}
