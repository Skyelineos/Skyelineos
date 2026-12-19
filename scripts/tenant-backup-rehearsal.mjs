#!/usr/bin/env node
// Backup/restore REHEARSAL plan — dry-run only. Prints the exact commands
// for PITR + managed export + isolated restore rehearsal. Refuses to run
// anything: execution needs Tyler's gate approval and a separate staging
// project (never restore into prod to "test").
const project = process.env.TENANT_STAGING_PROJECT || '<separate-staging-project>';
const bucket = process.env.TENANT_BACKUP_BUCKET || '<locked-backup-bucket>';
console.log(JSON.stringify({
  mode: 'dry-run-only',
  hold: 'prod backfill/enforcement held until staging separate + restore rehearsed + Tyler gate report',
  steps: [
    'gcloud firestore databases update --project=skyelineos --enable-pitr',
    `gcloud firestore export gs://${bucket}/tenancy-pre-backfill-$(date +%F) --project=skyelineos`,
    `gcloud firestore import gs://${bucket}/tenancy-pre-backfill-<date> --project=${project}`,
    'verify in staging: collection counts, spot-check 20 docs/collection, financial totals per project reconcile',
    'bad backfill rollback = manifest replay (path, prior value, run id), never whole-collection restore',
    'bad rules rollback = redeploy prior tagged rules; a leak is unrecoverable, hence proof before Builder 2',
  ],
}, null, 2));
if (process.argv.includes('--execute')) {
  console.error('Refused: rehearsal execution is gated. See docs/multi-tenancy-migration-plan.md');
  process.exit(2);
}
