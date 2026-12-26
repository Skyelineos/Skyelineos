// Change-order routes — extracted from index.ts in P0 round 5 so the
// decision path can be driven route-level in tests.
//
// Round 5 (ChatGPT round-4 HOLD, blocker C): a homeowner could fabricate a
// pending CO directly in Firestore (round-4 rules allowed the
// selection-overage shape) and then approve it here, inflating
// contractAmount by an arbitrary amount. Fixes:
//   - firestore.rules now denies ALL direct client CO creation.
//   - Every CO carries an `origin` stamp: 'gc' (created by GC/admin, via
//     this API or the staff UI — direct create is isGCOnly in rules) or
//     'server' (minted by selectionApproveRoute with a server-computed
//     amount). A CLIENT decision is accepted only for origin gc/server.
//     Legacy COs with no origin fail closed for clients (403 — builder
//     reissues/confirms); GC/admin can still decide them.
//   - decidedBy comes from the verified auth uid, never the body.
//   - Status transitions are validated: only pending → approved/declined.
//     Re-approving an approved CO is an idempotent no-op (no second
//     contract bump); approved→declined / declined→approved → 409.
//   - Amount must be a finite number before it can touch contractAmount.
// Round 6 (ChatGPT P1): GC ChangeOrders.tsx approved/rejected/voided via
// direct updateDoc — no contractAmount update, non-canonical 'rejected',
// no audit. The page now calls this endpoint for all three; canonical
// statuses are approved/declined/voided. Void is GC/admin-only:
// pending→voided (no contract effect) and approved→voided (contractAmount
// decremented exactly once, reversing the approval bump). Replay of the
// same decision is an idempotent no-op. firestore.rules also forbids
// direct status/amount/origin/decided* updates, so this route is the
// only decision path for every role.
// Round 7 (pre-production): contractAmountApplied marker. A new approval
// sets it true in the SAME transaction that bumps contractAmount, so the
// marker is proof the bump happened. Voiding an approved CO subtracts
// only when the marker is exactly true (then flips it false); explicit
// false = known not applied, void proceeds with no subtraction; a
// missing/non-boolean marker on an approved CO is legacy-ambiguous
// (pre-round-7 approvals may or may not have bumped) → 409, manual
// reconciliation, no writes. Voiding an approved selection-overage CO
// also returns its selection to GC review ('Checking w/ Builder') in
// the same transaction.
// Round 8 (CO → budget/draw link): approval now also (a) moves the
// trade's budget line — projects/{id}/budgetItems/{trade}.changeOrderAmount,
// tracked separately from budgetedCost so a bid award overwriting
// budgetedCost can never erase approved CO money; the internal
// baseline slots are NEVER touched, they are not billable — and (b) bills
// the signed CO amount in the next OPEN draw period via the shared draw
// assignment logic (totalChangeOrders; rolls past submitted draws).
// budgetApplied mirrors contractAmountApplied exactly-once semantics.
// The applied signed delta is stamped (contractDeltaApplied /
// budgetDeltaApplied / drawBilledAmount) so void reverses exactly what
// approval applied. Sign fix: a 'credit' CO stores a positive amount
// in the UI but must SUBTRACT — delta is -abs(amount) for credits;
// legacy approved credits (pre-fix, bumped +amount, no stamp) still
// void-reverse their original raw bump. Voiding a CO already billed in
// a submitted/paid draw fails closed (409, issue a credit CO) instead
// of silently unbilling a sent draw; voiding one in an open draw
// removes it and reverses contract + budget exactly once. Draw
// assign/remove run outside the decision transaction (house pattern,
// cf. expense void): both are idempotent by coId, void removal runs
// post-commit, and a same-decision replay reconciles a crash between
// the steps.
// Round 9 (Dec 22, 2026): the contract-base guard required a positive
// base but never checked the RESULT — a credit CO larger than the
// current contract total could drive contractAmount to $0 or below at
// approval. A $0 total is also the "not recorded" sentinel
// (contractBaseProblem), so landing on exactly $0 would corrupt every
// downstream base/percent-billed check. Approval (and void-reversal,
// where interleaved credits can make reversing an earlier additive CO
// overshoot) now rejects any contract delta whose result is <= $0,
// inside the transaction, before any write. Same-decision replay
// returns before the guard, so an already-approved CO never newly
// fails. Create paths (server + client guard) reject early too;
// direct GC creates in Firestore can still mint a pending oversized
// credit, but approval here is the authoritative gate.

