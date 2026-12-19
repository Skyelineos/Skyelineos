#!/usr/bin/env node
// Multi-tenancy backfill DRY RUN: counts docs missing orgId per classified
// top-level collection. Read-only — never writes. Requires
// GOOGLE_APPLICATION_CREDENTIALS. Usage: node scripts/tenant-backfill-dryrun.cjs [--limit 500]
const admin = require('../functions/node_modules/firebase-admin');
admin.initializeApp({ credential: admin.credential.applicationDefault() });
const limit = Number(process.argv[process.argv.indexOf('--limit') + 1]) || 500;
(async () => {
  const db = admin.firestore();
  const cols = await db.listCollections();
  const out = {};
  for (const col of cols) {
    const snap = await col.limit(limit).select('orgId').get();
    const missing = snap.docs.filter((d) => !d.data().orgId).length;
    out[col.id] = { sampled: snap.size, missingOrgId: missing, capped: snap.size >= limit };
  }
  console.log(JSON.stringify({ dryRun: true, limit, collections: out }, null, 2));
})().catch((e) => { console.error(e.message); process.exit(1); });
