/**
 * Production write suspension for the bid system (SKY-003 round 13,
 * Fix 4 — ChatGPT twelfth review, gate: "finalize enforceable
 * production write suspension").
 *
 * The production migration (scripts/migrate-bid-ownership.mjs) rewrites
 * bid ownership and invitation authorization fields in batched chunks,
 * NOT in a single database-wide transaction. Any bid/bid-request write
 * landing mid-migration can be overwritten by a later chunk, or can
 * itself overwrite a migrated record — so the rollout requires an
 * ENFORCEABLE suspension, not an ask: active browser sessions, API
 * submissions, manual recordings, background functions, integrations,
 * and queued requests must all be blocked, not merely asked not to
 * write. (ChatGPT twelfth review: relying exclusively on asking
 * staff/subcontractors not to use the app is NOT approved.)
 *
 * Mechanism: a single Firestore doc, system/maintenance, with a
 * boolean field `bidsWriteSuspended`. Two independent enforcement
 * layers read it:
 *
 *   1. Firestore rules (firestore.rules, maintenanceOn()): every
 *      client-SDK write to `bids` and to
 *      `projects/{projectId}/bidRequests` is denied while the flag is
 *      on. This covers active browser sessions and any other direct
 *      Firestore writer. Reads stay open — staff need to read during
 *      the window to verify the migration.
 *   2. Cloud Functions routes (this helper): every Functions writer
 *      of bids/bidRequests checks the flag at the start of its
 *      handler and returns 503 while suspended. The Admin SDK
 *      bypasses rules, so the rules layer alone cannot stop API
 *      writers. Routes covered: submit, record-manual, send,
 *      award (including the queued-approval path, via executeAward),
 *      dispatch, delete, and the token endpoint's viewed-flip
 *      (the GET itself still serves the invitation — only the flip
 *      is skipped).
 *
 * The migration script itself uses the Admin SDK and does NOT check
 * the flag — it is the writer the suspension exists to protect. Its
 * --apply path DOES refuse to run unless the flag is on (see
 * assertWritesSuspended in scripts/migrate-bid-ownership.mjs), so
 * an operator cannot apply a migration against a live-writing
 * production by mistake.
 *
 * Toggling: an admin sets the flag in the Firebase console
 * (Firestore → system/maintenance → bidsWriteSuspended) or with
 * scripts/set-maintenance-flag.mjs. Only admins may write the doc
 * (rules: system/maintenance match). The doc's absence means NOT
 * suspended — normal operation must never depend on a doc existing.
 *
 * Honest limits (see the rollout runbook):
 *   - A request that passed its suspension check microseconds before
 *     the flag flips can still land — the flag blocks NEW writes
 *     after it is set, it cannot recall in-flight ones. The
 *     runbook's post-migration no-writes check and the second
 *     convergence run absorb any straggler.
 *   - On a flag READ error the routes fail CLOSED (log a warning
 *     and return 503) — SKY-003 round 14 (Fix 2, ChatGPT
 *     thirteenth review P1). Round 13 failed open so a transient
 *     read failure would not 503 normal traffic, but that made the
 *     suspension unenforceable exactly when it matters: during the
 *     migration window, a flag-read error would silently re-open
 *     every API writer. The tradeoff is accepted the other way: if
 *     Firestore cannot be read, bid writes (which need Firestore
 *     anyway) pause with a clear 503 instead of proceeding
 *     unsuspended. The migration --apply guard fails closed too.
 */
import * as admin from 'firebase-admin';

export const MAINTENANCE_DOC_ID = 'maintenance';
export const BIDS_SUSPENDED_FIELD = 'bidsWriteSuspended';

/** Returned to API callers while bid writes are suspended. */
export const BIDS_SUSPENDED_MESSAGE =
  'Bid writes are temporarily suspended for a data migration. Please try again in a few minutes.';

/**
 * True when the system/maintenance doc says bid writes are
 * suspended. Missing doc (or missing/false field) means NOT
 * suspended. A read error logs a warning and fails CLOSED
 * (returns true) — see the header comment (round 14, Fix 2).
 */
export async function isBidsWriteSuspended(
  db: admin.firestore.Firestore,
): Promise<boolean> {
  try {
    const snap = await db.collection('system').doc(MAINTENANCE_DOC_ID).get();
    if (!snap.exists) return false;
    const data = snap.data() as any;
    return data?.[BIDS_SUSPENDED_FIELD] === true;
  } catch (e: any) {
    console.warn(
      '[maintenance] Could not read suspension flag — failing CLOSED (treating as suspended):',
      e?.message || e,
    );
    return true;
  }
}
