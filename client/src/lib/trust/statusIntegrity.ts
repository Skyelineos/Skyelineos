// Status-integrity guards (UX audit P0-11 / P0-13, Dec 17 2026).
//
// A status that claims a real-world act happened — a contract was SIGNED,
// the CLIENT approved — must not be settable by a bare staff click with no
// evidence and no trace of who clicked. Two rules live here so every surface
// applies them the same way:
//
//   1. Contract "Signed" (and "Active", which implies signed) requires an
//      attached signed document. No document → the transition is blocked,
//      not just warned about. Paper signed offline is fine: upload the scan,
//      then mark signed.
//   2. Quorum approvals (bid set / addenda) recorded by someone other than
//      the role itself are labeled `staff_recorded_on_behalf` with the real
//      actor's uid/name/role. They are never presented as that role's own
//      click. (There is no client approval surface yet, so staff recording
//      an approval the client gave offline stays possible — but honest.)

import type { ContractStatus } from '@/lib/contracts/types';
import type { ApprovalRole } from '@/lib/ssot/types';

export interface Actor {
  uid: string;
  name?: string;
  /** Raw users/{uid}.role, e.g. 'admin' | 'gc' | 'projectManager' | 'client'. */
  role?: string;
}

export interface StatusHistoryEntry {
  status: string;
  actorUid: string;
  actorName?: string;
  actorRole?: string;
  /** How this status came to be — never silently implied. */
  source: 'staff_manual' | 'signed_document_attached' | 'system';
  at: string; // ISO
}

// Statuses that assert a signature exists.
const SIGNED_STATUSES: ContractStatus[] = ['signed', 'active'];

export interface ContractTransitionVerdict {
  ok: boolean;
  reason?: string;
}

/**
 * May this contract move `from` → `to` given its attached documents?
 * Staying in (or moving between) already-signed statuses is allowed so
 * legacy signed contracts without a scan aren't trapped; ENTERING a signed
 * status from an unsigned one requires the signed document.
 */
export function contractStatusTransitionGuard(input: {
  from: ContractStatus;
  to: ContractStatus;
  signedDocumentUrl?: string | null;
}): ContractTransitionVerdict {
  const enteringSigned =
    SIGNED_STATUSES.includes(input.to) && !SIGNED_STATUSES.includes(input.from);
  if (enteringSigned && !input.signedDocumentUrl) {
    return {
      ok: false,
      reason:
        'Attach the signed document first — a contract cannot be marked Signed (or Active) from a dropdown alone. If it was signed on paper, upload the scan, then set the status.',
    };
  }
  return { ok: true };
}

/** History entry stamped on save whenever the status actually changes. */
export function contractStatusHistoryEntry(input: {
  to: ContractStatus;
  signedDocumentUrl?: string | null;
  actor: Actor;
  at?: string;
}): StatusHistoryEntry {
  return {
    status: input.to,
    actorUid: input.actor.uid,
    actorName: input.actor.name,
    actorRole: input.actor.role,
    source:
      SIGNED_STATUSES.includes(input.to) && input.signedDocumentUrl
        ? 'signed_document_attached'
        : 'staff_manual',
    at: input.at ?? new Date().toISOString(),
  };
}

// ── Quorum approvals ────────────────────────────────────────────────────────

export type ApprovalSource = 'self' | 'staff_recorded_on_behalf';

/** Does this actor's own role satisfy the quorum role they're recording? */
export function actorMatchesApprovalRole(
  actorRole: string | undefined,
  role: ApprovalRole,
): boolean {
  const r = (actorRole || '').toLowerCase();
  switch (role) {
    case 'gc':
      return r === 'gc' || r === 'admin';
    case 'client':
      return r === 'client' || r === 'homeowner';
    case 'designer':
      return r === 'designer';
    default:
      return false;
  }
}

export interface ApprovalRecordFields {
  role: ApprovalRole;
  uid: string;
  name?: string;
  source: ApprovalSource;
  recordedByUid: string;
  recordedByName?: string;
  recordedByRole?: string;
}

/**
 * Build the approval record for a quorum click. `uid`/`name` always identify
 * the REAL person who clicked — never the role being recorded — and
 * `source` says plainly whether it was that role's own approval or staff
 * recording one given elsewhere.
 */
export function buildApprovalRecord(
  role: ApprovalRole,
  actor: Actor,
): ApprovalRecordFields {
  const self = actorMatchesApprovalRole(actor.role, role);
  return {
    role,
    uid: actor.uid,
    name: actor.name,
    source: self ? 'self' : 'staff_recorded_on_behalf',
    recordedByUid: actor.uid,
    recordedByName: actor.name,
    recordedByRole: actor.role,
  };
}

/** Human label for a stored approval, e.g. "client — recorded by Tyler (staff)". */
export function approvalLabel(a: {
  role: string;
  name?: string;
  source?: string;
  recordedByName?: string;
}): string {
  if (a.source === 'staff_recorded_on_behalf') {
    return `${a.role} — recorded by ${a.recordedByName || a.name || 'staff'} (staff, on behalf)`;
  }
  if (a.source === 'self') {
    return `${a.role} — approved by ${a.name || a.role}`;
  }
  // Legacy records predate source tracking; don't dress them up as verified.
  return `${a.role} — recorded${a.name ? ` by ${a.name}` : ''} (source not tracked)`;
}
