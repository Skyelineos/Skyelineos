# SkyelineOS facet verification — Dec 20, 2026 (wave19 prep)

Base: `d7fa195` (PR #159 merged, wave18 residuals). Parent-reported live ~93%;
this doc does **not** re-derive or raise that number. It records what was
actually run/inspected on branch `feat/wave19-two-signer-2026-12-20` for facet
proof + mobile-audit prep only.

Scope held: no prod backfill/enforcement, no Builder 2, no public signup, no
money/Stripe, no Nicole pilot, no legal, no backup, no password rotation.
No prod sign-in, no real client contact, no authenticated audit against prod.

Parent is concurrently editing the two-signer selection e-sign route, its test,
and the client/designer selection panels. Those files were **not** edited or
counted here; their suites are listed as excluded below, not as passing.

## Test inventory (exact, this run)

Direct binaries only (`./node_modules/.bin/jest`, symlinked from the main
checkout for this run and removed after; never committed). `npx` not used.

| Suite group | Files | Run | Result |
| --- | ---: | --- | --- |
| Functions jest (`functions/jest.config.cjs`) | 61 | 60 (excl. `selectionEsignRoute.test.ts`, parent-editing) | **60 suites / 917 tests passed, 0 failed** |
| Client jest (root `jest.config.cjs`) | 32 | 25 non-emulator (excl. 6 emulator + `materioTrackerBoard.test.tsx`, parent-editing panel) | **25 suites / 249 tests passed, 0 failed** |
| Scripts `node --test` (verify-indexes, migrate-bid-ownership, set-maintenance-flag) | 3 | 3 | **69 tests passed, 0 failed** (17 suites) |
| Emulator rules suites (below) | 6 | 0 | **Not run — blocked, see below** |
| E2E / smoke / tour (`test:e2e*`, `test:smoke*`, `test:tour`) | — | 0 | Not run: they sign in / hit a live URL; out of scope this round |

Commands used:

```bash
./node_modules/.bin/jest --config functions/jest.config.cjs --runInBand \
  --testPathIgnorePatterns=selectionEsignRoute
./node_modules/.bin/jest --runInBand \
  --testPathIgnorePatterns='isolationRules|onboardingRules|twoOrgRules|bidsRules|sessionCutoff|listenerLifecycle|materioTrackerBoard'
node --test scripts/verify-firestore-indexes.test.mjs \
  scripts/migrate-bid-ownership.test.mjs scripts/set-maintenance-flag.test.mjs
```

### Emulator suites — inventoried, not run (Java missing on this VM)

`package.json` scripts: `test:listener-lifecycle`, `test:bids-rules`,
`test:session-cutoff`, `test:isolation-rules`, `test:two-org-rules`
(all `firebase emulators:exec --project demo-skyelineos-test ...`), plus
`client/src/__tests__/onboardingRules.test.tsx` which is emulator-only by its
own header but has **no** `package.json` script (gap worth fixing later).
Also non-emulator scripts: `test:listener-identity`, `test:role-normalize`,
`test:bids-security` (= functions jest), `test:verify-indexes`.

Attempted `isolationRules` via the direct firebase binary; it failed before
any test ran: `Could not spawn 'java -version'. Please make sure Java is
installed and on your system PATH.` (exit 1). So rules-level proof for
isolation / two-org / bids / session-cutoff / onboarding / listener-lifecycle
is **unverified this round** — prior rounds' results are not re-claimed here.
Gate: run all six on a Java-equipped runner (CI or Mac mini) before any
enforcement/backfill decision.

## Role × facet matrix (honest)

Legend: **T** = covered by a suite that passed this run · **C** = code/router
inspected this round, not live-proved · **U** = unverified (needs live TEST
login) · **—** = no access by design · **X** = excluded/blocked this round.

Router evidence: 100 `<Route path=...>` in `client/src/App.tsx`; RoleGuard
shapes: 34× admin/gc/PM, 22× admin/gc, 5× admin, 3× admin/gc/PM/designer,
3× admin/client, 2× admin/sub, 2× admin/designer. Canonical roles in
`shared/roleNormalize.ts` (+ `client/src/lib/roleUi.ts`): admin, gc,
projectManager, client, sub, designer, pending_gc (pending/unknown → client,
least-privileged UI role; `roleNormalize` suite passed inside the 249).

| Role | Projects | Money | Bids / POs | Selections / design | Schedule / tasks / docs | Messages | Admin / onboarding | Mobile |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| admin | T/C | T/C | T/C | T/C (esign X) | C | C | T/C | U |
| gc | T/C | T/C | T/C | T/C (esign X) | C | C | T/C (onboarding rules X) | U |
| PM (projectManager) | T/C | — by design (excluded from money) | T/C (staff authz suites) | C (designer routes incl. PM) | C | C | — | U |
| client | C (own-only; isolation rules X) | T/C (clientInvoicePortal, clientInvoicesPanel) | — | C (portal tabs; esign X) | C | C | — | U |
| designer | C (assigned-only; designer-rules suite T) | — | — (no purchase authorize) | T/C (selectionDesignerRules, DTO/audit; tracker board X) | C | C | — | U |
| sub | C (invited-only; bids rules X) | T/C (invoices/PO ack suites) | T/C (submit/award/PO suites; Sam takeoff U) | — | C | C | — | U |
| pending_gc | C (least-privileged UI; onboarding rules X) | — | — | — | — | — | C (pending until approved) | U |

What "T" rests on (examples, all inside the counts above): functions
`tenantAuth`, `isolationRoutes`, `staffProjectAuthorization`, `submitBidRoute`,
`awardBidRoute`, `poAcknowledgeRoute`, `selectionDesignerRules`,
`selectionApprovalAudit`, `selectionDto`, `selectionPurchaseRoute`,
`clientInvoicePortal`, payments/AP/financial suites, wave11/14–17 residuals;
client `roleNormalize`, `trustP0`, `qaPostLaunch`, `onboarding`,
`listenerIdentity`, `geometry` (takeoff math), `clientInvoicesPanel`,
`lienWaiver`, cash/WIP/forecast cards. Unit/route tests prove logic and
authorization branches in-process; they do **not** prove a real login sees
the right data under live Firestore rules.

## Unverified gaps (do not count as done)

1. **Live per-role login** — admin/gc/PM/client/designer/sub/pending TEST
   accounts not signed in this round (no prod sign-in by instruction).
   Admin view-as is not a substitute.
2. **Sam takeoff end-to-end** — bid request → plans load → measure/count →
   attach → submit → GC sees measurements: geometry unit tests pass, live
   flow still unverified (carried from Dec 18 doc).
3. **Authenticated mobile** — audit script prepared + dry-run verified only;
   no authenticated 390/768/1024 run, no screenshots reviewed.
4. **Emulator rules suites** — 6 suites blocked on Java (above); rules proof
   is stale until rerun.
5. **Two-signer selection e-sign** — parent in progress; route/test/panels
   excluded here, no claim made.
6. **Per-role portal coverage in mobile audit** — one sign-in = one role.
   A GC smoke account will hit RoleGuard not-authorized on
   `/client-portal/*`, `/designer-portal/*`, `/subcontractor-portal/*`
   (admin/client, admin/designer, admin/sub only), so those routes need
   their own TEST sign-ins to mean anything. The script's `--role` flag is
   only a dry-run label; it does not switch accounts.

## Mobile audit prep (`scripts/mobile-audit.mjs`)

Change this round: added real tab routes that were missing (verified in
`App.tsx` + portal tab definitions, not invented) —
`/client-portal/selections`, `/client-portal/decisions`,
`/client-portal/design`, `/client-portal/estimates`,
`/designer-portal/selections`, `/subcontractor-portal/bid-requests`,
`/subcontractor-portal/bids`, `/subcontractor-portal/purchase-orders`
(project `/design` + `/designer` were already in the project list).
Dry-run now also prints the full `routeList` so coverage is checkable
without signing in. Route total: 74 → **82** (61 top-level + 21 project).

Dry-run verified (exit 0 each, no sign-in):

```bash
node scripts/mobile-audit.mjs --dry-run --width 390  --height 844
node scripts/mobile-audit.mjs --dry-run --width 768  --height 1024
node scripts/mobile-audit.mjs --dry-run --width 1024 --height 768
# each: {"mode":"dry-run", ..., "routes":82, "routeList":[...]}
```

Safety guards verified without touching prod: no flags → refused
(`prod audit needs --allow-production + AUDIT_PID TEST project`, exit 2);
`--allow-production` + `AUDIT_PID` but no password → `SMOKE_PASSWORD env
required` (exit 1). Authenticated run was **not** executed.

Exact authenticated commands for the approved run (TEST project + TEST
accounts only; repeat per role with that role's `SMOKE_EMAIL`):

```bash
export SMOKE_PASSWORD='<TEST account password>'   # required, never commit
export SMOKE_EMAIL='testgc@skyelineos.com'        # default; swap per role
export AUDIT_PID='<TEST project id>'              # required vs prod; never a real project

node scripts/mobile-audit.mjs --allow-production --width 390  --height 844  --out /tmp/mobile-audit-390
node scripts/mobile-audit.mjs --allow-production --width 768  --height 1024 --out /tmp/mobile-audit-768
node scripts/mobile-audit.mjs --allow-production --width 1024 --height 768  --out /tmp/mobile-audit-1024
# Local alternative (no --allow-production / AUDIT_PID needed):
node scripts/mobile-audit.mjs --url http://localhost:5173 --width 390 --height 844 --out /tmp/mobile-audit-390
```

Env/flags: `SMOKE_PASSWORD` (required), `SMOKE_EMAIL` (default
`testgc@skyelineos.com`), `AUDIT_PID` (required for non-localhost),
`--allow-production` (required for non-localhost), `--url` (default
`https://skyelineos.web.app`), `--out`, `--width/--height`,
`--offset/--limit` to shard, optional `CHROME_PATH`, `AUDIT_PROXY`.
Output: per-route overflow/small-tap report + screenshots + `results.json`;
exit 1 if any overflow/error route. Note: it screenshots every route and
waits ~3.2s/route, so 82 routes ≈ several minutes per width/role.

## Next gates (in order)

1. Parent: Claude check + PR for wave19 (incl. two-signer); merge/deploy is
   parent's call, not done here.
2. Rerun the 6 emulator rules suites on a Java-equipped runner; add the
   missing `test:onboarding-rules` script while there.
3. Live TEST login per role (incl. pending_gc denied/held state) + Sam
   takeoff end-to-end on a TEST bid.
4. Authenticated mobile audit 390/768/1024 per role (commands above),
   screenshots reviewed; fix overflow/small-tap findings.
5. Only then revisit percent / enforcement / Builder 2 gates — all still held.

---

# Wave20 continuation — Dec 20, 2026 (base `7095f0b`, PR #160 merged)

Note: this doc already existed on `main` (wave19 created it); wave20
updates it rather than recreating it. Prior honest ~93% is **not**
raised by this round: the closures below are real but narrow, and the
live-login / emulator / mobile proofs that cap the number are still
outstanding. Holds unchanged: no prod backfill/enforcement, Builder 2,
public signup, real money/Stripe keys, Nicole pilot, legal wording,
backup PITR/export, password rotation, third-party sends, or Gardanier
selection approval/purchase changes.

## Suites run this round (direct binaries, no `npx`)

| Group | Result |
| --- | --- |
| Functions jest (all 61 suites, incl. two-signer `selectionEsignRoute` excluded in wave19) | **61 suites / 942 tests passed** (pre-wave20-change baseline; rerun after changes in PR) |
| Client jest non-emulator (26 suites, incl. `materioTrackerBoard` excluded in wave19) | **26 suites / 263 tests passed** (baseline; +3 new `hasCanonicalRole` tests after) |
| Scripts `node --test` (verify-indexes, migrate-bid-ownership, set-maintenance-flag) | **69 passed** |
| Root `tsc --noEmit` + functions `tsc --noEmit` | clean |
| `vite build` | built (chunk-size warnings only) |
| Emulator rules suites (6: isolation, two-org, bids, session-cutoff, onboarding, listener-lifecycle) | **Not run locally — no Java on this VM** (same blocker as wave19). CI `listener-lifecycle.yml` has Java 21 and now runs all six (wave20 adds onboarding, below); CI result is the proof, not this doc. |

## Facet × role status (wave20 delta only; wave19 matrix stands otherwise)

- **GC/admin**: money/invoices/draws, bids/takeoff, POs/COs, contacts,
  messages/documents, timeline, marketing drafts, hiring/HR,
  onboarding, learned rates, Stripe ACH UI (no keys — `stripeAchChecklist`
  + `stripeLiveReady` suites pass, no live charge path exercised),
  multi-tenancy prep (tenantAuth/orgHeader/two-org suites; enforcement
  still held). Wave20 fix: GC was excluded from New Project submit and
  14 DocumentsTab staff actions (upload/PO/CO/invoice-approve buttons)
  by `hasRole('Admin') || hasRole('ProjectManager')` gates — now
  admin/gc/projectManager. Mark Paid stays admin-only (money).
- **PM/Super**: staff facets as wave19; PM money exclusion unchanged.
  Wave20 fix: `hasRole` raw-lowercase compare meant stored
  `projectManager` never matched allowed `project_manager`, and stored
  `sub` never matched `subcontractor` — canonical comparison both sides
  now (`hasCanonicalRole`, unknown/deactivated match nothing).
- **Client**: portal incl. selections two-signer e-sign (612 Materio
  Gardanier imported PR #156, image chunks #158, residuals #159,
  two-signer #160 — suite now counted, no approvals/purchases changed),
  invoices, messages/documents (staff DocumentsTab still hidden),
  timeline. Live login still unverified.
- **Designer**: selections/tracker (board suite now counted), assigned
  projects only, no purchase authorize. Live login unverified.
- **Sub**: bids/takeoff (geometry suite; Sam end-to-end still
  unverified), PO acknowledge, invoices. Dead documents PO section
  deleted (below) — canonical sub PO surface is the sub portal /
  generatePoRoute acknowledge flow.
- **Potential client / pending_gc**: onboarding + pending wall;
  onboarding rules suite now wired into CI (below). Public signup held.

## Gaps closed in wave20

1. `hasRole` canonicalization (`shared/roleNormalize.ts`
   `hasCanonicalRole` + AuthContext) with regression tests — alias
   spellings match, unknown/deactivated/pending never gain staff.
2. GC parity in `NewProjectForm` submit + 14 `DocumentsTab` staff
   gates (Mark Paid deliberately stays admin-only).
3. `test:onboarding-rules` package script + CI step — the suite existed
   with no way to run it in CI; all 6 emulator suites now have CI steps.
4. Deleted dead `client/src/components/documents/PurchaseOrdersSection.tsx`
   (imported by DocumentsTab but never rendered; bare unauthenticated
   `fetch`, wrong role strings, create/cancel routes that do not exist
   on the server). No remaining imports (grep-verified).

## Gaps remaining

Buildable (not Tyler-gated), next waves:
- DocumentsTab legacy mutations still call non-existent
  POST/PATCH/DELETE `/api/purchase-orders` and bare-fetch upload;
  needs a deliberate rebuild-or-retire decision per tab, not a drive-by.
- Dead sample-data Gantt (`GanttBuilder`/`useScheduleData`, unrouted)
  and other unrouted legacy components — retire or wire, facet by facet.
- Mobile audit `--role` is still a label only; per-role TEST sign-ins
  needed for portal routes to mean anything.

Tyler-gated / held (unchanged): live per-role TEST login + Sam takeoff
end-to-end, authenticated mobile audit, prod backfill/enforcement,
Builder 2, public signup, Stripe keys/real money, Nicole pilot, legal
wording, backup PITR/export rehearsal, test-password rotation.

---

# Wave21 continuation — Dec 20, 2026 (base `6a8e7fb`, PR #161 merged)

Honest ~93% unchanged. Holds unchanged.

## Gaps closed in wave21

1. **DocumentsTab rebuilt on canonical surfaces** (1,994 → ~450 lines):
   documents via GET `/api/documents?projectId=` + Storage
   `projects/{id}/documents/*` upload + `documents` doc
   (`visibleToClient:false`, `inSsot:false`, uploader-bound metadata,
   same shape as GlobalDocuments); admin-only delete (rules parity).
   POs via GET/POST-send `/api/projects/:id/purchase-orders[/:poId/send]`
   with the budget gate surfaced — over-budget requires a GC/admin
   override reason (prompted, server-stamped), never auto-overridden.
   Manual PO create/terms-edit/delete retired (bid award generates POs;
   no such server routes exist). CO approve/decline now real
   (PATCH `.../change-orders/:coId/decision`, admin/gc only; PM
   read-only). Invoices read-only via `/api/invoices/project/:id`
   (admin/gc; PM gets an explicit finance-only note, no 403 query);
   create/approve/pay stay in AP. Unknown amounts render
   "Amount unknown", never $0. Mobile: 2-col tabs, 44px targets,
   wrapping cards. Source-guard suite
   `documentsTabLegacy.test.tsx` (5 tests) pins the retired routes out.
2. **Dead Gantt/legacy deleted** — 20 files, ~6,400 lines, each
   grep/import-graph verified unrouted and unimported outside the dead
   set: `components/gantt/*` (sample-data builder), `advanced/GanttChart`
   + `useAdvancedGantt` + `types/gantt`, `timeline/CleanTimelineBuilder`
   + `timeline/GanttChart` + `timeline/PhaseGanttChart`, both legacy
   `PurchaseOrdersSection`s, `AutomatedInvoiceManagement`,
   `SubcontractorPurchaseOrders`, `EditEstimateItemDialog` (last live
   `/api/documents/upload` caller). Live `modules/gantt/*` (SkyelineGantt)
   and routed `AdvancedTimelineBuilder` untouched.
3. **Mobile audit `--role` is real** — see script; per-role route subsets
   + forbidden-route probes. Authenticated run still Tyler-gated
   (TEST accounts/password), not executed.

## Suites run this round (direct binaries, no `npx`)

Client non-emulator 27 suites / 271 tests passed; functions 61 suites /
942 tests passed; root `tsc --noEmit` clean; `vite build` ok.
Emulator rules suites: CI is the proof (no Java locally).

## Gaps remaining

Buildable: other unrouted legacy components facet-by-facet; two
`PurchaseOrdersSection` TODO comments in `functions/src/index.ts`
(cosmetic). Tyler-gated/held unchanged: live per-role TEST login + Sam
takeoff, authenticated mobile audit, backfill/enforcement, Builder 2,
public signup, Stripe/money, Nicole pilot, legal, backup, password
rotation.

# Wave22 continuation — Dec 20, 2026 (base `01147ad`, PR #162 merged)

Honest ~93% unchanged. Holds unchanged.

## Gaps closed in wave22 (StyleQuiz, DependencyManager, ScheduleEditor createdBy, SubPortal signoff)

1. **StyleQuiz**: real auth uid (was contact id as `updatedByUid`), save
   failure blocks advance/completion, load error shows retry (not fake
   "coming soon"), restart clears answers/profile/completion, pairwise
   empty-pairs no render-phase setState, recommendations load live
   (quiz completion generates cards in-session), generate is batched and
   resets a responded card when the answer changed. Security:
   recommendation bridge verifies the linked task belongs to the
   recommendation/project before completing/skipping and notifies only
   assigned staff/designer (was company-wide); client recommendation
   writes are field-allowlisted in rules (no forged `taskId`/designer
   cards); client cannot delete style preferences.
2. **DependencyManager + ScheduleEditor/timeline retired**: DependencyManager
   had zero importers. ScheduleEditor's only surface (`/timeline` →
   AdvancedTimelineBuilder) was fake end-to-end (NaN projectId, POST/PUT
   to non-existent endpoints, no-op drag/dependencies, `createdBy: 1`).
   Deleted both + exclusive children; `/timeline` redirects to
   `/schedule`; Schedule shortcut removed. Server `POST /api/tasks`
   strips body creator/sign-off fields and stamps
   `createdBy`/`createdById`/`createdByName` from the token; rules
   require creator == caller when present and creator immutable.
3. **SubPortal signoff**: server submit endpoint
   (`POST /api/tasks/:id/submit-signoff`, sub-only own task, idempotent,
   audit `submit` event, notifies assigned staff); approve/reject
   notifies the sub; self-approval denied; PM membership checked before
   status (404, no oracle); note/taskId validation; admin view-as is
   read-only; busy guard; rejection note shown; `title || name`;
   listener errors surfaced. Walkthrough tasks stamp `assignedSubId` as
   the linked Firebase uid (was contact id — sub never saw the task).
   Staff direct writes cannot enter/exit `awaiting_signoff` or mark a
   sub task done (server-only, audited); trail fields immutable direct.
4. **Notifications hardening**: client create is field/kind/link
   allowlisted (no `channels`/`forceSms`/email overrides), recipient
   update is read-flag only; dispatcher HTML-escapes email and only
   builds same-app links (`@evil`/`//evil` dropped).

Residuals: template org-scoping/draft visibility (Builder-2 gate),
inspiration/comparisons designer read surface, fireTrigger route role
gating, signoff org enforcement, queue ordering index. Tyler-gated/held
unchanged.

# Wave23 continuation — Dec 20, 2026 (base `b8aeee5`, PR #163 merged)

Honest ~93% unchanged. Holds unchanged: no prod backfill/enforcement,
Builder 2, public signup, money/Stripe, Nicole pilot, legal, backup,
password rotation. Legacy unstamped docs stay dual-read everywhere below;
only stamped-org and explicit-draft data gained gates.

## Residuals closed (wave22 list)

1. **Template org-scoping / draft visibility** — rules `orgMemberOf` /
   `orgReadOk` / `templateVisible`: a stamped template (templates,
   scheduleTemplates, bidPackageTemplates, emailTemplates(+meta),
   descriptionTemplates, masterTasks, template subcollections via parent)
   is readable/writable only by that org's active members; explicit
   drafts (`status:'draft'`/`isDraft`) only GC/admin or creator
   (uid or verified email — legacy seeders stamp email). Bid-package
   templates were any-signed-in. Client: Templates page stamps active
   non-legacy org, new templates start draft, Publish/Draft toggle +
   badge, set-as-default publishes and a draft can never stay default;
   standard seeders publish explicitly; client/designer style-quiz reads
   filter `isDefault == true` (published default only, no first-doc
   fallback). Known Builder-2 gate: legacy unfiltered lists fail closed
   once another org's stamped template shares a category — backfill +
   org-filtered queries are part of the Tyler-gated enforcement wave;
   non-legacy org lists already query by orgId. Emulator proof (wave23
   CI): direct get of another org's stamped template is denied and
   org-filtered lists are exact, but an UNFILTERED list returns mixed-org
   docs (legacy dual-read branch is satisfiable in query semantics) —
   closing that is the backfill + split get/list enforcement wave, a
   hard Builder-2 gate. Same shape for inspiration lists.
2. **Inspiration/comparisons designer read surface** — StyleProfileCard
   now shows the client's pre-project inspiration board (notes/category),
   project style uploads, and head-to-head comparison picks (all were
   client-write-only, designer never saw them). Rules: designer/GC read
   of inspiration/styleReactions/styleProfiles is org-gated on stamped
   docs; owning client always reads their own.
3. **fireTrigger route role gating** — was any signed-in user, any kind,
   arbitrary targetUserIds, spoofed payload/link, SMS/email fan-out. Now
   kind×role allowlist, deactivated/pending denied, project-audience
   kinds require projectId + caller project access, single-uid targets
   validated (exist/active/role/cap 20, template_applied self-only),
   payload scalar-sanitized (same-app link only, URL-like values and
   channel/from overrides dropped), stamped project org must match a
   caller membership, forged/mismatched X-Org-Id denied.
4. **Signoff org enforcement** — task/project org mismatch blocks
   submit/approve/reject (409); X-Org-Id mismatch and other-org-only
   membership denied (403); legacy zero-membership dual-read unchanged;
   submit stamps project org onto legacy tasks; audit + notifications
   carry effective orgId.
5. **Queue ordering index** — SignoffQueueCard orders by
   `submittedForSignoffAt` asc in-query so limit(100) keeps the 100
   oldest; composite indexes tasks(status, submittedForSignoffAt) and
   tasks(projectId, status, submittedForSignoffAt), plus templates
   (category,isDefault), templates(category,orgId,createdAt),
   scheduleTemplates(orgId,createdAt), inspiration(clientContactId,
   createdAt). Legacy awaiting tasks without submittedForSignoffAt are
   excluded by orderBy until resubmitted (wave22 submit stamps it).

## Suites run this round (direct binaries, no `npx`)

Functions 63 suites / 957 tests passed (incl. new wave23FireTrigger 7 +
signoff org 4); client non-emulator 28 suites / 275 tests passed; root +
functions `tsc --noEmit` clean. Emulator rules suites (incl. new two-org
wave23 template/inspiration cases): CI is the proof (no Java locally).

# Wave24 continuation — Dec 20, 2026 (base `3bc9920`, PR #164 merged)

Honest ~93% unchanged. Holds unchanged: no prod backfill/enforcement,
Builder 2, public signup, money/Stripe, Nicole pilot, legal, backup,
password rotation.

## Gaps closed
1. Live query/fetch facets: GlobalSearch now sends `?q=` and maps raw
   rows to title/url (was always empty); BudgetTab/LiveBudgetDashboard
   explicit queryFns to real endpoints (invoices/POs/approved estimates/
   client-payments filtered by project), summary derived client-side,
   BudgetTab payment mutations fixed arg order; `apiRequest` caller
   headers can no longer drop Authorization/X-Org-Id (spread order);
   designer access-requests, GCDesignSnapshot, useEstimates via authFetch.
2. Stale routes: /design-board links → /projects/:id/designer,
   playbook reminder → /templates, useRoleAccess /login → /sign-in.
3. CI proof wiring: 28 client unit suites (275 tests) now run in CI
   (`test:client-unit`); mobile-audit + verify-indexes + new
   staging-guards script tests wired; tenant-inventory --strict wired
   after classifying selectionProposals/audit as project-scoped
   (was failing unclassified).
4. Emulator expansion `wave24Rules`: notifications allowlist/read-flag,
   tasks creator/signoff immutability, stylePreferences client
   no-delete, selectionProposals+audit server-only all roles +
   collectionGroup deny, batch own+other-org atomic fail, spoof pins
   below, PM draws/budgetItems blind-write deny. CI step added;
   local run blocked (no Java) — CI is proof.
5. Spoof pins: reminders ownerUid==caller (client now stamps auth uid),
   projectReviews start pending/unshared, pendingTrades uid+pending+
   field allowlist, clientActivity field allowlist; draws/budgetItems
   write GC-only (PM read-blocked per D-001, no blind write).

## Suites run locally
Client unit 28/275, functions 63/957, tsc clean, vite build ok,
script tests 27/27, tenant-inventory --strict exit 0.

## Remaining buildable
Addenda/moodBoard/designDecision client field allowlists; deactivated/
pending UI role + authMiddleware central block; branding/default-
agreement/admin-create/contact-import dead routes (implement or hide);
dead-code clusters (~152 client files); functions-emulator smoke;
staging smoke workflow; fake project progress 0%.

# Wave25 continuation — Dec 20, 2026 (base `e3804ef`, PR #165 merged)

Honest ~93% unchanged. Holds unchanged: no prod backfill/enforcement,
Builder 2, public signup, money/Stripe, Nicole pilot, legal, backup,
password rotation. Closes the wave24 "Remaining buildable" list:

1. **Client field allowlists** (PR #168): moodBoards/designDecisions/
   addenda client writes are review-actions only (approve/revision,
   own quorum entry); create staff/designer; approval stamp only on
   the approve transition, pinned to caller (Claude NO-GO fix).
   `wave25Rules` emulator suite wired into CI.
2. **Deactivated/pending**: authMiddleware central 403
   (`account_deactivated`/`account_pending_approval`) with auth
   allowlist; ProtectedRoute walls pending_team/deactivated;
   portalTypes no longer promotes them to client.
3. **Dead routes** (PR #166): branding + default-agreement real,
   org-scoped, signed URLs, admin/gc write, SVG excluded; contact
   CSV import real (admin/gc, dedupe, caps, per-row errors);
   admin-create removed honestly (no password endpoint — hold).
   Flagged next: EditUserModal PATCH admin users + DocumentSetup
   contacts documents/custom-agreement/setup still dead.
4. **Fake progress 0%** (PR #166): unknown = "Not set" everywhere
   (Projects, Overview, client portal, Reports WIP, accounting,
   slip alarm); measured 0 still renders 0%.
5. **Smoke** (PR #167): functions-emulator smoke (loopback/demo
   guard, CI) + staging read-only smoke (exact staging host,
   manual+daily, no deploy/secrets).
6. **Dead code** (PR #167): 70 unreachable client files deleted
   (14,645 lines) via import-graph checker now in CI; 44 allowlisted
   remain (shadcn/auth/Dec-touched) for later facet-by-facet review.

Claude opus check: A NO-GO fixed (stamp forge), B conditional GO
(org-scope + SVG verified), C GO. CI is emulator proof.

# Wave26 continuation — Dec 20, 2026 (base `c7e6c8e`, PRs #169-#171 merged `86c37f1`, deploy 50621963692 success, site 200, health OK)

Honest ~93% unchanged. Holds unchanged: no prod backfill/enforcement,
Builder 2, public signup, money/Stripe, Nicole pilot, legal, backup,
password rotation. Closes wave25 flagged residuals:

1. **EditUser** (PR #171): PATCH profile/status real, uid string,
   canonical roles, sequential submit, self/last-admin guards,
   org-scoped 404, deactivation mapping + Auth disable/revoke.
2. **DocumentSetup/SubcontractorDocuments** (PR #171): GET/POST/DELETE
   contact documents real, admin/gc only, PDF 10MB, private storage,
   5-min signed URLs, compliance-fallback coherence (Claude NO-GO fix:
   prefix-guarded sign/delete, no dead pointer/flags). Emulator POST
   smoke script committed; full emulator run needs Java (CI smoke green).
3. **Moodboard items** (PR #170): server item-review endpoint,
   approvalStatus-only transactional, reviewer stamped, SSOT frozen;
   rules remove client `items` direct write (same-size rewrite closed).
4. **Unreachable 44 -> 0** (PR #169): 41 dead files deleted, checker
   allowlist empty (589 reachable), RequestBidUpdate/Auto +
   usePreferredVendors wired into SelectionsManager.

Claude opus check: A NO-GO fixed, B GO, C conditional GO fixed.
CI verify + listener-lifecycle + functions-emulator-smoke green all PRs.
Remaining: dep prune for deleted UI, emulator subdocs POST in Java env,
Tyler gates (backfill/enforcement/Builder 2/Stripe/Nicole/legal/backup/
password/iPhone-iPad audit).

# Wave27 continuation — Dec 20, 2026 (base `e932c40`, PR #172 merged)

Honest ~93% unchanged. Holds unchanged: no prod backfill/enforcement,
Builder 2, public signup, money/Stripe, Nicole pilot, legal, backup,
password rotation, Gardanier approval/purchase changes. Gaps hunt
(TODO/fake/mock/coming-soon/dead `/api`/unrouted/$0-unknown) — cluster
fixed: fake/dead surfaces that lied instead of erroring or saying unknown.

## Gaps found and fixed

1. **Fabricated project progress/$0** — `calculateProjectProgress()`
   placeholder returned 0 for every project, so the Projects list view
   showed 0% (defeating wave25 unknown-progress rendering, which treats
   numeric 0 as measured) and progress sort was meaningless;
   `budget`/`spent` defaulted unknown to $0 (list even rendered NaN%
   when budget was 0; PM sanitized rows fabricated $0/$0).
   `TransformedProject.progress/budget/spent` are now `number | null`:
   stored in-range progress only, budget 0 = not set, recorded spent 0
   stays real, unknown renders "Not set"/"Budget not set"/"Spent
   unknown", unknown sorts last, search/metrics average over known only.
2. **Mock-data fallback** — `queryClient` invented projects, contacts,
   and $2.45M dashboard revenue on API failure in "local development"
   (which included `replit.dev`). Removed entirely: failures throw and
   surface honestly in every environment.
3. **Designer AI always 401** — `runAiAction` used a bare `fetch` with
   no Authorization against `POST /api/designer/ai/:action`
   (requireRole admin/gc/designer + project access), so all 10 designer
   AI actions were dead despite the server route existing. Now
   `authFetch` (token + X-Org-Id); stale "placeholder" docs corrected.
4. **Dead auth session stubs** — `logoutAllDevices`/`getUserSessions`/
   `revokeSession` called `/api/auth/logout-all|sessions` routes that
   never existed and silently returned fake `{0,0}`/`[]`/`false`; no UI
   consumed them. Retired honestly; a real revoke-all needs server
   route + UI built together.

## Suites run locally (direct binaries, no `npx`)

Client unit 32 suites / 304 tests passed (incl. new `wave27Gaps` 5);
root `tsc --noEmit` clean; unreachable-client check OK (590 reachable,
0 allowlisted). Functions untouched this wave.

## Gaps deferred (found, not fixed)

- Compliance upload never fires `compliance_doc_uploaded` trigger
  (catalog entry exists; recipient resolution needs a deliberate design).
- Tools page Tile/Millwork/Concrete + ImportCenter future imports are
  honest "Coming soon" cards (no fake function) — build or remove is a
  product call.
- Style-quiz rendering placeholders, sales-pitch "video coming soon",
  bank-pay coming-soon (Stripe hold) — honest empty states, Tyler-gated.
- Utah County contractor seed contacts are placeholder emails — verify
  dispatch paths never send to them before any solicitation use.
- Tyler-gated/held unchanged: backfill/enforcement, Builder 2, Stripe,
  Nicole pilot, legal, backup, password, iPhone/iPad audit, Sam takeoff.

# Wave28 continuation — Dec 20, 2026 (base `4c0de2c`, PR #176 merged)

Honest ~93% unchanged. Holds unchanged: no prod backfill/enforcement,
Builder 2, public signup, money/Stripe, Nicole pilot, legal, backup,
password rotation, Gardanier approval/purchase changes.

## FieldValue sweep (the 73 files)
Wave27 root-caused the emulator subdocs 500: firebase-tools proxies
firebase-admin and `admin.firestore` arrives as a bound function
without its statics, so `admin.firestore.FieldValue` is undefined in
the emulator (production unaffected). Wave28 swept every remaining
runtime use: 76 server files now import `FieldValue` / `Timestamp` /
`FieldPath` from `firebase-admin/firestore` (73 FieldValue files
incl. `index.ts`, plus Timestamp-only and the `FieldPath.documentId`
call in requireProjectAccess; two `const FieldValue = admin...`
aliases removed). Only comment mentions remain. Regression guard
`wave28FieldValueSweep` scans all non-test server source so the
pattern cannot creep back; 3 suites that mocked the old admin shape
gained matching modular mocks. Scripts under `scripts/` still use
`admin.firestore.FieldValue` — they run outside the emulator with
real admin, left as-is.

## Facet gaps closed (wave27 deferred list)
1. **Compliance trigger** — `POST /api/compliance/upload` never fired
   `compliance_doc_uploaded` (TODO since Dispatch 6), so staff were
   not told when a sub uploaded W-9/COI/license paperwork. Now fires
   best-effort after commit to staff_on_project (admins/GCs/project
   PM, deactivated/archived dropped), uploader excluded, doc-kind
   label + contact link; notification failure never fails the upload.
2. **Seed placeholder emails** — Utah County solicitation seeds are
   fabricated `info@<slug>.com` addresses and `sendAllQueued` would
   email them via Resend (some domains may be real companies). Queue
   now stamps `emailIsPlaceholder`; send refuses flagged rows AND
   pre-flag rows matching the seed set (`skippedReason:
   placeholder_email`); panel badges placeholder rows, disables
   their send/remind/resend, and send-all reports skips distinctly.

Deferred unchanged: Tools/ImportCenter honest "Coming soon" cards,
style-quiz/sales-pitch placeholders, bank-pay (Stripe hold) —
product/Tyler calls. Tyler-gated/held unchanged.

## Suites run locally (direct binaries, no `npx`)
Functions 68 suites / 1013 tests passed (incl. new sweep guard 2,
compliance notify 3, placeholder guard 5); client unit 32/304;
root + functions `tsc --noEmit` clean. Emulator proof is CI
(functions-emulator smoke exercises the swept routes' boot path).

# Wave29 continuation — Dec 20, 2026 (base `6a00c5e`, PR #177 merged)

Honest ~93% unchanged. Holds unchanged: no prod backfill/enforcement,
Builder 2, public signup, money/Stripe, Nicole pilot, legal, backup,
password rotation, Gardanier approval/purchase changes. Claude credits
low this wave — no Claude check; CI (verify + listener-lifecycle incl.
new wave29Rules emulator suite) is the gate.

## Tools/ImportCenter placeholders built (wave27/28 deferred list closed)
1. **Tools calculators** — Tile/Millwork/Concrete "Coming soon" cards are
   real: `/tools/tile`, `/tools/millwork`, `/tools/concrete`
   (admin/gc/PM, same guard as /tools). Pure math lib
   `client/src/lib/tools/calculators.ts` (concrete yd/order/bags/rebar,
   tile count/boxes/grout/thinset, millwork boxes/doors/drawers/crown/
   toe-kick/filler), documented assumptions, invalid input throws (no
   fake zeros), copy/print summary, nothing saved. Millwork honestly
   renamed Takeoff (not 3D/client picker).
2. **ImportCenter future imports** — Scope templates (→ templates,
   document category, draft/GC-only until publish), Material take-offs
   (→ materialTakeoffs, amount null when qty/cost unknown, never $0),
   Equipment log (→ equipmentLog), Warranty claims (→ warrantyClaims).
   New collections: rules GC-only + orgIdCreateOk/Immutable, tenant
   classification (takeoffs/warranty project, equipment organization),
   Imported-records viewer (latest 20/tab, delete, refresh) so imports
   are not into a void.
3. **ImportCenter bugs fixed** — hooks after conditional early return;
   CSV parser now RFC4180-ish (quoted commas/newlines/escapes, BOM) in
   `lib/importCsv.ts`; sample-CSV quote escaping.

## Suites run locally (direct binaries, no npx)
Client unit 34 suites / 334 tests passed (incl. calculators 15,
importCsv 15); root tsc clean; tenant-inventory --strict exit 0;
unreachable-client 596 reachable / 0 allowlisted; vite build ok.
Emulator wave29Rules: CI is proof (no Java locally).

## Remaining placeholders (honest/Tyler-gated, not fake)
Style-quiz image placeholders, sales-pitch video slot, bank-pay
(Stripe hold), SubToday contact-info empty state. Tyler-gated/held
unchanged: backfill/enforcement, Builder 2, Stripe, Nicole, legal,
backup, password, iPhone/iPad audit, Sam takeoff. Residual: imported
scope templates unstamped orgId (legacy dual-read; org-filtered
Templates list won't surface until backfill — same as other imports).

# Wave30 continuation — Dec 20, 2026 (base `586e840`, PR #178 merged)

Honest ~93% unchanged. Holds unchanged: no prod backfill/enforcement,
Builder 2, public signup, money/Stripe, Nicole pilot, legal, backup,
password rotation, Gardanier approval/purchase changes. CI is the gate
(verify + listener-lifecycle); no merge before green.

## Import facet gaps closed
1. **Required columns enforced** — `required: true` was only a red
   label; a CSV missing the name column imported blank records.
   `lib/importValidation.ts` validates preview (missing required
   header by alias, blank required values by row), preview shows the
   errors, import button + handler blocked until clean.
2. **Org stamp on client imports** — every ImportCenter write now
   stamps `orgId` when an active non-legacy org is selected
   (Templates.tsx pattern; legacy dual-read writes no stamp).
   Closes the wave29 residual (imported scope templates unstamped).
   Rules `orgIdCreateOk` verifies stamp vs caller membership.
3. **Cost Breakdown / Draw Schedule were broken** — they wrote root
   `budgetItems`/`draws`, which have no rules match (subcollections
   of projects only) → always permission-denied. Now projectName is
   resolved to a single project (exact name/clientName; unknown or
   ambiguous aborts before any write, never guesses the job) and
   rows land in `projects/{id}/budgetItems|draws` with projectId.

## Placeholders re-checked (honest/content-gated, not fake)
Style-quiz renderings (55 images, Tyler/Nicole content), sales-pitch
video slot (staff-editable, embed works when URL added), bank-pay
(Stripe hold), SubToday contact info (reads settings/companyInfo,
which nothing writes yet — needs a company-settings writer or
Tyler-supplied contact; left honest empty state). No other
TODO/not-implemented placeholders in client/functions src.

## Suites run locally (direct binaries, no npx)
Client unit 35 suites / 342 tests (incl. importValidation 8 new);
root tsc clean; vite build ok. Emulator suites: CI is proof.

# Wave31 continuation — Dec 20, 2026 (base `4f2b8bc`, PR #179 merged)

Honest ~93% unchanged. Holds unchanged: no prod backfill/enforcement,
Builder 2, public signup, money/Stripe, Nicole pilot, legal, backup,
password rotation, Gardanier approval/purchase changes.

## Company-settings writer (wave30 deferred gap closed)
SubTodayFeed read `settings/companyInfo` ("Who you're reporting to")
but nothing wrote it — subs always saw "Contact info coming soon."
Settings → Company now has a Company Contact card (admin/GC edit,
PM read-only disabled; rules already GC-write/active-read on
settings/{id}) writing gcName/gcPhone/gcEmail (+ legacy
companyPhone/companyEmail aliases synced, cleared fields stored
null, never fabricated). Pure validation in `lib/companyContact.ts`
(name required with phone/email, phone 7–15 digits, email shape),
3 unit tests. No contact values seeded — Tyler enters the real
name/phone/email in Settings.

## Suites run locally (direct binaries, no `npx`)
companyContact 3/3; root tsc clean. CI is the gate for merge.

# Wave32 continuation — Dec 20, 2026 (base `024d5b7`, PR #180 merged)

Honest ~93% unchanged. Holds unchanged: no prod backfill/enforcement,
Builder 2, public signup, money/Stripe, Nicole pilot, legal, backup,
password rotation, Gardanier approval/purchase changes. CI is the gate.

## Staging proof (this round, read-only)
`node scripts/staging-smoke.mjs` against skyelineos-staging only:
13 SPA shells 200 + hashed assets, `/api/health` OK, 21 anon-401 APIs
(incl. wave32 status endpoints — anon 401 is the global auth gate; the
new handlers themselves are not on staging functions yet), 3 bogus-token
401. Staging hosting bundle (`index-BaSvwi0y.js`, deployed Dec 20 12:54
UTC from staging-deploy @ wave28-era main) trails prod
(`index-BioU3Y2n.js`, wave31) — staging proves the shell/API gates, not
current-main facets. Signed-in staging facet proof still needs a TEST
login (Tyler-gated).

## Facet gap closed: connection cards shipped OAuth tokens to the browser
Settings → Integrations: QboConnectionCard read `qboConnections/global`
and CalendarConnectionCard read `ingestion_lab/config` directly
(admin-read rules), so Intuit/Google access+refresh tokens landed in the
admin browser; QBO Disconnect also wrote the doc directly even though
rules say `write: false`, so it always failed.
1. Server: `GET /api/qbo/admin-status` + `POST /api/qbo/disconnect`
   (adminOnly; disconnect clears tokens, stamps who/when) and
   `GET /api/ingestionLab/oauth/{provider}/status` (adminOnly). Pure
   token-safe shapers in `functions/src/lib/connectionStatus.ts`
   (5 tests; responses contain no token fields).
2. Client: both cards use `authFetch` status endpoints; load failure
   shows an honest error, not fake "Not connected". Calendar connect
   also moved to authFetch (X-Org-Id parity).
3. Rules: `qboConnections` read/write false (server-only);
   `ingestion_lab/config` read/write false, admin-read wildcard narrowed
   to `ingestion_lab/data/**` (processed_items review update unchanged).
4. Calendar OAuth success page said "Drive connected" — fixed.
5. Staging smoke now probes both status endpoints (anon 401).

## Suites run locally (direct binaries, no npx)
wave32ConnectionStatus 5/5; client unit 36 suites / 345 tests; root +
functions `tsc --noEmit` clean; staging smoke OK (above). Emulator
rules suites: CI is proof (no Java locally).

# Wave33 continuation — Dec 20, 2026 (base `427e824`, PR #181 merged)

Honest ~93% unchanged. Holds unchanged: no prod backfill/enforcement,
Builder 2, public signup, money/Stripe, Nicole pilot, legal, backup,
password rotation, Gardanier approval/purchase changes. Three parallel
read-only audits (rules/tokens, facet/dead surfaces, route authz).

## Critical/high security closed
1. **QBO OAuth hijack** — public `GET /qbo/oauth/start` let anyone mint
   state, authorize their own Intuit company, overwrite
   `qboConnections/global`. Now admin-only `POST /api/qbo/oauth/start`,
   crypto state bound to admin uid + 10-min expiry, GET start 410,
   callback HTML escaped, dead duplicate `qbo/oauth.ts` deleted.
   Google OAuth state likewise crypto + expiry.
2. **Extract-estimate arbitrary storage read** — auth-only + caller
   storagePath via Admin SDK. Now GC/admin + `estimateImport` path
   policy (projects/{pid}/estimate-imports only) + 25 MB cap.
3. **Estimate send/sign PM forgery** — PM assignment gate on
   send-to-client (pdf path under project, recipient override
   GC/admin only), sign-link issue/revoke; client-response staff
   bypass removed (staff could forge client acceptance).
4. **Twilio fail-open** — voice signature invalid now hard 403 (4
   routes); legacy SMS inbound unsigned opt-out poisoning now
   signature-verified.
5. **PM residuals** — approved-estimates list finance-only; PO
   by-sub/send PM assignment-scoped; QBO customers/import/reconcile
   GC/admin only, sync-status staff-gated; commence PM assignment;
   portal-invite send GC/admin + token/recipient validation.
6. **testMode backdoor** — ProtectedRoute/AuthContext read
   localStorage flag with no DEV gate (unauthenticated protected
   render, pending/deactivated bypass). Single localhost-gated
   `lib/testMode.ts`; role check no longer skips null user.
7. **Template stored XSS** — GC-writable template HTML seeded via
   innerHTML/print unsanitized. Allowlist sanitizer on seed/save/
   print; fake John Smith preview replaced with placeholders.
8. **Rules** — settings denylist → allowlist (staff all; portal
   companyInfo/google/pipeline); catalogs write GC-only;
   contentDrafts staff-only + delete GC-only; template/
   scheduleTemplate delete GC-only; timesheet owner cannot
   self-approve/edit approved (create resource.data bug fixed);
   storage public-read folders write GC-only. `wave33Rules`
   emulator suite wired into CI.

## Facet/fake-success closed
Archive project persists (was no-op success); schedule/generate
honest 501; 17 list routes no longer swallow errors as `[]` ($0);
project-managers + notifications stubs real; dead Export buttons
wired to CSV (formula-injection guarded); dead Message/Filter/
Settings buttons removed; logout dead call + apiCache prefetch trap
retired; BudgetTab/LiveBudget/PaymentDashboard/Reports/accounting
tabs show unknown-not-$0 error states with retry.

## Suites run locally (direct binaries, no npx)
Client unit 37 suites / 357+ tests; functions 69 / 1018; root +
functions tsc clean; vite build ok; unreachable 605/0. Emulator
rules: CI is proof (no Java locally).

## Remaining (next waves / held)
Org isolation handler-optional (Builder-2 gate), rate limiting on
public/paid routes, storage delete-split + size/type caps,
bid-token hash-at-rest, lead-intake constant-time compare.
Tyler-gated/held unchanged.

# Wave34 continuation — Dec 20, 2026 (on wave33 branch)

Honest ~93% unchanged. Holds unchanged. Closed the wave33 remaining
list except org isolation handler-optional (Builder-2 gate, held):

1. **Rate limiting** (`functions/src/middleware/rateLimit.ts`, mounted
   before public routes): public token endpoints 60/10min/IP, public
   forms 20/hr/IP, secret lead intake 120/hr/IP, signed webhooks
   600/10min/IP, Anthropic-backed routes 120/hr/caller, Places
   600/hr/caller. 429 + Retry-After. Honest limit: per-instance
   in-memory counters (Cloud Functions scales out) — first line, not
   a global cap; App Check/Cloud Armor remains Tyler-gated infra.
2. **Storage caps + delete-split** (`storage.rules`): every tree
   create/update size-capped (25MB users/bids/bills, 50MB takeoffs,
   100MB projects/communications/public assets, 250MB site-log/
   content video) and content-type allowlisted; HTML/SVG/XHTML never
   servable, incl. public-read trees. Deletes split from `write` and
   narrowed: project staff or the object's uploader; site-log staff
   only; public/bills/content GC only. Octet-stream allowed (SDK
   default, served as download). `wave34StorageRules` emulator suite
   wired into CI.
3. **Bid-token hash-at-rest**: new lookup docs keyed
   `bidInviteTokens/{sha256(token)}`, no plaintext field; dispatch
   resend migrates reused legacy tokens; public endpoint dual-reads
   legacy plaintext docs and migrates on use (copy hashed, delete
   plaintext) so emailed links keep working.
4. **Lead-intake constant-time compare**: shared-secret check via
   hashed `timingSafeEqual`, fail-closed on missing header.

## Suites run locally (direct binaries, no npx)
Functions 70 suites / 1026 tests; client unit 37 / 361; root +
functions tsc clean. Emulator rules (wave33 + wave34 storage): CI is
proof (no Java locally).

## Remaining (held)
Org isolation handler-optional (Builder-2 gate). Tyler-gated/held
unchanged: no prod backfill/enforcement, Builder 2, public signup,
money/Stripe, Nicole pilot, legal, backup, password rotation,
Gardanier approval/purchase changes.

# Wave35 continuation — Dec 20, 2026 (on wave33 branch, pre-merge)
Honest ~93% unchanged. Holds unchanged. Two independent read-only
audits of wave33/34 returned NO-GO (14 blockers); all fixed:
functions — leaked bid-token hash no longer redeemable (legacy doc
must carry plaintext token field, hashed doc must carry tokenHash),
rate-limit path normalization (case/trailing-slash), client IP =
second-last XFF (last is Google edge), paid bucket sub+IP (forged-sub
poisoning), limiter before 30MB body parser, dispatch deletes legacy
plaintext + never resurrects revoked (fresh mint), migration tx
rechecks revoke/expiry and gates serving, estimate send exact PDF
path + storage-URL-only download link, OAuth state atomic consume
(QBO+Google), Twilio fail-closed without token.
rules/client — sanitizer strips C0/tab/newline + rejects backslash
(javascript: smuggling), storage ct() lowercases MIME (SVG case
bypass), overwrite-split (projects/communications staff-or-uploader,
site-logs staff-only update), timesheet PM self-approve closed +
owner branch staff-only, settings pipeline staff-only, CSV
leading-space formula guard + header quoting, catalog write UI
GC/admin-gated, project-file types widened (ppt/rtf/odt/7z/rar/eml).
Suites: functions 70/1029, client unit 37/363, root+functions tsc
clean. Emulator rules (wave33+wave34, new cases added): CI is proof.

# Wave36 — PR184 ChatGPT NO-GO 11 gates verified/fixed
ChatGPT verdict was verification-gated (no diff inspection): GO once
CI green on exact SHA + 11 gates verified. CI on e5df33c FAILED
listener-lifecycle: storage overwrite-split was illusory — Storage
`create` covers overwrite uploads, `update` is metadata-only, so a
folder member could overwrite others' files. Fixed with
resource==null-or-staff/uploader guards on create for projects,
site-logs, communications, subTakeoffs.
Gate fixes beyond Wave35: (1) leaked hash + double-hash not
redeemable, revoked hashed doc cannot be bypassed via legacy,
migration tx failure fails closed; dispatch revoked/retargeted/
persistence failure aborts before email, replaced legacy plaintext
deleted, token bound elsewhere never overwritten. (2) Rate identity:
host-aware client IP (Hosting second-last vs direct run.app last),
IP validation + IPv6 canonicalization, paid buckets keyed on
VERIFIED uid after auth gate (public buckets pre-parser), path
normalization incl. backslash/;params/dot-segments, OPTIONS skip.
(5) Estimate download URL exact bucket+object (substring let
attacker bucket through). (6) OAuth state hash-at-rest QBO+Google
+ atomic consume. (8) Sanitizer preserves spaces as %20, backslash
rejected only in authority position. (10) Timesheet userId pinned
(reassign-to-self self-approve closed), hours 0< h <=24 in rules.
(11) CSV semicolon/tab delimiter quoting, numeric-string exemption,
ZWSP/C0 formula guard. Catalog dialogs gated.
Local: functions 70 suites/1032+ tests, client unit 37/365+, tsc
clean root+functions. Emulator rules: CI is proof on exact SHA.

# Wave37 — audit residuals after PR184
Expired bid token stub-only (no scope/plans/selections/signed URLs);
plan signing pinned to projects/{projectId}/, no long-lived URL
fallback; auth before 30mb parser for non-allowlisted /api + 256KB
public body cap; rate buckets oauth-callback/health/outbound-comms/
default-post, limiter map hard cap, IPv6 /64 bucket identity;
Twilio emulator-only bypass (NODE_ENV=test removed); estimate URL
canonical href emitted; dispatch email stored URLs https+escaped;
storage uploader grant requires current project/thread membership,
comms PM member-only, sensitive folder case-fold, deactivated
scratch closed; firestore settings duplicate block removed +
orgReadOk, timesheet approved freeze (GC status-only un-approve),
status enum, userId nonempty, owner PM assigned-only.

# Wave38 — documents 500 / bids overwrite / OAuth / Twilio replay / settings
Documents: proven 500 was invoice queries in Documents chain requiring
undeclared composites (financials projectId+type+createdAt, type+createdAt);
orderBy removed + in-memory sort, 3 indexes declared (incl documents
projectId+visibleToClient), GET /api/documents org-filtered.
Bids: token viewed-flip transaction fresh-row only; storage bids/** sub
create-only (no overwrite/delete), GC/admin update/delete; terminal
(awarded/closed/cancelled) requests reject submit/manual 409, resubmit
supersedes prior bid in-tx, awarded prior aborts; PM bid pricing fields
locked in firestore.rules.
OAuth: QBO+Google token/scope/realm/email validation before write,
browser-bind nonce cookie + hash in state, admin rechecked at callback,
error path consumes state, config/env validated at start, env+org bound
in state and stamped on connection, include_granted_scopes dropped,
calendar scope narrowed to calendar.events, expired-refresh QBO and
scopeless Google no longer read connected, realmId URL-encoded.
Twilio: canonical origin + exact-path signature (cross-route replay and
forwarded-host spoofing fail), AccountSid + single-string params,
atomic claim dedupe on both SMS routes (shared sms:{sid}) and all four
voice endpoints, deterministic message/expense/task/event/notification
ids, send-usage increment wired, call log create-only, gather live-call
gate. Claim-store failure: SMS/callbacks 503 for Twilio retry, live
voice transfers.
Settings: known-ID + field allowlist (affectedKeys on update so legacy
extra keys don't block saves), reads narrowed to consumers (google
GC/admin only, sub companyInfo only, client/designer/pending/none read
nothing), descriptionTemplates pinned to shared, default agreement GET
gated staff/sub. Client writers merge/sanitize to match.
Local: functions 71 suites/1049 tests, client unit 37/365, root+functions
tsc clean, vite build OK. Emulator rules/storage: CI is proof (no Java
locally). Honest ~93% unchanged; all holds intact (tenancy enforcement,
Builder 2, Stripe/money, Nicole pilot, backup, password rotation).
Open policy: declined/expired/due-date resubmit semantics; cross-org
singleton settings + OAuth connections remain Builder-2 gates; Twilio
status webhooks absent (verify console before adding).

# Finish-buildable continuation — Dec 20, 2026 (base `931aef8`, PR #187 merged)

Honest ~93% unchanged. Holds unchanged: no prod backfill/enforcement,
Builder 2 isolation (separate agent), public signup/invite, Stripe
keys/money, Nicole pilot, legal final, backup PITR execution, password
rotation, device audit, pricing/name. Fresh audit (TODO/501/dead-link/
dead-API/mass-assignment/rules-vs-query) found no dead client `/api`
calls (180 literals, all routed); the buildable gaps below were real.

## Gaps closed

1. **Sub invoice submitted — nobody was told, retries double-booked.**
   `sub_invoice_submitted` catalog trigger existed since Dispatch 6 but
   the submit route never fired it. Now fires best-effort after commit
   to a new `admin_gc` audience (amount is financial; PM excluded per
   D-001 — same fix applied to client-fired `invoice_received`, which
   also carried amount to the project PM). Financials bill + AP mirror
   now share a deterministic id (sub+project+invoice-number hash) with
   `create()`: retry/double-submit is a 409, and the same invoice
   number on a different project no longer collides in AP. Note:
   pre-existing portal bills used random ids, so a retry of one of
   those can still duplicate once.
2. **Payment records were body-spread into Firestore.**
   `POST /api/invoices/:id/payments` and `POST/PUT/DELETE
   /api/client-payments` accepted any fields (negative/non-numeric
   amount, forged createdBy, `type` flip on update, delete/edit of any
   financials doc by id, link-PO to a nonexistent/other-project PO).
   New pure allowlist validator (`paymentRecordValidation.ts`):
   positive cent-rounded amount, ISO date, method enum, capped strings;
   routes add type guards (invoice/bill vs client-payment), PO
   existence + same-project check, server-stamped recorder, and
   `recordedAt` as ISO string (serverTimestamp sentinel inside
   arrayUnion is rejected by Firestore — appends always failed). Records
   only — no money moves.
3. **Client payments orphaned by parseInt(projectId).** Firestore ids
   are strings; `ClientPaymentsTab` and `ProjectBudget→BudgetTab`
   parseInt'ed them to NaN, so payments saved with `projectId: null`
   (and `.toString()` on it could crash the tab). String ids end to
   end (BudgetTab/LiveBudgetDashboard props, zod schema, filters);
   server normalizes legacy numeric ids and rejects NaN/null.
4. **Calendar token refresh always failed + wiped connection fields.**
   `getServerCalendarToken` persisted via `set({calendar:{...}},
   {merge:true})` — merge is top-level, so email/scope/orgId/
   connectedByUid were replaced, and `expiresAt` was a plain object
   with a `toMillis` function Firestore rejects, so refresh threw and
   returned null. Now dot-path `update()` with a real `Timestamp`.
5. **`/notifications` route missing; activity feed query denied.**
   ProjectActivityFeed's "All notifications" button navigated to a
   route that fell through to the catch-all, and its projectId-only
   notifications query violates own-read rules, so the feed always
   rendered empty. Feed now queries own uid + filters project
   client-side; new `/notifications` page (own inbox, ?projectId=
   filter, mark read/all, same-app-only link guard, honest load-error
   state) wired for staff/designer/sub/client roles.

## Suites run locally (direct binaries, no npx)

Functions 74 suites / 1068 tests passed (incl. new
paymentRecordValidation 10, submitInvoiceRoute 5, calendarService 3);
client unit 38 / 370 (incl. notificationsPage 5); root + functions
`tsc --noEmit` clean; vite build ok; unreachable-client 611/0;
tenant-inventory --strict exit 0. Emulator rules suites unchanged
(no rules edits) — CI is proof.

## Remaining buildable / deferred (honest)

- `POST /api/projects/:id/schedule/generate` honest 501, no client
  caller — real generator is a product call (template seeding exists
  client-side); not faked.
- Signoff notifications still in-app `notify()` only (no catalog
  `task_signoff_*` kinds exist); adding kinds + prefs is a deliberate
  notification-design step, not a TODO flip.
- Voice gather project resolution (`project: null`, phase 2) — needs
  SMS-route resolution parity design; transfer fallback is honest.
- Designer gallery/schedule global views, style-quiz renderings,
  sales-pitch video slot: honest empty states / content-gated.
- Dep prune candidates are tooling config-referenced (eslint/prettier/
  husky/playwright); no blind prune.
- Tyler-gated/held unchanged (see header).
