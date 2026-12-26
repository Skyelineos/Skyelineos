# Backup + restore rehearsal (item 6, approved Dec 20, 2026)

Plain version: today there is **no real backup**. If a bad change
wiped data tonight, recovery would be guesswork. Fixing it costs
about **5 cents a month** and one 5-minute console session from
Tyler, because the robot login does not have permission to turn
backups on.

## Verified live state (Dec 20, 2026, robot SA read-only)

- Prod Firestore `(default)`, us-central1, Standard edition,
  0.066 GiB, 53 collections, ~5,161 top-level docs.
- **PITR disabled**, version retention 1 hour, **delete
  protection disabled**. Billing is Blaze, so backups are
  available to turn on.
- Robot SA (`muse-skyelineos@…`) can read/write data and Auth,
  but lacks `datastore.databases.update`, export/import, all
  backup/restore permissions, and bucket creation. Zero access
  to `skyelineos-staging`. No backup bucket exists. Firebase CLI
  login expired; no gcloud on the VM. REST equivalents exist for
  everything once IAM is granted.
- Backups will contain credential-bearing collections
  (`qboConnections`, `portalInvites`, `bidInviteTokens`, SMS,
  client/financial data). Treat every artifact as a secret.
  Firestore backups do **not** include Auth users.

## Costs (us-central1 Standard, current size)

| Piece | Cost |
|---|---|
| PITR (7-day window) | ~$0.01/month |
| Daily (7d) + weekly (14w) scheduled backups | ~$0.01–0.03/month |
| Managed export to GCS | pennies (reads + storage) |
| Restore rehearsal (named database) | ~$0.01 one-time |
| **Total** | **~$0.05/month** |

## Tyler's one console session (~5 min, Option A)

1. Google Cloud console → project `skyelineos` → Firestore →
   Databases → `(default)` → Disaster recovery: **enable PITR**,
   **daily backup (7 days) + weekly (14 weeks)**, **enable
   delete protection**.
2. Create bucket **`skyelineos-backups`** (us-central1, uniform
   bucket-level access, public access prevention enforced,
   lifecycle rule delete after 90 days).
3. IAM → grant `muse-skyelineos@skyelineos.iam.gserviceaccount.com`:
   `roles/datastore.backupsViewer`, `roles/datastore.restoreAdmin`,
   `roles/datastore.importExportAdmin`, and Storage Object Admin
   **on the `skyelineos-backups` bucket only**.

Option B (grant the robot setup permissions and let Muse click
via REST) works too but gives the robot broader standing power;
A is preferred.

## Then Muse runs (REST, no gcloud, no codes)

1. Export a snapshot to `gs://skyelineos-backups/pre-backfill-<date>`
   the same day — this is the pre-Builder-2-backfill artifact;
   don't wait for the first scheduled backup.
2. When the first scheduled backup lands (≤24h, time not
   controllable): restore into a **new named database**
   `restore-rehearsal-<date>` in the prod project. (Scheduled
   restore cannot cross into staging, and importing prod data
   into staging's `(default)` would pollute it behind a public
   URL — named database in prod proves the same thing with less
   exposure. The app only uses `(default)`, so it is inert.)
3. Verify collection counts vs prod, spot-check 20 docs per
   collection, reconcile financial totals per project.
4. Delete the rehearsal database promptly; confirm its rules
   default-deny while it exists.
5. Report counts/totals/cost. Holds stay: no backfill or
   enforcement until this rehearsal passes and Tyler approves
   the switch; no Stripe.

Bad-backfill rollback remains manifest replay (path, prior
value, run id), never a whole-collection restore over live data.
