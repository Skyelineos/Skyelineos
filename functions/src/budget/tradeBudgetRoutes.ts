// Internal Budget Baseline — first slice (Dec 14, 2026).
//
// What this is: a staff-only, per-trade placeholder budget for a project.
// Each trade slot holds Tyler's rough internal number until real bids
// arrive, so the job has a complete financial picture from day one
// instead of $0 holes. Marsden is the pilot: its rough estimate total
// is $2,515,570.21 = 251557021 integer cents (MARSDEN_PILOT_TOTAL_CENTS).
//
// Non-negotiables baked into this module:
//   * INTEGER CENTS everywhere. No floats, no dollar amounts, no
//     numeric strings — validation rejects anything that is not a
//     non-negative safe integer number of cents.
//   * NEVER billable, NEVER a client allowance. Every slot is stamped
//     server-side with billable:false, isAllowance:false,
//     visibility:'internal'. Callers cannot set those fields (the body
//     allowlist rejects them), and no draw/invoice/CO code reads this
//     collection. A placeholder is an internal planning number only.
//   * Staff-only. Reads: admin/gc anywhere, a projectManager ONLY on a
//     project they are assigned to (PM see-not-edit — Tyler default).
//     Designer: none. Client/sub: none. Writes (create/update, and any
//     future import): admin/gc only — the import-approver question is
//     still open, so it fails closed to GC/admin.
//   * Award is append-only. A slot moves placeholder → bidding →
//     awarded. Awarding stamps awardedCents + an awardHistory entry
//     server-side, exactly once; after that the baseline, trade,
//     cost code, status, and awarded amount are immutable through
//     this API (409). There is no delete route. Correcting an award
//     is a future, explicitly-audited flow — not an edit.
//   * Writes go through this Cloud Function only. firestore.rules
//     denies ALL direct client writes to tradeBudgets (even GC), and
//     direct reads are staff-scoped. The Admin SDK bypasses rules, so
//     the role + project checks here (requireRole / requireGcOnly +
//     requireProjectAccess, the existing helpers) are the real gate
//     for API callers and mirror the rules for direct readers.
//
// Data model: projects/{projectId}/tradeBudgets/{slotId}
//   projectId      string   (stamped from the path, never the body)
//   trade          string   required, trimmed, <= 120 chars
//   costCode       string|null  optional, <= 64 chars
//   slotKey        string   normalized "trade|costcode" for future
//                           import reconcile matching (not unique yet)
//   baselineCents  integer >= 0   the internal placeholder number
//   status         'placeholder' | 'bidding' | 'awarded'
//   awardedCents   integer >= 0 | null   set once, on award
//   awardedBidId   string | null         optional link label for now;
//                                        validated against bids later
//   awardHistory   array    append-only, server-written entries
//   source         'manual' (this slice; 'import' arrives with the
//                           import-reconcile slice, GC/admin approved)
//   billable       false    (constant, server-stamped)
//   isAllowance    false    (constant, server-stamped)
//   visibility     'internal' (constant, server-stamped)
//   notes          string   optional, <= 2000 chars
//   revision       integer  bumped on every accepted update
//   createdBy / updatedBy   auth uid, server-stamped
//   createdAt / updatedAt   server timestamps
//
// Routes (registered after the /api auth gate in index.ts, which
// enforces the session cutoff — auth_time > 1796582400):
//   GET   /api/projects/:projectId/trade-budgets
//   POST  /api/projects/:projectId/trade-budgets
//   PATCH /api/projects/:projectId/trade-budgets/:slotId

import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { requireRole, requireGcOnly } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';
import { resolveOrgIdForWrite, requestedOrgIdFromReq } from '../lib/tenantAuth';

/** Marsden pilot rough-estimate total: $2,515,570.21 in integer cents. */
export const MARSDEN_PILOT_TOTAL_CENTS = 251557021;

export const TRADE_BUDGET_STATUSES = ['placeholder', 'bidding', 'awarded'] as const;
export type TradeBudgetStatus = (typeof TRADE_BUDGET_STATUSES)[number];

/** Fields a caller may send on create. Everything else is rejected. */
export const CREATE_FIELDS = ['trade', 'costCode', 'baselineCents', 'notes'] as const;
/** Fields a caller may send on update. Everything else is rejected. */
export const UPDATE_FIELDS = [
  'trade', 'costCode', 'baselineCents', 'notes',
  'status', 'awardedCents', 'awardedBidId',
] as const;