import * as admin from 'firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { resolveOrgIdForWrite } from '../lib/tenantAuth';
import { requireRole, requireFinance } from '../middleware/rbac';
import { requireProjectAccess } from '../middleware/requireProjectAccess';
import {
  assignChangeOrderToDrawPeriod,
  findChangeOrderDrawPeriods,
  removeChangeOrderFromAnyOpenDrawPeriod,
} from '../expenses/drawRoutes';

/** Budget line for COs with no trade named. */
export const DEFAULT_CO_BUDGET_TRADE = 'Change Orders';

/**
 * Signed contract/budget/draw delta for a CO. The GC UI stores a credit
 * CO's amount as a positive number and displays it with a minus sign,
 * so type 'credit' must subtract: -abs(amount). Everything else uses
 * the amount as signed (selection overages are positive; a negative
 * addition amount is already a signed credit).
 */
export function signedChangeOrderDelta(co: any): number {
  const raw = Number(co?.totalAmount ?? co?.amount ?? 0);
  if (!Number.isFinite(raw)) return raw;
  return co?.type === 'credit' ? -Math.abs(raw) : raw;
}

/**
 * Contract-total guard (mirrors client/src/lib/changeOrders/contractGuard.ts):
 * a non-zero CO may only be created/approved against a positive numeric
 * contractAmount. Missing/null and the `0` ImportCenter writes for a blank
 * cell both mean "not recorded" (unknown is never $0); a present-but-invalid
 * value (string, NaN, negative, …) is corrupt data. Budget is an estimate,
 * never a contract base — no fallback. Returns null when the base is usable.
 */
export function contractBaseProblem(proj: any): 'missing' | 'invalid' | null {
  const raw = proj?.contractAmount;
  if (raw === undefined || raw === null || raw === 0) return 'missing';
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return 'invalid';
  return null;
}

/**
 * Round 9: would applying `delta` take the contract total to $0 or
 * below? Compared at cent precision — accumulated float residue
 * (0.1 + 0.2 - 0.3 = 5.5e-17) must not sneak a zeroed contract past
 * the guard as a tiny positive total.
 */
export function contractResultNonPositive(base: number, delta: number): boolean {
  return Math.round((base + delta) * 100) <= 0;
}

/** Trade whose budget line a CO moves; stamped as budgetTrade at approval. */
export function budgetTradeFor(co: any): string {
  const trade = String(co?.budgetTrade || co?.tradeCategory || co?.trade || '').trim();
  // A '/' would break the budgetItems doc path; fall back to the
  // catch-all line rather than failing the approval.
  if (!trade || trade.includes('/') || trade.length > 120) return DEFAULT_CO_BUDGET_TRADE;
  return trade;
}

/**
 * Client-safe CO view: only what the homeowner proposed/approved and
 * where it bills. No internal markers, audit uids, origin, or cost data.
 */
export function clientChangeOrderDto(id: string, data: any): Record<string, unknown> {
  const ts = (v: any) => v?.toDate?.()?.toISOString?.() ?? null;
  return {
    id,
    projectId: data?.projectId ?? null,
    title: data?.title ?? '',
    description: data?.description ?? '',
    amount: Number(data?.totalAmount ?? data?.amount ?? 0),
    type: data?.type ?? 'addition',
    status: data?.status ?? 'pending',
    tradeCategory: data?.budgetTrade || data?.tradeCategory || data?.trade || null,
    drawPeriodLabel: data?.drawPeriodLabel ?? null,
    createdAt: ts(data?.createdAt),
    decidedAt: ts(data?.decidedAt),
  };
}

