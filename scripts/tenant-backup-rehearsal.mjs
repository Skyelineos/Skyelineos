#!/usr/bin/env node
// Backup/restore REHEARSAL plan — dry-run only.
// Tyler approved item 6 (safety cleanup) Dec 20, 2026. Verified
// live state that night (robot SA, read-only):
//   prod (default) us-central1 Standard, 0.066 GiB, 53 collections
//   PITR DISABLED, retention 3600s, delete protection DISABLED
//   robot SA lacks datastore.databases.update/export/import and
//   all backup/restore/bucket permissions; zero staging access;
//   no backup bucket exists; firebase CLI login expired; no gcloud.
// So setup needs ONE Tyler console session (~5 min, Option A in
// docs/backup-restore-rehearsal.md); after that everything runs
// via REST with the robot login. Running cost at current size:
// PITR ~$0.01/mo, scheduled backups ~$0.01-0.03/mo, export
// pennies. Holds intact: no backfill/enforcement, no Stripe.
// Restore rehearsal target = a NEW NAMED database in the prod
// project (scheduled-backup restore cannot cross projects, and
// importing prod data into staging (default) would pollute it
// behind a public URL). Verify counts/totals, then delete it.
// Backup artifacts contain OAuth tokens/SMS/client data — treat
// as credential-bearing; bucket must be private, uniform access,
// public-access-prevention enforced.
const unknown = process.argv.slice(2).filter((a) => !['--execute', '--plan'].includes(a));
if (unknown.length) { console.error('Unknown args: ' + unknown.join(',')); process.exit(2); }
// Staging guard (restored Dec 21, 2026 — lost in the Dec 20 rewrite,
// which left CI verify red on main): a rehearsal restore target named
// via env must be exactly the staging project, never prod.
const stagingProject = process.env.TENANT_STAGING_PROJECT;
if (stagingProject && stagingProject !== 'skyelineos-staging') {
  console.error(`Refused: restore target must be exactly skyelineos-staging (got ${stagingProject})`);
  process.exit(2);
}
console.log(JSON.stringify({
  mode: 'dry-run-only',
  verifiedDec20: {
    pitr: 'DISABLED', deleteProtection: 'DISABLED', sizeGiB: 0.066,
    robotCanExecuteSetup: false,
    missingPermissions: ['datastore.databases.update', 'datastore.databases.export/import', 'backupSchedules/backup/restore admin', 'storage.buckets.create'],
  },
  tylerConsoleSession: [
    'Google Cloud console > skyelineos > Firestore > Databases > (default) > Disaster recovery: enable PITR, daily backup 7d + weekly 14w, enable delete protection',
    'Create bucket skyelineos-backups (us-central1, uniform access, public access prevention enforced, lifecycle delete 90d)',
    'IAM: grant muse-skyelineos@skyelineos.iam.gserviceaccount.com roles/datastore.backupsViewer, roles/datastore.restoreAdmin, roles/datastore.importExportAdmin; Storage Object Admin on skyelineos-backups bucket only',
  ],
  thenViaRest: [
    'Export snapshot to gs://skyelineos-backups/pre-backfill-<date> (same day; do not wait for first scheduled backup)',
    'When first scheduled backup lands (<=24h): restore into named database restore-rehearsal-<date> in skyelineos (~$0.01)',
    'Verify: collection counts vs prod, spot-check 20 docs/collection, financial totals per project reconcile',
    'Delete rehearsal database promptly (full copy of client/financial/SMS/token data); confirm rules default-deny while it exists',
    'Bad backfill rollback = manifest replay (path, prior value, run id), never whole-collection restore',
  ],
  costPerMonth: '~$0.05 total at current size',
}, null, 2));
if (process.argv.includes('--execute')) {
  console.error('Refused: rehearsal execution is gated — setup needs Tyler console session first. See docs/backup-restore-rehearsal.md');
  process.exit(2);
}