const MAX_TRADE_LEN = 120;
const MAX_COST_CODE_LEN = 64;
const MAX_NOTES_LEN = 2000;
const MAX_BID_ID_LEN = 128;

export interface TradeBudgetValidation {
  ok: boolean;
  error?: string;
  /** Sanitized fields, present only when ok. */
  fields?: Record<string, unknown>;
}

function fail(error: string): TradeBudgetValidation {
  return { ok: false, error };
}

/** Integer cents: a real number, whole, >= 0, exactly representable. */
export function isValidCents(value: unknown): value is number {
  return (
    typeof value === 'number'
    && Number.isInteger(value)
    && value >= 0
    && value <= Number.MAX_SAFE_INTEGER
  );
}

function cleanString(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  return trimmed;
}

/** Normalized match key for the future import-reconcile slice. */
export function slotKeyFor(trade: string, costCode: string | null): string {
  return `${trade.trim().toLowerCase()}|${(costCode || '').trim().toLowerCase()}`;
}

function rejectUnknownFields(
  body: Record<string, unknown>,
  allowed: readonly string[],
): string | null {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!allowedSet.has(key)) {
      // Covers billable / isAllowance / visibility / projectId /
      // createdBy / awardHistory / revision / source spoofing: the
      // server stamps those, callers never send them.
      return `Field not allowed: ${key}`;
    }
  }
  return null;
}

