/**
 * Contract-total guard for change-order creation (QA wave 2C, Dec 17 2026).
 *
 * 10 of 11 live projects have no contract total recorded. The server
 * decision endpoint already refuses to APPROVE a non-zero CO against a
 * missing contractAmount (409, Dec 16) — but the CO could still be
 * created, sent to the client, and only fail at approval time. This
 * guard blocks creation up front with a clear message.
 *
 * Unknown is never zero: a missing/null contractAmount, and the `0`
 * that ImportCenter writes when the source cell is blank, both mean
 * "not recorded" — not a $0 contract. A present-but-invalid value
 * (string, NaN, boolean, …) is corrupt data and also blocks; budget /
 * estimatedBudget are estimates, never a contract base (same rule as
 * the server guard — no fallback).
 *
 * A $0 change order changes no contract total, so it is allowed even
 * without a contract amount, mirroring the server decision guard.
 *
 * Round 9 (Dec 22, 2026): `amount` is the SIGNED delta (a credit CO
 * passes -abs(amount), matching the server's signedChangeOrderDelta).
 * A credit that would take the contract total to $0 or below is
 * blocked here too — the server approval guard rejects it inside its
 * transaction regardless, but failing at creation is clearer than a
 * pending CO that can never be approved. Exactly $0 is rejected: $0
 * is the "not recorded" sentinel, not a real contract total.
 */

export type ContractGuardResult =
  | { ok: true }
  | { ok: false; reason: 'no-project' | 'missing' | 'invalid' | 'invalid-amount' | 'exceeds-contract'; message: string };

export function checkContractForChangeOrder(
  project: { contractAmount?: unknown } | null | undefined,
  amount: number,
): ContractGuardResult {
  if (!Number.isFinite(amount)) {
    return {
      ok: false,
      reason: 'invalid-amount',
      message: 'Enter a valid change order amount before creating it.',
    };
  }
  if (amount === 0) return { ok: true };
  if (!project) {
    return {
      ok: false,
      reason: 'no-project',
      message:
        'Select a project first. A change order with no project has no contract total to change, and it cannot be approved later.',
    };
  }
  const raw = project.contractAmount;
  if (raw === undefined || raw === null || raw === 0) {
    return {
      ok: false,
      reason: 'missing',
      message:
        'This project has no contract total recorded, so a change order cannot be created against it yet. Record the contract total on the project first — an unknown contract total is not $0.',
    };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return {
      ok: false,
      reason: 'invalid',
      message:
        'This project\'s recorded contract total is not a valid number, so a change order cannot be created against it. Fix the contract total on the project first.',
    };
  }
  // Cent precision, mirroring the server guard: float residue must
  // not sneak a zeroed contract past as a tiny positive total.
  if (Math.round((raw + amount) * 100) <= 0) {
    return {
      ok: false,
      reason: 'exceeds-contract',
      message:
        'This credit is as large as the whole contract total, so it would reduce the contract total to $0 or less. A contract total must stay above $0 — reduce the credit, or have an admin correct the project\'s contract total first.',
    };
  }
  return { ok: true };
}
