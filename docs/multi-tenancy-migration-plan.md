# Multi-tenancy migration — A careful (Tyler approved Dec 19, 2026)

Shared Firestore, staged migration, brief final freeze, private-beta
Builder 2 only after two-org proof + production soak. Claude + ChatGPT
checked Dec 19: GO preparation, NO-GO multi-tenant production yet.

## Hard holds (until gates proven + report to Tyler)
Prod backfill · prod enforcement waves that could hide data · Builder 2
onboarding · public signup. Dual-read (legacy missing orgId) has strict
expiry: removed before Builder 2 login, after zero missing/mismatched/
unresolved on two checks 24h+ apart. Zero-missing proves completeness,
not correct ownership — ownership + financial reconciliation required.

## Sequence
1. Separate staging: DONE Dec 13 (skyelineos-staging project, Blaze same
   billing account, staging-only deploy identities, health 200 Dec 19).
   Gap: prod robot has no staging access (by design); seed via staging
   GitHub Actions identity, confirm its Firestore/Auth rights or one Tyler
   IAM grant. Verify staging budget alert exists. Manual deploy gate for
   rules/functions during migration.
2. Ownership/auth architecture: classify every collection, endpoint, role
   (`shared/tenant-types.ts`, `scripts/tenant-inventory.mjs --strict`,
   `scripts/tenant-endpoint-inventory.mjs`). Membership docs authoritative,
   claims hints only. PM contacts = separate permission, never cross-org.
3. Two-org proof suite early; must catch intentional cross-tenant vulns.
   Matrix: direct ID, orgId tamper, unassigned/cross-org contacts, role
   overreach, shared sub in both orgs, stale/removed member, batch writes,
   token/magic-link manipulation, guessed Storage paths, wrong-org jobs,
   org-switch cache leakage, legitimate workflows. UI+SDK+Functions+
   Storage+workers, CI gate. One failure = no Builder 2.
4. Backups + restore rehearsal in isolated staging
   (`scripts/tenant-backup-rehearsal.mjs`, dry-run until gated).
5. Auth helpers (`functions/src/lib/tenantAuth.ts`: body orgId never
   trusted) + stamp orgId on all new writes (`stampOrgId`, immutable).
   Admin SDK paths enforce themselves; rules do not protect them.
6. Backfill from reviewed manifest; ownership + per-project financial
   reconciliation; orphans quarantined, never guessed.
7. Indexes + tenant-filtered queries; remove legacy reliance. Rules are
   not query filters — unfiltered list queries fail whole.
8. Enforce Functions/Firestore/Storage in coordinated waves, sensitive
   collections early, positive+negative tests per wave.
9. Brief write freeze, final reconciliation, hard cutoff.
10. Production soak (7 days) + independent security review.
11. Builder 2 controlled onboarding, owner approval only.

## Prep shipped Dec 19 (safe slices)
tenantAuth helper + tests, stampOrgId/assertOrgIdImmutable +
sensitive list + tests, endpoint inventory + backup rehearsal scripts.
Wave 1 (night): two-org proof expanded (tamper, shared sub, removed
member, list queries, Storage guessed paths; contacts/projects orgId
cases join with their enforcement wave — known gap, not fake-passed);
resolveOrgIdForWrite stamps new server token docs (bidInviteTokens x2,
proposalSignTokens) + POST /api/projects strips forged body orgId —
stamp only when provable (parent orgId / single membership), else omit
legacy shape; portalInvites reclassified organization-scoped (no
projectId on doc). Staging seed script + manual workflow ready
(skyelineos-staging hard guard, dry-run default); seed execution waits
on staging Firestore write for the GitHub identity (one Tyler IAM grant
if 403). Backup rehearsal: read-only PITR/budget checks listed;
execution Tyler-gated. No prod data touched; no enforcement changed.

Wave 3 (Dec 19 night): contacts orgId create-match + immutable in rules
(read enforcement still gated); forged body orgId stripped on contact
update, invoice payment, change-order create, bid submit — CO/bid stamp
orgId from project; token collections + portalInvites proof tests;
orgId composite indexes (contacts/projects/changeOrders/bids) for
tenant-filtered query wave. Staging seed EXECUTE succeeded Dec 19.
Backup PITR/export/restore execution still Tyler-gated (billing/config).
