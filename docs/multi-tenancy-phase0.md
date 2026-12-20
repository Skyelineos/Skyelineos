# Multi-tenancy Phase 0 (Dec 18, 2026)

Shipped: organization/membership schema (`shared/tenant-types.ts`),
classification of every top-level collection in `firestore.rules`, and
dry-run inventory (`node scripts/tenant-inventory.mjs --strict`, v2 scans rules + code).
Backfill dry-run: `node scripts/tenant-backfill-dryrun.cjs` (read-only counts;
Dec 18 night sample: 49 prod collections, all sampled docs missing orgId —
expected legacy state).

Not shipped: orgId backfill, rules enforcement, provisioning, billing,
custom claims. Missing orgId = legacy single-tenant, never public.

Next gates, in order: create Skyeline org + memberships in staging;
dry-run backfill counts; emulator two-org denial tests; gate rules
collection-by-collection; only then onboard a second builder.
