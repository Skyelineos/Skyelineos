# Internal Budget Baseline — design + first slice (Dec 14, 2026)

## Why

Every trade on a job needs a number from day one, even before bids
arrive. The Internal Budget Baseline holds each trade's slot with
Tyler's rough internal number (the "placeholder") until a real bid is
awarded. That gives financial clarity A→Z (GOALS.md charter) without
$0 holes, and it is the foundation for learned rates: placeholder →
bids → award → invoices → final cost → variance.

**Marsden is the pilot.** Its rough estimate total is **$2,515,570.21
= 251557021 integer cents** (`MARSDEN_PILOT_TOTAL_CENTS` in
`functions/src/budget/tradeBudgetRoutes.ts`). Seeding Marsden's slots
from his sheet is a later slice (below) — Tyler's sheet prices are
never changed by agents.

## Non-negotiables

- **Integer cents everywhere.** No floats, no dollar amounts, no
  numeric strings cross the API. Validation rejects anything that is
  not a non-negative safe integer.
- **Never billable, never a client allowance.** Slots are stamped
  server-side `billable:false`, `isAllowance:false`,
  `visibility:'internal'`. Callers cannot set those fields (body
  allowlist). No draw, invoice, or change-order code reads this
  collection. Approval ≠ purchase authorization (charter) — a
  placeholder authorizes nothing.
- **Staff-only.** Designer: none. Client/sub: none. PM: see-not-edit
  (assigned projects only). Writes and any future import: GC/admin
  only — the import-approver question is open, so it fails closed.
- **Award is append-only.** Awarding stamps `awardedCents` + an
  `awardHistory` entry exactly once; afterwards baseline/trade/cost
  code/status/awarded amount are immutable (409), notes aside. No
  delete route. Correcting an award needs a future audited flow.
- **Cloud Function writes only.** Firestore rules deny all direct
  client writes to `tradeBudgets` (even GC); direct reads are
  staff-scoped (`isProjectScopedStaff`). No collectionGroup wildcard:
  cross-project queries are denied by default.

## First slice (this branch: `feat/internal-budget-baseline`)

- Data model: `projects/{projectId}/tradeBudgets/{slotId}` — fields
  documented in the header of
  `functions/src/budget/tradeBudgetRoutes.ts` (trade, costCode,
  slotKey, baselineCents, status placeholder|bidding|awarded,
  awardedCents, awardedBidId, awardHistory, source:'manual',
  billable/isAllowance/visibility stamps, notes, revision,
  createdBy/updatedBy, timestamps).
- Routes (after the `/api` auth gate; session cutoff
  `auth_time > 1796582400` enforced there and in rules):
  - `GET /api/projects/:projectId/trade-budgets` — admin/gc, or PM
    assigned to the project. Returns slots + integer-cent totals.
  - `POST /api/projects/:projectId/trade-budgets` — GC/admin only.
  - `PATCH /api/projects/:projectId/trade-budgets/:slotId` —
    GC/admin only, transactional (award race-safe).
- Reuses existing helpers: `requireRole` / `requireGcOnly`
  (`middleware/rbac.ts`), `requireProjectAccess`
  (`middleware/requireProjectAccess.ts`). No parallel auth.
- Firestore rules block next to `budgetItems` (staff read, no direct
  writes). Emergency cutoff untouched in both rules files.
- Minimal GC UI: `InternalBudgetBaselinePanel` on the project Budget
  page — list + totals, add slot, edit baseline/status, award.
  PM sees it read-only; other roles render nothing. Dollar input is
  parsed to integer cents without floats.
- Unit/route tests:
  `functions/src/budget/__tests__/tradeBudgetRoutes.test.ts`
  (validation, spoof rejection, role matrix, append-only award,
  Marsden total). Rules behavior still needs an emulator test pass
  before launch (existing `test:isolation-rules` pattern).

## What remains for the full baseline

1. **Import + reconcile.** Bring Tyler's estimate sheet (Marsden
   first) in as slots: parse to integer cents, match on
   `slotKey` (trade|costCode), show a review queue for
   new/changed/duplicate/conflicting rows, GC/admin approves before
   anything writes (`source:'import'`). Reconcile the imported total
   against the sheet total to the cent (Marsden: 251557021) and
   refuse a silent mismatch. Import approver role: still Tyler's
   call; GC/admin-only until he decides.
2. **Award linkage.** Validate `awardedBidId` against a real awarded
   bid (bidRequests/bids), stamp it from the award flow instead of
   free text, and surface baseline-vs-award variance per trade.
   PO/invoice linkage after that (award → PO → invoice → payment).
3. **Marsden seed.** One-time, reviewed seed of Marsden's slots from
   his workbook at his exact prices, total pinned to 251557021
   cents, run only with Tyler's go-ahead on the exact rows.
4. **Learned rates.** Decompose awarded bids against plans into unit
   rates for the bidding master price sheet (human-approved updates,
   never auto-overwrite) — the Field24-beating loop.
5. **Rules emulator tests** for `tradeBudgets` (PM assigned/unassigned,
   designer/client/sub denied, direct GC write denied) added to the
   isolation-rules suite; index review if list sorting ever moves
   server-side into a query.
6. **Variance views.** Baseline vs awarded vs invoiced vs paid per
   trade on the Budget page; cash-position tie-in (charter gap).
