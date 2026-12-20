#!/usr/bin/env node
// Seed Skyeline org + memberships into STAGING ONLY (gate 1, A careful).
// Hard guard: refuses any project except skyelineos-staging — this script
// must never touch prod data. Idempotent merge writes; reruns are safe.
// Auth: Application Default Credentials (GitHub Actions WIF identity in
// .github/workflows/seed-staging-org.yml). Memberships come from
// SEED_MEMBERSHIPS_JSON: [{"uid":"...","role":"gc"}] (staging Auth uids).
// Dry-run by default; --execute writes.
import admin from 'firebase-admin';

const project = process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || '';
if (project !== 'skyelineos-staging') {
  console.error(`Refused: project must be skyelineos-staging, got "${project || '(unset)'}". Prod seeding is Tyler-gated.`);
  process.exit(2);
}
const orgId = 'skyeline';
const orgName = 'Skyeline Homes';
let members = [];
try { members = JSON.parse(process.env.SEED_MEMBERSHIPS_JSON || '[]'); } catch {
  console.error('Refused: SEED_MEMBERSHIPS_JSON is not valid JSON.'); process.exit(2);
}
const ROLES = new Set(['admin', 'gc', 'projectManager', 'client', 'designer', 'sub']);
const seen = new Set();
for (const m of members) {
  if (!m.uid || !ROLES.has(m.role)) { console.error(`Refused: membership needs uid + allowlisted role, got ${JSON.stringify(m)}`); process.exit(2); }
  if (seen.has(m.uid)) { console.error(`Refused: duplicate uid ${m.uid}`); process.exit(2); }
  seen.add(m.uid);
}
const plan = {
  project, orgId, orgName,
  memberships: members.map((m) => ({ id: `${orgId}_${m.uid}`, orgId, userId: m.uid, role: m.role, status: 'active' })),
};
if (!process.argv.includes('--execute')) {
  console.log(JSON.stringify({ mode: 'dry-run', ...plan }, null, 2));
  process.exit(0);
}
admin.initializeApp({ projectId: project });
const db = admin.firestore();
// No silent overwrite: identical existing doc = no-op, differing = abort.
const writes = [
  { ref: db.collection('organizations').doc(orgId), data: { name: orgName, slug: orgId, status: 'active' } },
  ...plan.memberships.map((m) => ({ ref: db.collection('orgMemberships').doc(m.id), data: { orgId: m.orgId, userId: m.userId, role: m.role, status: m.status } })),
];
for (const w of writes) {
  const snap = await w.ref.get();
  if (snap.exists) {
    const cur = snap.data();
    for (const [k, v] of Object.entries(w.data)) {
      if (cur[k] !== v) { console.error(`Refused: ${w.ref.path} exists with ${k}=${cur[k]}, seed wants ${v}. Hand-review.`); process.exit(2); }
    }
    w.skip = true;
  }
}
const batch = db.batch();
const now = admin.firestore.FieldValue.serverTimestamp();
for (const w of writes) if (!w.skip) batch.set(w.ref, { ...w.data, seededAt: now });
await batch.commit();
console.log(JSON.stringify({ mode: 'executed', written: writes.filter((w) => !w.skip).map((w) => w.ref.path), skippedIdentical: writes.filter((w) => w.skip).map((w) => w.ref.path), ...plan }, null, 2));