function asBody(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

/** Validate + sanitize a create body. Pure — unit-tested directly. */
export function validateCreateTradeBudget(raw: unknown): TradeBudgetValidation {
  const body = asBody(raw);
  if (!body) return fail('Request body must be an object');
  const unknown = rejectUnknownFields(body, CREATE_FIELDS);
  if (unknown) return fail(unknown);

  const trade = cleanString(body.trade, MAX_TRADE_LEN);
  if (!trade) return fail('trade is required (non-empty string)');

  if (!isValidCents(body.baselineCents)) {
    return fail('baselineCents is required and must be an integer >= 0 (cents)');
  }

  let costCode: string | null = null;
  if (body.costCode !== undefined && body.costCode !== null) {
    costCode = cleanString(body.costCode, MAX_COST_CODE_LEN);
    if (!costCode) return fail('costCode must be a non-empty string when provided');
  }

  let notes = '';
  if (body.notes !== undefined && body.notes !== null) {
    if (typeof body.notes !== 'string' || body.notes.length > MAX_NOTES_LEN) {
      return fail(`notes must be a string of at most ${MAX_NOTES_LEN} characters`);
    }
    notes = body.notes;
  }

  return {
    ok: true,
    fields: { trade, costCode, baselineCents: body.baselineCents, notes },
  };
}

/**
 * Validate + sanitize an update body against the stored slot.
 * Pure — unit-tested directly. Enforces the append-only award rules:
 * an awarded slot's money/trade/status fields are immutable, and
 * awarding requires awardedCents exactly once.
 */
export function validateUpdateTradeBudget(
  raw: unknown,
  current: Record<string, unknown>,
): TradeBudgetValidation {
  const body = asBody(raw);
  if (!body) return fail('Request body must be an object');
  const unknown = rejectUnknownFields(body, UPDATE_FIELDS);
  if (unknown) return fail(unknown);
  if (Object.keys(body).length === 0) return fail('No fields to update');

  const fields: Record<string, unknown> = {};
  const currentStatus = String(current.status || 'placeholder');
  const alreadyAwarded = currentStatus === 'awarded';
  const nextStatus = body.status === undefined ? currentStatus : body.status;

  if (body.status !== undefined
      && (typeof body.status !== 'string'
        || !(TRADE_BUDGET_STATUSES as readonly string[]).includes(body.status))) {
    return fail(`status must be one of: ${TRADE_BUDGET_STATUSES.join(', ')}`);
  }

  if (alreadyAwarded) {
    // Append-only award: only notes may change after award. Any
    // attempt to move the money, trade, or status fails closed.
    for (const key of ['trade', 'costCode', 'baselineCents', 'status', 'awardedCents', 'awardedBidId']) {
      if (body[key] !== undefined) {
        return fail(`Slot is awarded — ${key} is immutable (award is append-only)`);
      }
    }
  } else {
    if (body.trade !== undefined) {
      const trade = cleanString(body.trade, MAX_TRADE_LEN);
      if (!trade) return fail('trade must be a non-empty string');
      fields.trade = trade;
    }
    if (body.costCode !== undefined) {
      if (body.costCode === null) {
        fields.costCode = null;
      } else {
        const costCode = cleanString(body.costCode, MAX_COST_CODE_LEN);
        if (!costCode) return fail('costCode must be a non-empty string or null');
        fields.costCode = costCode;
      }
    }
    if (body.baselineCents !== undefined) {
      if (!isValidCents(body.baselineCents)) {
        return fail('baselineCents must be an integer >= 0 (cents)');
      }
      fields.baselineCents = body.baselineCents;
    }
    if (body.status !== undefined) fields.status = body.status;

    const awarding = nextStatus === 'awarded';
    if (awarding) {
      if (!isValidCents(body.awardedCents)) {
        return fail('awardedCents is required when awarding and must be an integer >= 0 (cents)');
      }
      fields.awardedCents = body.awardedCents;
      if (body.awardedBidId !== undefined && body.awardedBidId !== null) {
        const bidId = cleanString(body.awardedBidId, MAX_BID_ID_LEN);
        if (!bidId) return fail('awardedBidId must be a non-empty string when provided');
        fields.awardedBidId = bidId;
      } else {
        fields.awardedBidId = null;
      }
    } else if (body.awardedCents !== undefined || body.awardedBidId !== undefined) {
      // Award money without the award transition would create a slot
      // that looks awarded but is not — fail closed.
      return fail('awardedCents/awardedBidId may only be set when status becomes awarded');
    }
  }

  if (body.notes !== undefined) {
    if (body.notes === null) {
      fields.notes = '';
    } else if (typeof body.notes !== 'string' || body.notes.length > MAX_NOTES_LEN) {
      return fail(`notes must be a string of at most ${MAX_NOTES_LEN} characters`);
    } else {
      fields.notes = body.notes;
    }
  }

  if (Object.keys(fields).length === 0) return fail('No fields to update');
  return { ok: true, fields };
}

/** Integer-cent totals for a slot list. Pure — unit-tested directly. */
export function summarizeTradeBudgets(slots: Array<Record<string, unknown>>) {
  let totalBaselineCents = 0;
  let totalAwardedCents = 0;
  let awardedCount = 0;
  for (const slot of slots) {
    if (isValidCents(slot.baselineCents)) totalBaselineCents += slot.baselineCents;
    if (slot.status === 'awarded' && isValidCents(slot.awardedCents)) {
      totalAwardedCents += slot.awardedCents;
      awardedCount += 1;
    }
  }
  return {
    slotCount: slots.length,
    awardedCount,
    totalBaselineCents,
    totalAwardedCents,
  };
}

function serializeSlot(id: string, data: Record<string, any>) {
  return {
    id,
    ...data,
    createdAt: data.createdAt?.toDate?.()?.toISOString() || null,
    updatedAt: data.updatedAt?.toDate?.()?.toISOString() || null,
  };
}

export function registerTradeBudgetRoutes(
  app: any,
  db: admin.firestore.Firestore,
): void {
  const slotsCol = (projectId: string) =>
    db.collection('projects').doc(projectId).collection('tradeBudgets');

  // Read: admin/gc anywhere; PM only on an assigned project
  // (see-not-edit). Designer/client/sub never reach the handler.
  app.get(
    '/api/projects/:projectId/trade-budgets',
    requireRole('admin', 'gc', 'projectManager'),
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId } = req.params;
        const snap = await slotsCol(projectId).get();
        const slots = snap.docs
          .map((d: any) => serializeSlot(d.id, d.data() || {}))
          .sort((a: any, b: any) =>
            String(a.trade || '').localeCompare(String(b.trade || ''))
            || String(a.costCode || '').localeCompare(String(b.costCode || '')));
        res.json({
          projectId,
          slots,
          totals: summarizeTradeBudgets(slots),
        });
      } catch (e) {
        console.error('[trade-budgets] list failed:', e);
        res.status(500).json({ error: 'Failed to fetch trade budgets' });
      }
    },
  );

  // Create: GC/admin only (import approver undecided → fail closed).
  app.post(
    '/api/projects/:projectId/trade-budgets',
    requireGcOnly,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId } = req.params;
        if (!projectId || !String(projectId).trim()) {
          return res.status(400).json({ error: 'projectId is required' });
        }
        const validation = validateCreateTradeBudget(req.body);
        if (!validation.ok) {
          return res.status(400).json({ error: validation.error });
        }
        const fields = validation.fields as any;
        const ref = slotsCol(projectId).doc();
        const slotOrgId = await resolveOrgIdForWrite(db as any, { projectId, uid: req.user.uid, requestedOrgId: requestedOrgIdFromReq(req) });
        const doc = {
          ...(slotOrgId ? { orgId: slotOrgId } : {}),
          projectId,
          trade: fields.trade,
          costCode: fields.costCode,
          slotKey: slotKeyFor(fields.trade, fields.costCode),
          baselineCents: fields.baselineCents,
          status: 'placeholder',
          awardedCents: null,
          awardedBidId: null,
          awardHistory: [],
          source: 'manual',
          // Internal placeholder — never billable, never an allowance.
          billable: false,
          isAllowance: false,
          visibility: 'internal',
          notes: fields.notes,
          revision: 1,
          createdBy: req.user.uid,
          updatedBy: req.user.uid,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        };
        await ref.set(doc);
        const saved = await ref.get();
        res.status(201).json(serializeSlot(saved.id, saved.data() || doc));
      } catch (e) {
        console.error('[trade-budgets] create failed:', e);
        res.status(500).json({ error: 'Failed to create trade budget slot' });
      }
    },
  );

  // Update: GC/admin only. Transactional so the append-only award
  // check reads the same doc it writes (no award race).
  app.patch(
    '/api/projects/:projectId/trade-budgets/:slotId',
    requireGcOnly,
    requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId, slotId } = req.params;
        const ref = slotsCol(projectId).doc(slotId);

        const result = await db.runTransaction(async (tx: any) => {
          const snap = await tx.get(ref);
          if (!snap.exists) {
            return { status: 404, body: { error: 'Trade budget slot not found' } };
          }
          const current = snap.data() || {};
          if (current.projectId && current.projectId !== projectId) {
            return { status: 400, body: { error: 'Slot does not belong to this project' } };
          }
          const validation = validateUpdateTradeBudget(req.body, current);
          if (!validation.ok) {
            // Immutable-after-award is a conflict, not a bad request.
            const status = String(validation.error).includes('immutable') ? 409 : 400;
            return { status, body: { error: validation.error } };
          }
          const fields = validation.fields as any;
          const update: Record<string, unknown> = {
            ...fields,
            revision: (Number.isInteger(current.revision) ? current.revision : 1) + 1,
            updatedBy: req.user.uid,
            updatedAt: FieldValue.serverTimestamp(),
          };
          // Keep the reconcile key in sync with trade/costCode edits.
          if (fields.trade !== undefined || fields.costCode !== undefined) {
            update.slotKey = slotKeyFor(
              fields.trade !== undefined ? fields.trade : String(current.trade || ''),
              fields.costCode !== undefined ? fields.costCode : (current.costCode ?? null),
            );
          }
          // Awarding appends exactly one history entry, server-stamped.
          if (fields.status === 'awarded' && current.status !== 'awarded') {
            const history = Array.isArray(current.awardHistory) ? current.awardHistory : [];
            update.awardHistory = [
              ...history,
              {
                awardedCents: fields.awardedCents,
                awardedBidId: fields.awardedBidId ?? null,
                baselineCentsAtAward: fields.baselineCents !== undefined
                  ? fields.baselineCents
                  : current.baselineCents,
                awardedBy: req.user.uid,
                awardedAt: new Date().toISOString(),
              },
            ];
          }
          tx.update(ref, update);
          return { status: 200, body: serializeSlot(slotId, { ...current, ...update }) };
        });

        res.status(result.status).json(result.body);
      } catch (e) {
        console.error('[trade-budgets] update failed:', e);
        res.status(500).json({ error: 'Failed to update trade budget slot' });
      }
    },
  );
}
