#!/usr/bin/env node
// Multi-tenancy backfill DRY RUN v2 (wave 9): read-only, never writes.
// Requires explicit --project (prod vs staging unambiguous) and
// GOOGLE_APPLICATION_CREDENTIALS. Buckets: stamped-match,
// stamped-mismatch, missing-resolvable (via project), missing-orphan,
// unassigned (no projectId, financial), non-string-orgId.
// Usage: node scripts/tenant-backfill-dryrun.cjs --project skyelineos [--limit 5000]
const crypto = require('crypto');
function classify(doc, projectOrgById) {
  const orgId = doc.orgId;
  if (orgId != null && typeof orgId !== 'string') return 'non-string-orgId';
  const pid = typeof doc.projectId === 'string' && doc.projectId ? doc.projectId : null;
  const projOrg = pid ? projectOrgById.get(pid) : undefined;
  if (orgId) {
    if (projOrg && projOrg !== orgId) return 'stamped-mismatch';
    return 'stamped-match';
  }
  if (pid && projOrg) return 'missing-resolvable';
  if (pid && !projectOrgById.has(pid)) return 'missing-orphan';
  if (!pid) return 'unassigned';
  return 'missing-orphan'; // project exists but legacy: resolvable only by manifest
}
if (require.main === module) {
  const args = process.argv.slice(2);
  const project = args[args.indexOf('--project') + 1];
  if (!project || project.startsWith('--')) { console.error('--project required'); process.exit(2); }
  const limit = Number(args[args.indexOf('--limit') + 1]) || 5000;
  const admin = require('../functions/node_modules/firebase-admin');
  admin.initializeApp({ credential: admin.credential.applicationDefault(), projectId: project });
  (async () => {
    const db = admin.firestore();
    const projSnap = await db.collection('projects').select('orgId').get();
    const projectOrgById = new Map(projSnap.docs.map(d => [d.id, typeof d.data().orgId === 'string' ? d.data().orgId : null]));
    const cols = await db.listCollections();
    const out = {};
    for (const col of cols) {
      const snap = await col.limit(limit).select('orgId', 'projectId').get();
      const buckets = {};
      for (const d of snap.docs) { const b = classify(d.data(), projectOrgById); buckets[b] = (buckets[b] || 0) + 1; }
      out[col.id] = { sampled: snap.size, capped: snap.size >= limit, buckets };
    }
    const manifestHash = crypto.createHash('sha256').update(JSON.stringify(out)).digest('hex');
    console.log(JSON.stringify({ dryRun: true, project, limit, manifestHash, collections: out }, null, 2));
  })().catch((e) => { console.error(e.message); process.exit(1); });
}
module.exports = { classify };
