// Shared vendor-row transaction helpers (SKY-003 round 12, Fix 5).
//
// The submit and manual-bid routes both flip a vendors[] row as part
// of recording a bid. The row must be re-resolved from the FRESH
// vendors array inside the transaction, and the re-picked row must be
// the SAME invitation the caller was authorized against — otherwise a
// mid-flight edit (reassignment, contact change) could flip the wrong
// row. Both routes share this re-resolution so the rule is enforced
// identically in both, instead of each route carrying its own copy
// that can drift.
//
// What this helper does NOT do: re-check the CONTACT PROOF the
// authorization depended on. Row identity (linked uid, contact id,
// email) proves the row is the same invitation; it does not prove the
// backing contact link still holds. Each route re-checks its own
// contact proof inside the transaction after this helper returns
// (the submit route aborts a sub submission whose trusted link was
// revoked; the manual route recomputes the ownerDisputed stamp from
// the fresh contact).

import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';

/** The three identity fields a vendors[] row carries. Two rows are the
 *  same invitation only when all three agree. */
export function sameVendorIdentity(a: any, b: any): boolean {
  const f = (row: any, k: string) =>
    typeof row?.[k] === 'string' ? row[k] : '';
  return (
    f(a, 'linkedUserId') === f(b, 'linkedUserId') &&
    f(a, 'contactId') === f(b, 'contactId') &&
    f(a, 'email') === f(b, 'email')
  );
}

/**
 * Re-read the bid request inside a transaction and re-resolve the
 * vendor row from the FRESH vendors array.
 *
 * @param tx the Firestore transaction (all reads before any write)
 * @param bidRequestRef the bid request doc ref
 * @param preTxRow the vendor row the caller was authorized against
 *   before the transaction (null when no row resolved — the
 *   staff paper-trail path — in which case no re-resolution runs)
 * @param resolve the route's row resolver: (freshVendors) => index,
 *   using the SAME identity inputs as the pre-transaction resolution
 * @returns the fresh request data, a copy of the fresh vendors array,
 *   and the re-resolved index (-1 when preTxRow is null)
 * @throws a 409 error when the request is gone, the row no longer
 *   resolves, or the re-picked row is a different invitation
 */
export async function reResolveVendorRow(
  tx: admin.firestore.Transaction,
  bidRequestRef: admin.firestore.DocumentReference,
  preTxRow: any | null,
  resolve: (vendors: any[]) => number,
): Promise<{ request: any; vendors: any[]; idx: number }> {
  const txReqSnap = await tx.get(bidRequestRef);
  if (!txReqSnap.exists) {
    throw Object.assign(
      new Error('Bid request changed during submission — please resubmit.'),
      { status: 409 },
    );
  }
  const txBr = txReqSnap.data() as any;
  const freshVendors: any[] = Array.isArray(txBr.vendors) ? [...txBr.vendors] : [];
  let txIdx = -1;
  if (preTxRow) {
    txIdx = resolve(freshVendors);
    if (txIdx < 0) {
      throw Object.assign(
        new Error('Your vendor invitation changed during submission — please resubmit.'),
        { status: 409 },
      );
    }
    // The re-picked row must be the SAME invitation the submission
    // was authorized against — a row edited to name someone else
    // mid-flight aborts instead of being flipped.
    if (!sameVendorIdentity(freshVendors[txIdx], preTxRow)) {
      throw Object.assign(
        new Error('Your vendor invitation changed during submission — please resubmit.'),
        { status: 409 },
      );
    }
  }
  return { request: txBr, vendors: freshVendors, idx: txIdx };
}

/** Wave38: a bid request that is awarded/closed/cancelled accepts no
 *  new submissions — resubmitting after award repointed the vendor
 *  row and dropped a fresh 'received' bid into leveling. Checked on
 *  the FRESH request inside the transaction. */
export function assertBidRequestOpen(request: any): void {
  const status = typeof request?.status === 'string'
    ? request.status.toLowerCase() : '';
  if (['awarded', 'closed', 'cancelled', 'canceled', 'complete', 'completed'].includes(status)) {
    throw Object.assign(
      new Error('This bid request is closed — submissions are no longer accepted.'),
      { status: 409 },
    );
  }
}

/**
 * Wave38: legitimate resubmission supersedes the vendor row's prior
 * bid in the same transaction instead of orphaning it as a second
 * live 'received' bid. Reads the prior bid (call before any tx
 * write); returns a writer to invoke after reads complete, or null
 * when there is nothing to supersede. An awarded/selected prior bid
 * aborts — that state must never be silently replaced.
 */
export async function planSupersedePriorBid(
  tx: admin.firestore.Transaction,
  db: admin.firestore.Firestore,
  priorBidId: unknown,
  newBidId: string,
): Promise<(() => void) | null> {
  if (typeof priorBidId !== 'string' || !priorBidId || priorBidId === newBidId) {
    return null;
  }
  const priorRef = db.collection('bids').doc(priorBidId);
  const snap = await tx.get(priorRef);
  if (!snap.exists) return null;
  const status = String((snap.data() as any)?.status || '').toLowerCase();
  if (['awarded', 'selected'].includes(status)) {
    throw Object.assign(
      new Error('This bid has already been awarded — it cannot be replaced.'),
      { status: 409 },
    );
  }
  if (status === 'superseded') return null;
  return () => {
    tx.update(priorRef, {
      status: 'superseded',
      supersededByBidId: newBidId,
      supersededAt: FieldValue.serverTimestamp(),
    });
  };
}