function todayYmd(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Origins a homeowner is allowed to decide on. */
export const CLIENT_DECIDABLE_ORIGINS = new Set(['gc', 'server']);

function coError(httpStatus: number, message: string): Error & { httpStatus: number } {
  return Object.assign(new Error(message), { httpStatus });
}

export function registerChangeOrderRoutes(app: any, db: admin.firestore.Firestore): void {
  // Record contract total: GC/admin only, server-side (direct client
  // updateDoc on projects is swept-forbidden). Only fills a missing/
  // invalid total — correcting an existing one is a deliberate admin
  // reconciliation, not a dialog side-effect.
  app.post('/api/projects/:projectId/contract-amount',
    requireFinance, requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId } = req.params;
        const value = req.body?.contractAmount;
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
          return res.status(400).json({ error: 'contractAmount must be a number greater than 0' });
        }
        const ref = db.collection('projects').doc(projectId);
        const result = await db.runTransaction(async (tx: any) => {
          const snap = await tx.get(ref);
          if (!snap.exists) throw coError(404, 'Project not found');
          const cur = snap.data()?.contractAmount;
          if (typeof cur === 'number' && Number.isFinite(cur) && cur > 0) {
            throw coError(409, 'Contract total already recorded');
          }
          tx.update(ref, {
            contractAmount: value,
            contractAmountRecordedBy: req.user.uid,
            contractAmountRecordedAt: FieldValue.serverTimestamp(),
          });
          return { contractAmount: value };
        });
        res.json({ success: true, ...result });
      } catch (e: any) {
        res.status(e?.httpStatus || 500).json({ error: e?.message || 'Failed to record contract total' });
      }
    });

  // Read: staff (PM assigned-only) + owning client. Subs/designers excluded
  // (CO amounts are financial).
  app.get('/api/projects/:projectId/change-orders',
    requireRole('admin', 'gc', 'projectManager', 'client'), requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId } = req.params;
        const snap = await db.collection('changeOrders')
          .where('projectId', '==', projectId)
          .orderBy('createdAt', 'desc')
          .get();
        const role = String(req.userRole || req.userProfile?.role || '');
        if (!['admin', 'gc', 'projectManager'].includes(role)) {
          return res.json(snap.docs.map((d: any) => clientChangeOrderDto(d.id, d.data())));
        }
        res.json(snap.docs.map((d: any) => ({
          id: d.id, ...d.data(),
          createdAt: d.data().createdAt?.toDate?.()?.toISOString() || null,
        })));
      } catch (e) { res.status(500).json({ error: 'Failed to fetch change orders' }); }
    });

  // Create: GC/admin only. Origin/creator/status are stamped server-side
  // AFTER the body spread so callers cannot spoof them.
  app.post('/api/projects/:projectId/change-orders',
    requireFinance, requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId } = req.params;
        const {
          origin: _o, createdBy: _c, decidedBy: _d, decidedAt: _da,
          contractAmountApplied: _caa, contractDeltaApplied: _cda,
          budgetApplied: _ba, budgetDeltaApplied: _bda, budgetTrade: _bt,
          drawPeriodId: _dpi, drawPeriodLabel: _dpl, drawBilledAmount: _dba,
          sourceSelectionId: _ss, sourceOptionId: _so, orgId: _fOrg, ...body
        } = req.body || {};
        // Optional trade/budget line the CO will move when approved.
        const rawTrade = body.tradeCategory ?? body.trade;
        if (rawTrade !== undefined && rawTrade !== null && rawTrade !== '') {
          if (typeof rawTrade !== 'string' || rawTrade.trim().length > 120 || rawTrade.includes('/')) {
            return res.status(400).json({ error: 'tradeCategory must be a string of at most 120 characters without a slash' });
          }
          body.tradeCategory = rawTrade.trim();
        } else {
          delete body.tradeCategory;
        }
        delete body.trade;
        // Contract-total guard at creation (the GC UI checks client-side
        // and writes directly; this API path must not be a bypass). A $0
        // CO changes no contract total and stays allowed, mirroring the
        // decision guard. Read-then-add is safe here: contract-amount
        // only ever fills a missing total, and approval re-checks the
        // base inside its transaction before any money moves.
        const delta = signedChangeOrderDelta(body);
        if (!Number.isFinite(delta)) {
          return res.status(400).json({ error: 'Change order amount is invalid' });
        }
        if (delta !== 0) {
          const projSnap = await db.collection('projects').doc(projectId).get();
          if (!projSnap.exists) {
            return res.status(409).json({ error: 'Project not found — contract amount cannot be verified' });
          }
          const proj = projSnap.data() as any;
          const problem = contractBaseProblem(proj);
          if (problem === 'missing') {
            return res.status(409).json({ error: 'Project has no contract amount recorded — set the contract amount on the project before creating a change order that changes it' });
          }
          if (problem === 'invalid') {
            return res.status(409).json({ error: 'Project contract amount is not a valid number — fix the contract amount on the project before creating a change order that changes it' });
          }
          // Round 9: a credit that would take the contract total to
          // $0 or below can never be approved — reject at creation
          // instead of minting a pending CO that only fails later.
          // (Approval re-checks against the then-current total.)
          if (contractResultNonPositive(proj.contractAmount, delta)) {
            return res.status(409).json({ error: `This change order would reduce the contract total to $0 or less (current contract total $${proj.contractAmount}) — a contract total must stay above $0. Reduce the credit, or have an admin correct the project's contract total first.` });
          }
        }
        const coOrgId = await resolveOrgIdForWrite(db as any, { projectId });
        const ref = await db.collection('changeOrders').add({
          ...body,
          ...(coOrgId ? { orgId: coOrgId } : {}),
          projectId,
          status: 'pending',
          origin: 'gc',
          contractAmountApplied: false,
          budgetApplied: false,
          drawPeriodId: null,
          drawPeriodLabel: null,
          createdBy: req.user.uid,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
        const doc = await ref.get();
        res.status(201).json({ id: doc.id, ...doc.data() });
      } catch (e) { res.status(500).json({ error: 'Failed to create change order' }); }
    });

  // Decision: owning client or GC/admin.
  app.patch('/api/projects/:projectId/change-orders/:coId/decision',
    requireRole('admin', 'gc', 'client'), requireProjectAccess,
    async (req: any, res: any) => {
      try {
        const { projectId, coId } = req.params;
        const { decision, note } = req.body || {};
        if (!['approved', 'declined', 'voided'].includes(decision)) {
          return res.status(400).json({ error: 'Invalid decision' });
        }
        const uid: string = req.user.uid;
        const role = String(req.userRole || req.userProfile?.role || '');
        // Voiding is a builder action; homeowners approve/decline only.
        if (decision === 'voided' && role === 'client') {
          return res.status(403).json({ error: 'Only your builder can void a change order' });
        }
        const coRef = db.collection('changeOrders').doc(coId);
        const projectRef = db.collection('projects').doc(projectId);

        // Round 8 void pre-check (read-only): if the CO already rode a
        // submitted/paid draw, voiding would silently unbill a sent
        // draw — fail closed with no writes (issue a credit CO instead).
        // The actual unbilling removal runs AFTER the decision
        // transaction commits (below), so a rejected void can never
        // leave an approved CO unbilled, and a void racing an approval
        // still removes whatever the approval assigned.
        let drawSync: Array<{ periodId: string; result: string }> | null = null;
        let voidBilledAmount = 0;
        if (decision === 'voided') {
          const preSnap = await coRef.get();
          const pre = preSnap.exists ? (preSnap.data() as any) : null;
          if (pre && pre.projectId === projectId
              && (pre.status === 'approved' || pre.status === 'voided')
              && typeof pre.contractAmountApplied === 'boolean') {
            const billed = Number(pre.drawBilledAmount ?? pre.contractDeltaApplied
              ?? signedChangeOrderDelta(pre));
            if (Number.isFinite(billed) && billed !== 0) {
              voidBilledAmount = billed;
              if (pre.status === 'approved') {
                const periods = await findChangeOrderDrawPeriods(db, projectId, coId);
                if (periods.some((d) => d.status !== 'open')) {
                  return res.status(409).json({
                    error: 'This change order was already billed in a submitted draw — it cannot be voided. Issue a credit change order to reverse it in the next draw.',
                  });
                }
              }
            }
          }
        }

        const result = await db.runTransaction(async (tx: any) => {
          const coSnap = await tx.get(coRef);
          if (!coSnap.exists) throw coError(404, 'Change order not found');
          const co = coSnap.data() as any;
          if (co.projectId !== projectId) throw coError(400, 'Change order does not belong to this project');

          // Origin gate: homeowners decide only builder/server-issued COs.
          if (role === 'client' && !CLIENT_DECIDABLE_ORIGINS.has(co.origin)) {
            throw coError(403, 'This change order was not issued by your builder — ask them to reissue it');
          }

          // Transition validation. Canonical: pending → approved/declined/
          // voided; approved → voided (GC/admin, reverses the contract
          // bump). Legacy 'rejected' is terminal-declined. Same-decision
          // replay is an idempotent no-op (exactly-once contract effect).
          if (co.status === decision
              || (decision === 'declined' && co.status === 'rejected')) {
            const replayDelta = decision === 'approved'
              ? Number(co.contractDeltaApplied ?? signedChangeOrderDelta(co))
              : 0;
            return {
              sourceSelectionId: co.sourceSelectionId || null,
              replay: true,
              contractAmountApplied: co.contractAmountApplied === true,
              budgetApplied: co.budgetApplied === true,
              budgetTrade: budgetTradeFor(co),
              delta: Number.isFinite(replayDelta) ? replayDelta : 0,
              // Only a round-8 approval (budgetApplied) reconciles draw
              // billing on replay. A legacy approved CO was never billed
              // through a draw; re-approving it must not surprise-bill
              // the client in the next draw.
              assignDraw: decision === 'approved' && co.budgetApplied === true,
              projectName: co.projectName || '',
            };
          }
          const allowed = co.status === 'pending'
            || (co.status === 'approved' && decision === 'voided');
          if (!allowed) {
            throw coError(409, `Change order is already ${co.status || 'resolved'}`);
          }

          // Signed delta: credit COs subtract (see signedChangeOrderDelta).
          const delta = signedChangeOrderDelta(co);
          const rawAmount = Number(co.totalAmount ?? co.amount ?? 0);
          // What approval actually applied. Stamped going forward; a
          // legacy approval applied the raw amount (pre sign-fix), so
          // voiding it reverses the raw bump exactly.
          const appliedDelta = typeof co.contractDeltaApplied === 'number'
            && Number.isFinite(co.contractDeltaApplied)
            ? co.contractDeltaApplied
            : rawAmount;
          const marker = co.contractAmountApplied;
          const budgetMarker = co.budgetApplied;
          const budgetTrade = budgetTradeFor(co);
          let contractDelta = 0;
          let budgetDelta = 0;
          let nextMarker = marker === true;
          let nextBudgetMarker = budgetMarker === true;
          if (decision === 'approved') {
            if (marker === true) {
              throw coError(409, 'Change order amount is already applied to the contract — manual reconciliation required');
            }
            if (budgetMarker === true) {
              throw coError(409, 'Change order amount is already applied to the budget — manual reconciliation required');
            }
            if (!Number.isFinite(delta)) throw coError(400, 'Change order amount is invalid');
            contractDelta = delta;
            budgetDelta = delta;
            nextMarker = true;
            nextBudgetMarker = true;
          } else if (decision === 'voided' && co.status === 'approved') {
            if (marker === true) {
              if (!Number.isFinite(appliedDelta)) throw coError(400, 'Change order amount is invalid');
              contractDelta = -appliedDelta;
              nextMarker = false;
            } else if (marker === false) {
              nextMarker = false; // known not applied: no subtraction
            } else {
              throw coError(409, 'Legacy approved change order has no contractAmountApplied marker — manual reconciliation required before voiding');
            }
            if (budgetMarker === true) {
              const appliedBudgetDelta = typeof co.budgetDeltaApplied === 'number'
                && Number.isFinite(co.budgetDeltaApplied)
                ? co.budgetDeltaApplied
                : appliedDelta;
              if (!Number.isFinite(appliedBudgetDelta)) throw coError(400, 'Change order amount is invalid');
              budgetDelta = -appliedBudgetDelta;
              nextBudgetMarker = false;
            } else {
              // false or legacy-missing: budget was never moved by this
              // CO (the link is new), so there is nothing to reverse.
              nextBudgetMarker = false;
            }
          } else {
            // pending → declined/voided: no contract/budget effect. A true
            // marker here is inconsistent (applied but never approved) —
            // fail closed rather than silently losing the reversal.
            if (marker === true) {
              throw coError(409, 'Change order amount is marked applied but the change order is not approved — manual reconciliation required');
            }
            if (budgetMarker === true) {
              throw coError(409, 'Change order amount is marked applied to the budget but the change order is not approved — manual reconciliation required');
            }
            nextMarker = false;
            nextBudgetMarker = false;
          }

          // All reads before writes (Firestore transaction rule).
          let projSnap: any = null;
          let contractBase: number | null = null;
          if (decision === 'approved' || contractDelta !== 0) {
            projSnap = await tx.get(projectRef);
            if (!projSnap.exists) {
              throw coError(409, 'Project not found — contract amount cannot be updated');
            }
            if (contractDelta !== 0) {
              // Guard (Dec 16, 2026): 10 of 11 projects had no numeric
              // contractAmount. Defaulting the base to 0 would make the
              // first approved CO overwrite the contract with just the
              // CO amount. Fail closed until a real contract amount is
              // recorded on the project — before any write. There is NO
              // budget fallback (Claude NO-GO): budget is an estimate,
              // not the contract, and a present-but-invalid
              // contractAmount (imported string, NaN, …) is corrupt
              // data that must be fixed, never silently routed around.
              const proj = projSnap.data() as any;
              // `0` (ImportCenter blank) and negative totals are not a
              // usable base either — same rule as the client guard.
              const problem = contractBaseProblem(proj);
              if (problem === 'invalid') {
                throw coError(409, 'Project contract amount is not a valid number — fix the contract amount on the project before approving or voiding a change order that changes it');
              }
              if (problem === 'missing') {
                throw coError(409, 'Project has no contract amount recorded — set the contract amount on the project before approving or voiding a change order that changes it');
              }
              contractBase = proj.contractAmount;
              // Round 9: the base being positive is not enough — the
              // RESULT must stay positive. A credit CO >= the current
              // total would land the contract at $0 (the "not
              // recorded" sentinel) or below. Voiding is checked too:
              // reversing an earlier additive CO after intervening
              // credits can overshoot the same way. Checked inside
              // the transaction against the live total, before any
              // write; same-decision replay returned above, so an
              // already-approved CO never newly fails here.
              if (contractResultNonPositive(contractBase, contractDelta)) {
                throw coError(409, decision === 'approved'
                  ? `This change order would reduce the contract total to $0 or less (current contract total $${contractBase}) — a contract total must stay above $0. Reduce the credit, or have an admin correct the project's contract total before approving.`
                  : `Voiding this change order would reduce the contract total to $0 or less (current contract total $${contractBase}) — a contract total must stay above $0. Reconcile the intervening change orders, or have an admin correct the project's contract total before voiding.`);
              }
            }
          }
          // Budget line read (all reads before writes). Only a non-zero
          // budget delta touches the line; $0 COs move no money.
          const budgetItemRef = budgetDelta !== 0
            ? projectRef.collection('budgetItems').doc(budgetTrade)
            : null;
          const budgetItemSnap = budgetItemRef ? await tx.get(budgetItemRef) : null;
          let budgetItemBase = 0;
          if (budgetItemRef) {
            if (decision === 'voided' && !budgetItemSnap.exists) {
              throw coError(409, 'Budget line for this change order is missing — manual reconciliation required before voiding');
            }
            const biData = budgetItemSnap.exists ? (budgetItemSnap.data() as any) : null;
            // Never write CO money onto an internal/baseline-shaped doc.
            if (biData && biData.billable === false && biData.visibility === 'internal') {
              throw coError(409, 'Budget line is an internal baseline slot — manual reconciliation required');
            }
            const existing = biData ? biData.changeOrderAmount : undefined;
            if (existing !== undefined && existing !== null
                && !(typeof existing === 'number' && Number.isFinite(existing))) {
              throw coError(409, 'Budget line change-order total is not a valid number — manual reconciliation required');
            }
            if (decision === 'voided' && typeof existing !== 'number') {
              throw coError(409, 'Budget line has no change-order total to reverse — manual reconciliation required');
            }
            budgetItemBase = typeof existing === 'number' ? existing : 0;
          }
          const selectionRef = typeof co.sourceSelectionId === 'string' && co.sourceSelectionId
            ? db.collection('projects').doc(projectId).collection('selections').doc(co.sourceSelectionId)
            : null;
          const selSnap = selectionRef ? await tx.get(selectionRef) : null;
          const sel = selSnap && selSnap.exists ? (selSnap.data() as any) : null;
          const selectionLinked = !!sel && sel.changeOrderId === coId;

          tx.update(coRef, {
            status: decision,
            previousStatus: co.status,
            contractAmountApplied: nextMarker,
            budgetApplied: nextBudgetMarker,
            budgetTrade,
            ...(decision === 'approved'
              ? { contractDeltaApplied: contractDelta, budgetDeltaApplied: budgetDelta }
              : {}),
            ...(decision !== 'approved'
              ? { drawPeriodId: null, drawPeriodLabel: null, drawBilledAmount: null }
              : {}),
            decidedBy: uid,
            decidedByName: String(req.userProfile?.name || req.user?.name || ''),
            decidedByRole: role,
            ...(typeof note === 'string' && note ? { decisionNote: note } : {}),
            decidedAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });

          if (projSnap && projSnap.exists && contractDelta !== 0 && contractBase !== null) {
            tx.update(projectRef, {
              contractAmount: contractBase + contractDelta,
              updatedAt: FieldValue.serverTimestamp(),
            });
          }

          if (budgetItemRef) {
            // changeOrderAmount is separate from budgetedCost: a bid
            // award overwriting budgetedCost (or a deselect zeroing it)
            // must never erase approved CO money, and draw trade lines
            // sum the two. Preserve an existing line's source/budget.
            if (budgetItemSnap.exists) {
              tx.update(budgetItemRef, {
                changeOrderAmount: budgetItemBase + budgetDelta,
                lastChangeOrderId: coId,
                updatedAt: FieldValue.serverTimestamp(),
              });
            } else {
              tx.set(budgetItemRef, {
                trade: budgetTrade,
                budgetedCost: 0,
                changeOrderAmount: budgetItemBase + budgetDelta,
                source: 'change_order',
                lastChangeOrderId: coId,
                createdAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
              });
            }
          }

          if (selectionRef && selectionLinked && decision === 'approved') {
            tx.update(selectionRef, {
              status: 'approved',
              updatedAt: FieldValue.serverTimestamp(),
            });
          }
          if (selectionRef && selectionLinked && decision === 'voided' && co.status === 'approved') {
            // Approved overage CO voided: selection goes back to GC
            // review, unlinked from the voided CO, items proposed again
            // so a later re-approval re-prices from the stored items.
            tx.update(selectionRef, {
              clientApprovalStatus: 'Checking w/ Builder',
              status: 'pending_approval',
              changeOrderId: null,
              approvedOverage: 0,
              ...(Array.isArray(sel.items)
                ? { items: sel.items.map((i: any) => (i?.status === 'approved' ? { ...i, status: 'proposed' } : i)) }
                : {}),
              updatedAt: FieldValue.serverTimestamp(),
            });
          }
          return {
            sourceSelectionId: co.sourceSelectionId || null,
            replay: false,
            contractAmountApplied: nextMarker,
            budgetApplied: nextBudgetMarker,
            budgetTrade,
            delta: decision === 'approved' ? contractDelta : 0,
            assignDraw: decision === 'approved',
            projectName: co.projectName || '',
          };
        });

        // Round 8 draw reconcile (outside the decision transaction, cf.
        // expense void): an approved CO bills in the next open draw
        // period. Idempotent by coId, so replaying the approval after a
        // crash here re-assigns without double-billing. $0 COs bill
        // nothing and are not assigned.
        let drawPeriodId: string | null = null;
        let drawPeriodLabel: string | null = null;
        let drawWarning: string | null = null;
        if (decision === 'voided' && voidBilledAmount !== 0) {
          try {
            drawSync = await removeChangeOrderFromAnyOpenDrawPeriod(
              db, projectId, coId, voidBilledAmount,
            );
          } catch (e: any) {
            // Void already committed; a replay of the void reconciles
            // the removal idempotently.
            console.error('CO void draw removal failed', e?.message || e);
            drawSync = [];
            drawWarning = 'Change order voided, but removing it from the open draw failed — void it again to finish, or check the draw manually.';
          }
          if (drawSync && drawSync.some((d) => d.result === 'not-open')) {
            // Raced a draw submit between pre-check and commit: the CO
            // is voided and contract/budget reversed, but the sent draw
            // still bills it — surface loudly for a credit CO.
            console.error(`CO ${coId} voided but billed in a submitted draw — credit CO required`);
            drawWarning = 'Change order voided, but it was already billed in a submitted draw — issue a credit change order to reverse the billing.';
          }
        }
        if (decision === 'approved' && result.assignDraw && result.delta !== 0) {
          try {
            // A void may have raced this approval; never bill (or stamp)
            // a CO that is no longer approved.
            const freshSnap = await coRef.get();
            if (!freshSnap.exists || (freshSnap.data() as any).status !== 'approved') {
              await removeChangeOrderFromAnyOpenDrawPeriod(db, projectId, coId, result.delta);
              drawWarning = 'Change order is no longer approved — draw billing skipped.';
            } else {
              const assignment = await assignChangeOrderToDrawPeriod(
                db, projectId, coId, todayYmd(), result.delta, result.projectName || undefined,
              );
              // Stamp only if still approved (conditional, in a
              // transaction); a racing void removes the assignment
              // post-commit, and this cleanup covers the reverse order.
              const stamped = await db.runTransaction(async (tx: any) => {
                const snap = await tx.get(coRef);
                if (!snap.exists || (snap.data() as any).status !== 'approved') return false;
                tx.update(coRef, {
                  drawPeriodId: assignment.periodId,
                  drawPeriodLabel: assignment.periodLabel,
                  drawBilledAmount: result.delta,
                  drawAssignedAt: FieldValue.serverTimestamp(),
                  updatedAt: FieldValue.serverTimestamp(),
                });
                return true;
              });
              if (stamped) {
                drawPeriodId = assignment.periodId;
                drawPeriodLabel = assignment.periodLabel;
              } else {
                await removeChangeOrderFromAnyOpenDrawPeriod(db, projectId, coId, result.delta);
                drawWarning = 'Change order is no longer approved — draw billing removed.';
              }
            }
          } catch (e: any) {
            // Decision + contract + budget already committed; surface the
            // draw failure so the caller retries the same decision
            // (idempotent) instead of believing the CO is billed.
            console.error('CO draw assignment failed', e?.message || e);
            return res.status(500).json({
              error: 'Change order approved and contract/budget updated, but assigning it to a draw period failed — retry the approval to finish billing setup.',
              decisionApplied: true,
            });
          }
        }

        res.json({
          success: true,
          decision,
          alreadyDecided: result.replay,
          contractAmountApplied: result.contractAmountApplied,
          budgetApplied: result.budgetApplied,
          budgetTrade: result.budgetTrade,
          drawPeriodId,
          drawPeriodLabel,
          ...(drawSync ? { drawSync } : {}),
          ...(drawWarning ? { drawWarning } : {}),
        });
      } catch (e: any) {
        if (e && typeof e.httpStatus === 'number') return res.status(e.httpStatus).json({ error: e.message });
        console.error('CO decision failed', e?.message || e);
        res.status(500).json({ error: 'Failed to process decision' });
      }
    });
}
