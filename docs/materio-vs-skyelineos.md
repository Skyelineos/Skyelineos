# Materio vs SkyelineOS — ease analysis, UX wins shipped, e-sign contract

Date: 2026-12-20 · Branch: `feat/materio-gardanier-esign-2026-12-20`
Scope of this pass: `SelectionTrackerPanel.tsx`, `SelectionsBoard.tsx`, this doc,
`docs/chatgpt-materio-consult-prompt.md`, related client tests. No commit/merge/deploy.

## The Materio export shape we are designing against

One real project export: **612 items, 625 options, 38 locations, 25 categories.**
Statuses: open / approval requested / approved. Per item/option: product, finish,
dimensions, SKU, pricing, vendor, notes, images.

What that shape tells us about ease of use:

1. **It is a list problem, not a form problem.** 612 items means nobody scrolls
   room-by-room through cards. Materio feels easy because the whole project is
   one searchable/filterable list (location × category × status). SkyelineOS
   was room-scoped with no search — the single biggest ease gap.
2. **Options are first-class.** 625 options over 612 items means most items have
   one chosen option and a few carry alternates. Ease = see the chosen option
   immediately, compare alternates only when they exist.
3. **Status is a 3-state client story** (open → approval requested → approved),
   while SkyelineOS has a 5-state builder pipeline
   (proposed → approved → ordered → delivered → installed) plus a separate
   client-approval mirror and a separate purchase authorization. Ours is more
   correct for money/ordering, but the client-facing story must stay 3-state
   simple, and "awaiting client" must be visible as its own bucket.
4. **Completeness is the hidden work.** With vendor/SKU/price/image/lead on
   every row, the designer's real job is finding the gaps. Materio surfaces
   fields; SkyelineOS must surface *missing* fields by name.
5. **Unknown price is not $0.** In a 612-row export many prices are blank.
   Rendering blank as $0 (or a fake negative variance) destroys trust in every
   total on the page.

## Where SkyelineOS is already stronger (keep, don't copy Materio)

- Approval ≠ purchase authorization, enforced in data and UI; ordering needs a
  separate staff action.
- Versioned approval snapshots (who/when/what price/SKU) — Materio-style
  "approved" alone cannot answer "approved *what*, at what price?"
- Allowance variance, estimate/schedule links, overage → change order on
  server-side approval.
- CSV import with a human review queue; imported rows land as proposed even if
  the file claims approved.

## UX wins implemented in this pass

### Designer tracker (`SelectionTrackerPanel.tsx`)

- **Instant search** (multi-word, across item/category/room/vendor/manufacturer/
  SKU/finish/dimensions/notes/option names), sticky with the filters.
- **Filters:** status (pipeline + "awaiting client"), room/location, category,
  pricing completeness (complete / incomplete / missing vendor / price / SKU /
  image / lead time). Scope toggle: this room vs whole project (uses the
  already-passed `allSelections`), so 612 items are browsable in one list.
- **Status/option summary chips** (clickable status filters): counts per
  pipeline state, awaiting-client, total options, pricing-incomplete,
  ready-to-send. Counts only — no invented dollars.
- **Pricing-completeness badges** per row naming each missing field;
  "Missing vendor/price · blocks PO" where it matters.
- **Unknown ≠ $0:** allowance "not set", selected "price unknown", variance
  shown only when both price and allowance are known (row and edit dialog).
- **Ready-to-send blockers per row** and in bulk: hard blockers (not proposed,
  TBD/N/A, no option or product/spec link, already awaiting client) vs
  warnings (missing vendor/price/SKU/image/lead) shown before sending.
- **Bulk select + guarded bulk send-for-approval:** checkboxes, "select all
  ready-to-send in view", sticky action bar, confirm dialog with exact count,
  item list, skipped items with reasons, and pricing-gap warnings. Sending
  creates an approval packet (see contract) and flips items to
  "Checking w/ Client". It never approves and never authorizes purchase.
- **Windowed rendering:** 60 cards at a time with "show next 60 / show all".
  True virtualization was *not* used: card heights vary (stepper, badges,
  option compare), which makes fixed-height windowing jumpy without a new
  dependency. Chunked rendering keeps the DOM at ~60 cards for 612 items and
  search/filter stay instant because they run over plain data, not the DOM.
  Revisit if a compact table view is added — that is where virtualization pays.
- **Option compare:** items with 2+ options get an expandable side-by-side
  (vendor/SKU/finish/size/price or "price unknown"/product link).
