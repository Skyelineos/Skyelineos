# Materio import (Gardanier)

Migrates a Materio selections export into SkyelineOS selections,
preserving status, options, vendor, notes, pricing, and product images.

- Parser + payload builder (pure logic, tested):
  `client/src/lib/designer/materioCsv.ts`
- Migration script (dry-run by default):
  `scripts/import-materio-gardanier.mjs`

## Export shape

CSV headers: Tag, Location, Category, Item Name, Status, Product,
Finish, Dimensions, SKU / Model, Estimated price, Selection material /
shipping / delivery / labor / service cost, Selection total internal
cost, Markup, Markup %, Client price, Client sales tax, Quantity to
order, Unit, Waste factor included, Vendor, Lead time, Notes, Internal
notes, URL.

One CSV row = one **option**. Rows sharing Location + Category +
Item Name are options of one selection item. Dec 20 2026 Gardanier
export: 625 rows → 612 items (OPEN 478, APPROVAL_REQUESTED 37 items /
50 options, APPROVED 97). `Product = "N/A - Options Needed"` rows are
placeholders: the item lands with `options: []`, `needsOptions: true`.

The companion XLSX export is a different, product-only sheet (148 rows)
with anchored product images in its Image column. Images match CSV
option rows on Location + Category + Item, tie-broken by product-name
overlap; leftovers within an item are assigned in file order and
reported for eyeballing. Uploaded to
`projects/{projectId}/selections/{selectionId}/materio/{optionId}.png`
with a random download token, so tokens are never guessable.

## Status mapping

| Materio | pipelineStatus | clientApprovalStatus | legacy status |
|---|---|---|---|
| OPEN | proposed | Pending Options | proposed |
| APPROVAL_REQUESTED | proposed | Checking w/ Client | pending_approval |
| APPROVED | approved | Approved | approved |

APPROVAL_REQUESTED items carry `options[]` with `id` + `totalCost`, so
the client approves through the existing approve route. Nothing is
pre-selected for them. Single-option APPROVED and OPEN items get that
option as `selectedOptionId`.

## Money rules

- **Blank ≠ zero.** A blank Client price is unknown: `selectedAmount`,
  `unitPrice`, and option `totalCost`/`costPerUnit` are `null`,
  `pricingState: 'unknown'`, `pricingComplete: false`. An explicit `$0`
  stays 0 with `pricingState: 'zero'` and PO-block reason
  `zero_price_unconfirmed`.
- Client price is the extended line total for Quantity to order;
  `costPerUnit = clientPrice / quantity`.
- **Internal pricing never reaches the client doc.** Material/shipping/
  delivery/labor/service costs, total internal cost, markup, estimated
  price, and Internal notes go only to
  `selections/{id}/internal/data` (staff/designer). The main doc is
  built from the `MATERIO_MAIN_FIELDS` / `MATERIO_OPTION_FIELDS`
  allowlists in `materioCsv.ts`; a test asserts no internal key or value
  appears anywhere in the main payload, including nested options.
- **Approval ≠ purchase authorization.** Every imported selection lands
  `purchaseAuthorization: 'not_authorized'`, `poBlocked: true` with
  `poBlockReasons` (`needs_options`, `no_selected_option`,
  `missing_vendor`, `unknown_price`, `zero_price_unconfirmed`,
  `not_approved`, `purchase_not_authorized`).
- **Legacy approvals are unsigned.** Materio APPROVED items get an
  internal approval-history entry with `source: 'materio-import'`,
  `signatureStatus: 'unsigned_legacy'`, `approvedAt: null`. No client
  signature or approval date is fabricated.

## Idempotency, provenance, rollback

- Selection/option ids are deterministic hashes of
  Location+Category+Item / Product+SKU+Vendor+Finish (unique within a
  plan by construction). The batch id is `materio-<csv sha256 prefix>`;
  every doc is stamped `materioImportBatchId`, and internal data carries
  the full source rows, file hash, and a workflow-audit entry.
- Re-running the same file rewrites the same docs with the same values.
- **Change-after-approval guard:** a selection approved in SkyelineOS
  (non-Materio approval history), or approved outside this import, is
  never overwritten by a changed re-import — it is reported as a
  conflict and skipped. In-app approval history survives re-imports.
- Before `--execute` writes, existing target docs are backed up to
  `materio-import-backups/` (contains internal pricing — do not commit).
- Rollback: `node scripts/import-materio-gardanier.mjs --rollback <batchId>`
  (dry-run) then add `--execute` to delete that batch's selections,
  internal docs, and images (backup written first).

## Running it

```bash
# Dry-run (default): verifies the project name contains "Gardanier",
# counts existing selections/rooms, reports the full plan. Writes nothing.
GOOGLE_APPLICATION_CREDENTIALS=$HOME/.config/skyelineos/muse-service-account.json \
node scripts/import-materio-gardanier.mjs \
  --csv <selections-spreadsheet.csv> --xlsx <selections.xlsx> --json

# Execute (explicit):
... --execute
```

Rooms: the Location string is always preserved verbatim in `room`;
`roomId` is filled only when a `projects/{id}/rooms` doc name matches.
The script never creates rooms. (Dec 20 2026 dry-run: Gardanier has 0
rooms docs and 18 existing selections, none of them Materio ids, so all
612 items import as new with `roomId: null`.)

The designer-portal dialog import (`MaterioImportDialog`) is a separate
human-review path: it still lands rows as Proposed and writes spec
fields only. Use this script when Materio state must be preserved.
