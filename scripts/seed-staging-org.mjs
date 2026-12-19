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
const orgId = process.env.SEED_ORG_ID || 'skyeline';
const orgName = process.env.SEED_ORG_NAME || 'Skyeline Homes';
let members = [];
try { members = JSON.parse(process.env.SEED_MEMBERSHIPS_JSON || '[]'); } catch {
  console.error('Refused: SEED_MEMBERSHIPS_JSON is not valid JSON.'); process.exit(2);
}
for (const m of members) {
  if (!m.uid || !m.role) { console.error('Refused: each membership needs uid + role.'); process.exit(2); }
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
const now = admin.firestore.FieldValue.serverTimestamp();
await db.collection('organizations').doc(orgId).set(
  { name: orgName, slug: orgId, status: 'active', seededAt: now }, { merge: true });
for (const m of plan.memberships) {
  await db.collection('orgMemberships').doc(m.id).set({ ...m, seededAt: now }, { merge: true });
}
console.log(JSON.stringify({ mode: 'executed', ...plan }, null, 2));