- **Change-after-approval:** row flags fields that differ from the latest
  approved snapshot ("Changed since approval: SKU, unit price — needs
  re-approval"); edit dialog warns before saving; purchase authorization is
  blocked until re-approved.
- **Missing vendor / unknown price blocks PO:** "Authorize purchase" is
  disabled with the reason named (client-side guard; server must enforce too —
  see contract notes).
- **Mobile:** cards stack, actions wrap, search/filter bar and bulk bar are
  sticky, thumbnails lazy-load.

### Client board (`SelectionsBoard.tsx`)

- **Approval-request packets** listed above the selections (hidden entirely
  while the API returns 404/501, guarded retry on other errors — the board
  never breaks because e-sign is not live yet).
- **Full-screen proposal review:** every item, detail line, price or
  "price unknown", packet total or "unknown", plain-language note that
  approval does not order anything. Phone-first layout.
- **Grouped signature with item exceptions:** approve the packet but check
  individual items as exceptions ("do NOT approve these"), comment optional;
  or request changes with a required comment.
- **Typed or drawn signature** (canvas, finger/mouse, clear), signer name
  prefilled from the signed-in account when available, explicit electronic-
  signature consent text, double-submit guard, server errors shown in-dialog
  with nothing signed and input preserved.

## Workflow-actions audit (what each state allows)

| State | Designer/staff | Client | Guard |
|---|---|---|---|
| Proposed, not sent | Edit, bulk/single send for approval | — | Send needs option/spec; TBD/N/A blocked |
| Proposed, awaiting client | Edit (client sees current), re-send blocked as "already sent" | Approve / request change / sign packet | Approval is server-side only |
| Approved | Authorize purchase (staff only) | View approval record | PO blocked if vendor missing, price unknown, or changed since approval |
| Approved + changed spec | Re-approve (new version) | Re-sign if packet flow used | Old snapshot stays on record |
| Ordered → Delivered → Installed | Advance one step | View | Ordered requires purchase authorization; designers stop at Approved (rules) |

Wave18 closed the audit gaps: purchase authorization is a server route
(`POST .../selections/:id/authorize-purchase`, staff only) enforcing
approved state, known vendor, known price (unknown is not $0; confirmed
zero needs `pricingComplete`), and no change since the approval snapshot;
firestore.rules deny direct writes that stamp `authorized`, move to
`ordered` without authorization, or edit commercial fields while
authorized. Single-item "Send for approval" uses the same guarded packet
flow as bulk. Still open: designer edits to an awaiting-client item should
ideally re-notify or version the packet (server 409s a stale packet at
signing time, so it fails closed rather than signing changed items).

## E-sign API contract (aligned with backend route in this branch)

Backend `functions/src/projects/selectionEsignRoute.ts` (sibling work, same
branch) implements the contract below; the UI was aligned to it. It differs
from the originally specified `POST …/:proposalId/sign
{decision,signatureType,signatureData,comment}`: the route is `…/decision`
with verb decisions and a structured signature. The UI still sends
`signatureType`/`signatureData` additively. Base:
`/api/projects/:projectId/selection-proposals` (bearer auth via `authFetch`;
server stamps identity from auth, never from the body).

### `GET /selection-proposals`
Bare array (UI also accepts `{proposals}`/`{data}` wrappers defensively).
Sanitized proposal: `id, title, status (pending|…|expired), items[]`
(snapshot: `selectionId, optionId, itemName, room, area, category, vendor,
manufacturer, sku, optionName, imageUrl, allowanceAmount, selectedAmount,
overageAmount`), `totalSelectedAmount`, `consentVersion`, `consentText`,
`purchaseAuthorizationNotice`, `createdAtIso`, `expiresAtIso`, `decision`,
`decidedAtIso`, `exceptions`. Item snapshots are frozen at send time; a
selection changed after creation makes the packet stale → server 409.

### `POST /selection-proposals` (staff/designer, bulk send)
Body: `{ title, items: [{ selectionId, optionId? }], idempotencyKey?,
expiresInDays? }` — **max 50 items**, and every selection must **already be
awaiting the client** (`Checking w/ Client`). Bulk send therefore flips
status first, then creates packet(s) in chunks of 50; a packet failure is
reported plainly and does not unsend. Legacy `options[]` selections require
an `optionId` (UI sends the approved/proposed/first option). A batch
containing any over-allowance selection is refused 409
`OVERAGE_REQUIRES_SINGLE_APPROVE` so the single-approve route mints the CO —
bulk confirm warns about this before sending.

### `POST /selection-proposals/:proposalId/decision` (owning client only)
```jsonc
{
  "decision": "approve" | "reject",          // "comment" also exists server-side
  "comment": "… (exceptions also named here)",
  "exceptions": [{ "selectionId": "…", "action": "reject", "comment": "…" }],
  "signature": { "type": "typed", "typedName": "Full Legal Name" }
             | { "type": "drawn", "dataUrl": "data:image/png;base64,…" },
  "signatureType": "typed" | "drawn",         // additive, original spec
  "signatureData": "…",                       // additive, original spec
  "consent": true, "intentAcknowledged": true,
  "consentVersion": "selection-esign-v1",     // from GET; mismatch → 409
  "idempotencyKey": "…"                       // required; stable per dialog
}
```
Server guarantees relied on by the UI: signer from auth profile (staff cannot
sign for the client); double-sign/idempotency replay protection; consent text
hash bound into the decision hash; approval stamps
`purchaseAuthorization:'not_authorized'`; reject/comment never approves;
excepted items stay unapproved; already-approved legacy unsigned selections
cannot be retroactively signed. UI guards: consent checkbox with server
consent text, full-name typed signature or drawn PNG, required comment on
reject, double-submit guard, errors shown in-dialog with nothing signed.

### Remaining uncertainty
- Backend route is uncommitted sibling work — if it changes, `buildSignPayload`
  and the two call sites are the only UI touch points.
- Comment-only decision is in the client packet UI ("Comment / ask a
  question"): packet stays pending, nothing approved/rejected.
- Packet expiry UX (14-day default) is surfaced client + staff (days left,
  expired state blocks signing/commenting, reissue wording); staff revoke
  UI with optional audit reason is in the tracker packet list.
- Two-signer (spouses) flow remains open.

## Still easier in Materio / next wins (not in this pass)

- Inline editing in the list (click price/vendor cell) vs dialog-per-item.
- Drag/photo-first option capture and image upload per option (SkyelineOS
  shows images but capture lives elsewhere).
- Saved views per location/category and a compact table density for 612 rows
  (also the point where true virtualization becomes worthwhile).
- Client 3-state status labels everywhere client-facing (open / approval
  requested / approved) mapped from the 5-state pipeline.
- Finish/dimensions as real fields in the selection model + CSV import
  aliases (today read defensively as loose fields; importer does not map them).
