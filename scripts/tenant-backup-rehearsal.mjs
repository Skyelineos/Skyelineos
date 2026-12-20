#!/usr/bin/env node
// Backup/restore REHEARSAL plan — dry-run only (gate 3, A careful).
// Staging is separate (skyelineos-staging, verified Dec 19). Execution
// still needs Tyler's gate: PITR enable + export touch prod billing/
// config, restore rehearsal writes staging. Never restore into prod.
// Read-only checks first (no cost): PITR state, budget alert presence.
const staging = process.env.TENANT_STAGING_PROJECT || 'skyelineos-staging';
const bucket = process.env.TENANT_BACKUP_BUCKET || '<locked-backup-bucket>';
const unknown=process.argv.slice(2).filter(a=>!['--execute','--plan'].includes(a));
if(unknown.length){console.error('Unknown args: '+unknown.join(','));process.exit(2)}
if (staging !== 'skyelineos-staging') {
  console.error('Refused: restore target must be exactly skyelineos-staging.');
  process.exit(2);
}
console.log(JSON.stringify({
  mode: 'dry-run-only',
  hold: 'prod backfill/enforcement held until restore rehearsed in staging + Tyler gate report',
  readOnlyChecks: [
    // PITR state (needs datastore.databases.get on prod; robot may 403)
    'gcloud firestore databases describe --database="(default)" --project=skyelineos --format="value(pointInTimeRecoveryEnablement,versionRetentionPeriod)"',
    // Budget alert exists? (needs billing.budgets.list on the billing account; alert-only, creates nothing)
    'gcloud billing budgets list --billing-account=<BILLING_ACCOUNT_ID> --format="table(displayName,amount.specifiedAmount.units)"',
    'gcloud billing projects describe skyelineos-staging --format="value(billingAccountName,billingEnabled)"',
  ],
  steps: [
    'gcloud firestore databases update --database="(default)" --project=skyelineos --enable-pitr',
    `gcloud firestore export gs://${bucket}/tenancy-pre-backfill-$(date +%F) --project=skyelineos`,
    `gcloud firestore import gs://${bucket}/tenancy-pre-backfill-<date> --project=${staging}`,
    'verify in staging: collection counts, spot-check 20 docs/collection, financial totals per project reconcile',
    'bad backfill rollback = manifest replay (path, prior value, run id), never whole-collection restore',
    'bad rules rollback = redeploy prior tagged rules; a leak is unrecoverable, hence proof before Builder 2',
  ],
}, null, 2));
if (process.argv.includes('--execute')) {
  console.error('Refused: rehearsal execution is gated. See docs/multi-tenancy-migration-plan.md');
  process.exit(2);
}
