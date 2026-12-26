# SkyelineOS isolation fixes — branch `fix/sky-003-quick-wins`

> Requested at `/tmp/isolation-summary.md`; written here because writing to `/tmp` was refused (outside this session's working directory).

## Status

Uncommitted and **not tested locally**. This session was not allowed to run `tsc`, `jest`, `java` (the emulators need it), or the Firebase rules validator.

Nothing was committed, pushed, merged or deployed. No prod data was touched, so Chris Brown's PM account is unaffected however its data looks.

**CI must be green before merge:**
- `npm run check`
- the functions build and jest (`functions/src/__tests__/isolationRoutes.test.ts`)
- `test:role-normalize`
- `test:isolation-rules`
- `test:bids-rules` (must stay 120/120)
- `test:session-cutoff`
- `test:bids-security`

All of these are wired into `.github/workflows/listener-lifecycle.yml`.

## Verified findings (checked against current branch code)

| # | Finding | State before this round |
|---|---------|-------------------------|
| P0-1 | `/clients` read: any PM could read every client. The self-access branches had no role check | Partly fixed. Round 7 narrowed it from `isSignedIn`, but PMs still had global access |
| P0-2 | PMs were unscoped on tasks, draws, rfis, rooms, bidPackages, schedules, siteLogs, changeOrders, documents, safetyForms, permits, projectTasks and the design subcollections. `isDesigner()`/`isSub()` fell back to `isGC()`, which includes PM | Open. **Already fixed:** the `projects/{id}` doc read (pmInList) and bids/bidRequests (round 8) |
| P0-2b | `schedules/{projectId}` read was `isSignedIn()`. siteLogs and locationEvents create was `isSignedIn()`. rfis, bidPackages and permits were readable by any sub | Open |
| P0-3 | `/api/contacts/project/:projectId` returned the whole contacts collection. No client code calls it | Open |
| P0-4 | `requireFinance` let PMs in unscoped. Expense and draw GETs were open to subs and designers. The CO decision PATCH let a sub or designer approve a CO and raise `contractAmount`. A missing `co.projectId` skipped the mismatch check (found during verification) | Open |
| P0-5 | Storage problems: `bids/` was open to any project member. `projects/` writes were open to any staff role, including unscoped PMs. The legacy `site-logs`, `bills`, `subTakeoffs`, `communications` and `content` siblings were open to any signed-in user. The `clientIds` uid check could never match because the array holds contact ids | Open |
| P1 | `useRoleAccess` lowercased the role and then matched `'projectManager'`, so every PM became `client`. `RoleGuard` and the server `normalizeRole` were already correct | Open |

## Fixes by file

### Role normalization (P1)
- **`shared/roleNormalize.ts`** (new): `canonicalRole()` is the single normalizer. Unknown roles never map to staff. Also exports `isStaffRole` and `isGcOnlyRole`.
- **`client/src/lib/roleUi.ts`** (new): `toUiRole()` converts a role for the UI.
  - `useRoleAccess` and `RoleGuard` both use it.
  - `roleRedirects` uses `canonicalRole`.

### Client-side project scoping
- **`client/src/lib/projectScope.ts`** and **`client/src/hooks/useProjectScope.ts`** (new):
  - Map each role to a project scope.
  - `listenScoped` / `getScopedDocs` keep a single listener for admin and GC, so the SKY-004 lifecycle invariant holds.
  - For PMs and designers they open one `projectId ==` listener per assigned project and merge the results.
- **Converted to scoped queries:**
  - Pages: Tasks, Schedule, GlobalScheduleCalendar, SiteLog, ChangeOrders, Safety, GlobalDocuments.
  - Dashboard: SignoffQueueCard, and the schedule and urgent cards in FastDashboardCards.
  - Feeds: GCTodayFeed (tasks), DesignerTodayFeed (tasks).
- **`ProjectOverview.tsx`**: if the clients read is denied, it falls back to the new `GET /api/projects/:id/client-summary` (name, email and phone only).
- **Upload helpers** now set `customMetadata.uploaderUid`: uploadComplianceDoc, submitSubInvoice, and TakeoffStudio (sub path).

### `firestore.rules`
- **New helpers:** `isProjectScopedStaff(pid)` (= `isGCOnly()` or a PM assigned to the project), `projectAssigned`, `isAssignedDesigner`, `isAssignedSub`, `isAssignedMember`, `clientOwnsProjectId`, `parentTask`, `siteLogDoc`, `isDesignerOnly`.
- **PM backdoor removed:** `isDesigner()` and `isSub()` now fall back to `isGCOnly()`.
- **clients:** GC/admin only, plus a client-role user's own doc (matched by linkedUserId or verified email). PMs, designers and subs get no access.
- **Scoped collections:** a PM must be assigned to the project; a designer, sub or client must belong to it.
  - Top-level: tasks, signoffEvents, pendingSubAssignments, projectTasks, documents, both changeOrders rules, safetyForms, locationEvents, permits, purchaseOrders, siteLogs and their entries, schedules, designSelections.
  - Every `projects/{id}/*` subcollection: rooms, selections, moodBoards, designDecisions, designFiles, style*, selectionRecommendations, schedules, channels and messages, rfis, expenses, draws, budgetItems, takeoffs, lumberTakeoffs, bidPackages, addenda, walkthroughs, moveInBinder.
- **Cross-project moves:** a PM or designer cannot move a doc to another project. GC still can.
- **Session cutoff:** `auth_time > 1796582400` in `isSignedIn()` is untouched.
- **Edit hygiene:** every edit was made with the full match block in view. Brace and paren balance checked with grep: parens 1500/1500, braces 282/282.

### `storage.rules`
- **`projects/{pid}/{folder}/**`:** staff reads are scoped to assigned projects. Assigned designers, subs and clients can read non-sensitive folders, and uploaders can re-read their own files. Writes are limited per role:
  - designer: takeoffs, rfis, channels
  - sub: rfis, channels, compliance, sub-invoices
  - client: recommendationPhotos, channels
- **`bids/{pid}/{subId}/**`:** scoped staff, or a sub whose uid equals `subId`. The call-site path shape was checked first.
- **`site-logs/{pid}/**`:** scoped staff or the project's client. The legacy sibling was removed.
- **`bills/**` and `content/**`:** GC only.
- **`subTakeoffs/**`:** GC or the uploader. Uploader metadata is required on create.
- **`communications/{threadId}/**`:** staff or thread members.
- **Limits and checks:** each path makes at most 2 cross-service document reads. Balance: parens 181/181, braces 84/84.

### Server
- **`functions/src/middleware/rbac.ts`:**
  - `requireFinance` is now admin/GC only.
  - New `requireProjectFinance` (admin/GC/PM), always chained after `requireProjectAccess`.
  - New `requireProjectFinanceRead` (admin/GC/client).
- **`expenseRoutes.ts` and `drawRoutes.ts`:**
  - Expense capture and PATCH use the project-scoped PM gate.
  - The GET routes deny subs and designers.
  - Reconcile, submit and mark-paid are GC only.
- **`functions/src/index.ts`:**
  - `/api/contacts/project/:id` returns only the project's members and contacts, with minimal fields (logic in the new `functions/src/contacts/projectContacts.ts`).
  - New client-summary endpoint.
  - CO GET is limited to admin/GC/PM/client.
  - CO decision is limited to admin/GC/client.
  - The CO projectId mismatch check now denies when the CO has no projectId.
- **`package.json`:** added the `test:isolation-rules` and `test:role-normalize` scripts.
- **`listener-lifecycle.yml`:** added both test steps and the new paths.

## Tests added (written, NOT run here)

- **`client/src/__tests__/isolationRules.test.tsx`** (emulator; Firestore and Storage):
  - Identities: Admin, GC, PM-A, PM-B, Client A (plus B), Designer-A, Sub-A (plus B). Projects: A and B.
  - About 19 `it` blocks with roughly 120 allow/deny assertions.
  - Session cutoff: a GC token issued before the cutoff is denied.
  - PM scoping: PM-A is allowed on project A and denied on B across tasks, draws, rfis, rooms, bidPackages, siteLogs, changeOrders, schedules, documents, safetyForms, permits and projectTasks.
  - The clients access matrix.
  - Client, designer and sub cross-project denials.
  - Storage matrix: bids, plans, bid-submissions, bills, communications, site-logs.
- **`client/src/lib/__tests__/roleNormalize.test.tsx`:**
  - A table of about 16 role aliases.
  - A check that unknown roles are never staff.
  - A `toUiRole` regression test for the PM bug.
  - About 13 cases checking the client and server normalizers agree.
  - `scopeModeForRole`.
- **`functions/src/__tests__/isolationRoutes.test.ts`** (8 tests): finance gates by role, server PM aliases, and which contacts `projectContacts` includes and excludes plus its minimal field set.
- **Existing bid-rules suite:** I checked the clients, invoices and designer/PM sections by reading them, and expect 120/120. That is **unconfirmed until CI runs**.

## Affected UI paths to re-test

- **As a PM:**
  - Pages: /tasks, /schedule, /global-schedule, /site-log, /change-orders, /safety, /documents.
  - Dashboard cards and the ProjectOverview client card.
  - DrawSchedulePanel and QuickExpenseCapture.
- **As a designer:** DesignerTodayFeed.
- **Client portal:** approving and declining a CO (still allowed).
- **As a sub:** compliance upload and sub-invoice upload.
- **Intended PM regressions:** these are now denied for PMs:
  - /sales
  - the clients picker in CreateProjectModal and AddressAutocomplete
  - global finance actions: reconcile, draw submit and mark-paid

## Residuals (not fixed this round)

1. The `communications`, `actionItems` and `decisions` Firestore rules still use `isGC()`, so PMs are unscoped there.
2. The contacts directory and the `/api/contacts` list are still open to all staff, PMs included.
3. The `inspiration` and style-library top-level collections are unchanged; they hold shared reference data.
4. Storage `isStaff()` still leaves PMs unscoped on `communications/**` and global asset paths. The `selections/`, `designer-files/`, `documents/` and `ap-invoices/` paths were already denied before this round.
5. The `BidFollowUpCard` collectionGroup query on `bidRequests` is unscoped for PMs. Rules deny it, so the card shows empty or an error.
6. Server routes that read an arbitrary `storagePath` through the admin SDK need their own audit.
7. A PM can no longer create a task without a project. Creating it with a projectId is fine.
8. These queries still run unfiltered, so PMs get denied and the cards show empty or an error:
   - FastDashboardCards: the projects card (`projects` ordered by name) and `invoices` (limit 100).
   - GCTodayFeed: the `financials`, `clients` and `projects` listeners.
   - The Tasks page's users and projects list.

   Fix: route them through `listenScoped`/`useScopedProjectList`, or hide those cards for PMs.
9. `SubBidSubmissionForm`: if a sub has no linked uid and its upload path is keyed by email or contact id, the `bids/{pid}/{subId}` uid check denies the upload.
10. `rbac.normalizeRole` and `shared/roleNormalize` disagree on `homeowner` and `pending_team`. The parity test pins only the cases they share. Moving the server onto the shared module is a follow-up.
11. The status in `docs/pm-project-isolation-plan.md` has not been updated.

> Residuals 1–3 above are revisited in **P0 round 2 → Residuals** below; that section supersedes them.

---

# P0 round 2

## Status

- **P0-1 to P0-5** are committed as `c18d4e5` (round 2a) and `3a21a5a` (round 2b).
- **P1** is edited in the working tree but **not committed, not run and not deployed**. This session could not run `jest`, `node --test`, `tsc` or the emulators, so every test below is written but unconfirmed.
- **CI must be green before merge.** Everything in the round 1 list above, plus:
  - `npm run test:verify-indexes`
  - `node --test scripts/migrate-bid-ownership.test.mjs`
  - `npm run test:bids-security`, which now also picks up `functions/src/compliance/__tests__/uploadRoute.test.ts`

## What was fixed

### P0-1 — PM privilege escalation on project membership (`c18d4e5`)
- `PATCH /api/projects/:id` no longer spreads the request body wholesale. A PM may change only allowlisted operational fields (`PM_PROJECT_UPDATE_FIELDS`, which mirrors the `projects` update rule).
- Membership changes are GC/admin only: `assignedUserIds`, client links, and designer approval.

### P0-2 — Route rows filtered like the matching read rules (`c18d4e5`)
- `/api/tasks`, `/api/documents`, the purchase-order lists, selections and `financials` routes now filter rows by role, using the same predicates as the Firestore read rule for each collection.
- `financials` is admin/GC only.

### P0-3 — Purchase-order sign IDOR (`c18d4e5`)
- `requireProjectAccess` now has a purchase-order-keyed variant. It resolves the project from the purchase order itself, not from a caller-supplied id.

### P0-4 — Global routes scoped; dashboard revenue gate (`3a21a5a`)
- Estimates, tasks, documents, contact PATCH and the dashboard revenue aggregate were open to any staff role. They are now admin/GC, or a PM on assigned projects only.
- Roles come from the users doc, not the token.
- Bodies are no longer spread wholesale.
- Contact and client names are no longer written to Cloud Logging.

### P0-5 — `storagePath` guard (`3a21a5a`)
- These routes used to read any path the caller supplied, through the Admin SDK: analyze-bill, bid analysis, and estimate import/extract.
- They now pass through the shared storage path guard in `functions/src/middleware/projectScope.ts`.

### P1 — this round (working tree)

**1. `storage.rules`**
- **Session cutoff:** `isSignedIn()` now carries the same session cutoff as `firestore.rules` (`request.auth.token.auth_time > 1796582400`).
  - It applies to every signed-in branch, including `users/{uid}`.
  - Public-read asset paths (`styleQuiz`, `styleLibrary`, `public`, `branding`, `salesPitch`) are unaffected.
  - Remove both cutoffs together.
- **uploaderUid binding:** a new `uploaderUidBound()` is ANDed into every write rule.
  - Any write that carries `customMetadata.uploaderUid` must set it to `request.auth.uid`.
  - Deletes, and writes without the key, pass unchanged.
  - This closes spoofing, for example a sub stamping another user's uid to hand them read access via `isUploader()`, or to fake who uploaded a compliance doc.
  - Paths covered: `users/**`, `projects/**`, `bids/**`, `site-logs/**`, `bills/**`, `subTakeoffs/**` (create was already bound; update is now bound too), `content/**`, `communications/**`, and the staff-write asset paths.
- **Writers checked:** the only client writers are `uploadComplianceDoc`, `submitSubInvoice` and `TakeoffStudio`. All three already stamp `user.uid` (or `subUserId`, which the Firestore create rule pins to `auth.uid`), so none of them break.

**2. `functions/src/compliance/uploadRoute.ts` (`POST /api/compliance/upload`)**
- Before recording compliance or setting the D-016 award-gate flags, the route now does four things:
  - **Exact path shape:** `storagePath` must be exactly `projects/{projectId}/compliance/{subContactId}/{type}-{ts}.{ext}`. No `..`, `//`, `\`, extra segments, or `/` inside the ids.
  - **URL match:** `fileUrl` must be an https download URL whose `/o/` segment is this exact encoded path.
  - **Object check:** it reads the real object with the Admin SDK (`bucket().file(path).getMetadata()`):
    - a missing object returns 404;
    - an object whose `customMetadata.uploaderUid` isn't the caller returns 403;
    - a size that differs from `sizeBytes`, an object over 10 MB, or a disallowed content type returns 400.
  - **Stored values:** it records Storage's real `size` and `contentType`, not the client's claims.
- New pure helpers: `isValidCompliancePath`, `checkComplianceObject`, `fileUrlMatchesPath`. They are unit-tested in `functions/src/compliance/__tests__/uploadRoute.test.ts`.

**3. Residual PM-global Firestore collections** (see Residuals for the ones left alone)
- New helper `staffWriteScoped(pid)`: the same as `isGC()` for admin/GC. A PM passes only when the doc has no `projectId`, or names a project they are assigned to.
- **`actionItems`:** create and update use `staffWriteScoped`, checked on both the old and the new `projectId`.
- **`decisions`:** the same for create and update.
- **`projectReviews`:** approve/share updates use `staffWriteScoped`.
- **`timesheets`:**
  - Read is GC/admin, or a PM assigned to the timesheet's project, or the owner (`userId == uid`).
  - Create and update use `staffWriteScoped`, or the existing owner branch.
  - Why this is safe: the unfiltered team-view query in `Timesheet.tsx` only runs for admin/GC (`isAdminOrGc`), and a PM's own-entries query (`userId ==`) is proven by the owner branch.
- **Unchanged:** sub, client and designer branches. No portal read was touched.
- Emulator tests are in `client/src/__tests__/isolationRules.test.tsx` under "P1 residual collections".

**4. Migration marker** (`scripts/migrate-bid-ownership.mjs`)
- `system/bidMigration` used to be stamped on every `--apply` run, even with flagged items left (exit code 1). The deploy gate checked only `schemaVersion`.
- The marker is now built by `buildMigrationMarker()`:
  - `status: 'complete'` and `complete: true` only when `flagged == 0`;
  - otherwise `status: 'flagged'` and `complete: false`, plus the count.
- `.github/workflows/deploy-on-push.yml` now fails closed unless `flagged` is present and equal to 0, and `status` (when present) is `'complete'`. Legacy markers without `status` are judged on `flagged` alone.
- Tests are in `scripts/migrate-bid-ownership.test.mjs` (round 14 describe).

**5. Index readiness** (`scripts/verify-firestore-indexes.mjs`)
- Lists the live composite indexes through the Firestore Admin REST API (read-only, using ADC).
- Checks that every index in `firestore.indexes.json` exists and is `READY`.
- Exit codes: 0 means all ready, 1 means missing or still building, 2 means a usage or auth error.

How to run it:
```bash
gcloud auth application-default login   # once per machine (or GOOGLE_APPLICATION_CREDENTIALS)
npm run verify:indexes                   # = node scripts/verify-firestore-indexes.mjs --project skyelineos
node scripts/verify-firestore-indexes.mjs --project <staging-id>
# offline / CI without creds: save the REST list response, then compare
#   GET https://firestore.googleapis.com/v1/projects/<id>/databases/(default)/collectionGroups/-/indexes
node scripts/verify-firestore-indexes.mjs --project <id> --from-file live-indexes.json
npm run test:verify-indexes              # unit tests for the comparison logic
```
- If it reports `MISSING` or `NOT READY`, run `firebase deploy --only firestore:indexes --project <id>`, wait until the run reports READY, then deploy the rules and code that depend on those indexes.
- Note that `npm run deploy:rules` deploys **rules only**, not indexes.
- Run it before every rules deploy in this series: a query whose index is missing fails with `FAILED_PRECONDITION`, which looks exactly like a permissions break in the UI.

## Breakage flags / TODOs

- **TODO — sessions:** Storage cutoff — any Storage session older than the cutoff (a token issued before 2026-12-06 18:40 UTC) now gets denied on every signed-in path. Firestore has done this since Dec 6, so in practice everyone has already re-authenticated.
- **TODO — compliance uploads:**
  - **Wrong bucket:** the route checks the *default* bucket (`admin.storage().bucket()`). If the client app ever uploads to a different bucket, every registration will 404.
  - **Uploads before the metadata change:** compliance objects uploaded before the `uploaderUid` client change can't be re-registered. They have no metadata, so the route returns 403. New uploads are fine.
- **TODO — PM writes:**
  - A PM can still *see* action items, decisions and pending reviews on unassigned projects, because reads are residual.
  - But they can no longer tick them done, edit them or approve them. The Comm Center checkbox (`CommDigest`, `ThreadToolsBar`) and `PendingReviewsCard` will show a permission error for those rows.
  - This is intended. Hide the controls for rows that are out of scope.
- **TODO — deploys:** Deploy gate — if the production `system/bidMigration` was stamped by a run that had flagged items, **every deploy-on-push is now blocked** until the flagged items are reconciled and a clean `--apply` run rewrites the marker. This is intended: do not hand-write the marker. Check the current value first (Firebase Console → `system/bidMigration.flagged`).
- **Pre-existing bugs, found and not fixed (out of P1 scope):**
  - `decisions` client read compares `request.auth.uid` against `projects.clientIds`, which holds **contact** ids, so homeowners almost never match.
  - `ClientDecisions.tsx` `addDoc('decisions')`, run as a client, is denied (create is staff-only).
  - Fix both with `clientOwnsProjectId()` after product sign-off.
- **Pre-existing bug, found and not fixed:** `timesheets` create's owner branch reads `resource.data`, which is null on create, so a non-staff user can't create their own timesheet. This is unchanged.

## Residuals (left staff-global for PMs, with the reason)

| Collection | Why it wasn't scoped |
|---|---|
| `communications` (read/write) | The staff inbox runs an **unfiltered** `orderBy(lastMessageAt)` query (`lib/communications/firestore.ts:151`), so a projectId-scoped read would deny the whole inbox for PMs. Threads are keyed by `subjectRef.{type,id}`, not `projectId`, and lead/client threads have no project. Storage `communications/**` follows the same model. |
| `actionItems`, `decisions` (**read**) | Queried by `sourceThreadId` and by `clientId` (`listen*ForThread`, `listen*ForSubject` client), which a projectId rule can't prove. Writes are now scoped (P1). |
| `projectReviews` (**read**) | `PendingReviewsCard` lists by `status == 'pending'` only. Updates are scoped (P1). |
| `contacts` | This is the company directory (subs, vendors, employees) with no `projectId`. The project-scoped API `/api/contacts/project/:id` was fixed in round 1. |
| `lots` | Pre-project land inventory with no `projectId`. TODO: the comment says "GC/admin only" but the rule is `isGC()` (includes PM). Decide whether to switch it to `isGCOnly()`; that is a product call, not a scoping one. |
| `inspiration`, `styleReactions`, `styleProfiles` | Pre-project lead data keyed by client uid / contact id with no `projectId`. Designer read is also global, because designers review leads before assignment. |
| `clientActivity` | Keyed by portal user `uid` with no `projectId`. It is read per user by staff (`fetchClientActivity`). |
| `commsLog` | No `projectId` on the write path, and `CommsLog.tsx` runs an unfiltered `orderBy(loggedAt)` list. |

> **P0 round 3 supersedes this table** for `communications`, `actionItems`, `decisions`, `projectReviews`, `clientActivity`, `commsLog`, `lots` and the `/api/contacts` API. See below.

---

# P0 round 3

## Status

- **Edited in the working tree only.** Not committed, not run, not deployed. This session could not run `tsc`, `jest` or the emulators, so every test below is written but unconfirmed.
- **CI must be green before merge.** Everything in rounds 1–2, plus:
  - `functions/src/__tests__/p0Round3Routes.test.ts` (picked up by `npm run test:bids-security`)
  - the new "P0 round 3" block in `client/src/__tests__/isolationRules.test.tsx` (`npm run test:isolation-rules`)
- **Session cutoff:** `auth_time > 1796582400` is unchanged in both `firestore.rules` and `storage.rules`. `storage.rules` was not edited this round. Bracket balance after the edits: `firestore.rules` parens 1613/1613, braces 288/288.
- **Deploy order:** deploy functions + hosting **before or together with** the rules. Once the rules land, a PM can only see projects through the new API paths. An old SPA still reading `projects/{id}` directly has every PM breakage listed below, with no fallback.

## What changed, per blocker

### Blocker 1 — PM project reads are field-restricted
- **`firestore.rules` `projects/{projectId}` read:** `pmInList(resource.data)` removed. A PM can no longer `get` or list project root docs directly. Rules cannot field-filter a read, and the root doc holds financials, client contact info and membership/designer internals.
  - Unchanged: admin/GC, the owning client, and assigned designers/subs.
  - Project **subcollections** are unaffected: their rules `get()` the project doc, which is not subject to the read rule.
  - The PM **update** allowlist is unchanged, since updates do not need read access.
- **New `functions/src/projects/projectDto.ts`:**
  - `PM_PROJECT_READ_FIELDS` is an **allowlist**: `PM_PROJECT_UPDATE_FIELDS` plus read-only operational fields (`clientName`, `phase`, lot/size fields, cover image, completion/move-in dates, archive flags, `createdAt`).
  - `sanitizeProjectForRole()` returns the allowlisted copy for `projectManager` (any alias) and the unchanged doc for every other role.
- **API paths now sanitized for PMs:** `GET /api/projects`, `GET /api/projects/:id`, `GET /api/dashboard` (`recentProjects`) and `GET /api/search` (project hits).
- **`GET /api/projects/:projectId/client-summary`:** `email`/`phone` now go to admin/GC only. A PM gets the name, with email and phone as `''`. **This changes round 1, which deliberately gave PMs all three.** It follows the "PM cannot retrieve client contact info" acceptance criterion.
- **Frontend (minimal, to keep round-1 pages working):**
  - `lib/projectScope.fetchAssignedProjectIds` (now takes a role) and `hooks/useScopedProjectList` resolve a PM's projects through `GET /api/projects` (new `fetchPmProjectsViaApi`) instead of querying `projects`. Designers still use the Firestore query.
  - So the round-1 scoped pages keep working for PMs: Tasks, Schedule, GlobalScheduleCalendar, SiteLog, ChangeOrders, Safety, GlobalDocuments, and the scoped dashboard cards.
  - `BidCompareTool`'s project picker now uses `useScopedProjectList`. It was an unfiltered `getDocs(projects)`, which already failed for PMs.

### Blocker 2 — Global comms for PMs
- **`staffWriteScoped(pid)`** is now `isGCOnly() || pmAssignedTo(pid)`. A PM with a null, empty or missing projectId is denied, because `pmAssignedTo` requires a non-empty string.
- **`communications/{threadId}`:**
  - New helpers:
    - `commProjectId(t)`: the explicit `projectId`, else `subjectRef.id` when `subjectRef.type == 'project'`, else `''`.
    - `commStaff(t)`: `isGCOnly() || pmAssignedTo(commProjectId(t))`.
  - Read, create and update use `commStaff` where they used `isGC()`. Update checks both the old and new doc, so a PM cannot move a thread.
  - `commMember` now **excludes PMs**, so an unscoped (lead/client) thread stays GC/admin-only even when a PM is listed in `memberUids`.
  - Portal members (client/designer/sub) keep their exact previous access.
- **`communications/{id}/messages`:** read and create use `commStaff || commMember`. Update/delete use `commStaff`, or the author when the author is not a PM.
- **`communications/{id}/extractions`:** read and update use `commStaff`.
- **`actionItems`, `decisions`, `projectReviews`:**
  - Read uses `isProjectScopedStaff(resource.data.get('projectId',''))`.
  - The existing client branches (decisions `client-visible`, projectReviews `clientUid`) are untouched.
  - Writes go through the fixed `staffWriteScoped`.
- **`clientActivity`:** read uses `isProjectScopedStaff(projectId)`. Events carry no `projectId` today, so in practice reads are GC/admin-only. Self-create is unchanged.
- **`commsLog`:** read, create, update (old and new doc) and delete use `isProjectScopedStaff(projectId)`.
- **`lots`:** every operation is `isGCOnly()`.
- Storage `communications/**` was **not** changed (see residuals).

### Blocker 3 — Bid-comparison Storage reads (`functions/src/bids/analyzeBidsRoute.ts`)
- Both routes now **require `projectId`**. New `authorizeBidCompare()`:
  - admin/GC: the project must exist (404 if not).
  - PM: must be assigned to it (`isPmAssignedToProject`, the shared helper).
  - Everyone else: 403.
- **Every path** must pass `bidComparePathAllowed()`:
  - It must be a plain relative name: no traversal, absolute path, URL, backslash, `//` or `%xx` encoding.
  - It must be exactly one file inside the named project:
    - **bid:** `projects/{pid}/bid-compare/<f>`, `projects/{pid}/bid-submissions/<f>`, `bids/{pid}/<subId>/<f>`
    - **plan:** `projects/{pid}/bid-compare/<f>`, `projects/{pid}/plans/<f>`
  - These folders come from the real writers: `lib/bidCompare/uploadBidAttachment.ts`, `lib/bidSubmissions/uploadBidAttachment.ts`, `SubBidSubmissionForm`, and the setup-wizard `Step5Plans`.
- **One bad path rejects the whole request**, including paths beyond `MAX_PLAN_FILES`. This is checked before any Storage read or Anthropic call.
- GC/admin are path-restricted to the request's project too.
- The response shape is unchanged. The staff gate now uses `normalizeRole` (alias-tolerant).
- **Frontend:** `BidCompareTool` sends `projectId` on both calls.

### Blocker 4 — Instagram publish (`functions/src/social/instagramRoutes.ts`, moved out of `index.ts`)
- **Every** `/api/instagram/*` route (account, publish-photo/reel/carousel, recent-media, insights) is now `requireGcOnly`. They were auth-only.
- **Social directory = `content/`**, the existing Content Studio media tree. It is GC/admin-only in `storage.rules` and already the GC branch of `/api/content/analyze-media`. No new prefix was invented, and no client code calls these routes today.
- **Path checks:** `checkSocialMediaPath()` uses the shared `normalizeStoragePath`, rejects `%xx`, and requires the `content/` prefix.
- **Object checks:** `verifySocialObject()` confirms the object **exists**. Its stored `contentType` must be:
  - `image/jpeg|png` for a photo or carousel item;
  - `video/mp4|quicktime` for a reel.

  This runs **before** any URL is signed or anything is sent to Meta.
- A carousel with any bad item is rejected as a whole.
- Small hardening: `insights/:mediaId` must be alphanumeric/underscore, and the `recent-media` `limit` is clamped to 1–100.
- Response shapes are unchanged.

### Blocker 5 — Contacts (`functions/src/contacts/contactScope.ts`, `contactRoutes.ts`)
- **`GET /api/contacts`** (moved out of `index.ts`):
  - admin/GC: the full normalized directory, unchanged, including the empty-install placeholder.
  - PM: only contacts tied to assigned projects. Built from round 1's `loadProjectContacts` (targeted reads) and the `PROJECT_CONTACT_FIELDS` allowlist DTO.
  - client/designer/sub: still 403.
- **`GET /api/search`:**
  - Contact hits come from `searchContactsForCaller`, with the same split. It no longer scans the whole `contacts` collection for PMs.
  - Client/designer/sub were already 403 (`requireStaff`).
- **`POST /api/contacts/list-unclaimed-subs`:**
  - admin/GC: the bulk list, unchanged.
  - Everyone else must send `body.email`, and it must equal their **verified** token email (case-insensitive).
    - Missing email: 400.
    - Mismatched or unverified email: 403.
  - The response holds only unlinked sub-type contacts with exactly that email, stripped to `UNCLAIMED_SUB_FIELDS`.
  - `ClaimContactDialog` now sends the signed-in email.

## Tests added (written, NOT run)

### `functions/src/__tests__/p0Round3Routes.test.ts`
The extracted route modules are registered on a fake Express app and driven through their real handler chains, against a fake Firestore, a fake Storage bucket and a fake `fetch`.

Identities: admin, gc, pmA, pmB (alias `project_manager`), clientA, designerA, subA, and anon.

- **Blocker 1:**
  - The allowlist contains no restricted field, and unknown fields are dropped.
  - The `/api/projects` and `/:id` composition is checked per identity.
  - Wiring is pinned for `/api/projects`, `/:id`, dashboard, search and client-summary.
  - Rules parity: no `pmInList` in the projects read rule, and the cutoff is present.
- **Blocker 3:**
  - extract for eight identities
  - a missing or malformed projectId
  - cross-project paths, for PM and GC
  - 14 traversal, encoded and foreign-folder paths
  - legitimate bid sources
  - a GC naming an unknown project (404)
  - analyze with a mixed array, for PM and GC
  - a bad path past `MAX_PLAN_FILES`
  - plan-only folders, and non-array plans
- **Blocker 4:**
  - eight identities on publish-photo, checking that nothing is signed or fetched on a deny
  - every IG route is GC-only
  - foreign prefixes
  - traversal and encoded paths
  - a missing object
  - a wrong content type for photo and for reel
  - a mixed carousel, which signs nothing
  - prefix pinning, and the `index.ts` wiring
- **Blocker 5:**
  - GC gets the full directory.
  - PM-A and PM-B are scoped, and their rows carry DTO keys only.
  - client/designer/sub get 403; anon gets 401.
  - Search leakage is checked for PM and the portal roles.
  - list-unclaimed-subs:
    - the exact-match minimal DTO
    - no bulk listing for any non-GC role
    - a mismatched or unverified email is refused
    - GC bulk listing is unchanged

### `client/src/__tests__/isolationRules.test.tsx` — "P0 round 3" (emulator)
- **Project root:** PM direct read and list are denied. GC, client, designer and sub reads are unchanged. A PM keeps subcollection reads and the update allowlist.
- **Comm threads, messages and extractions:**
  - PM read, write and create are scoped.
  - The member backdoor is closed for PMs.
  - A PM cannot move a thread.
  - Portal member access is preserved.
  - The unfiltered PM inbox is denied.
- **actionItems, decisions and projectReviews:** reads and writes are scoped, unscoped docs are GC-only, and a scoped `projectId ==` query passes.
- **Also covered:** clientActivity, commsLog, lots, and the cutoff on the new branches.

**Changed existing assertions (intended flips)** in "P1 residual collections" — these are now `assertFails`:
- a PM creating or updating an unscoped `actionItems` doc;
- a PM reading `decisions/decB` (projB).

## Frontend breakage risks (PM role; NOT fixed this round — flagged follow-up)
Rules are not filters. Each item below reads `projects/{id}`, or runs an unscoped comms query, directly. Once the rules deploy, **a PM is denied**; admin, GC, client, designer and sub are unaffected.

- **Project root reads:**
  - Pages:
    - `ProjectOverview`, `Schedule` (project header), `Tasks` (project list), `Timesheet`, `Reports`, `Messages`
    - `ProjectDesigner`, `ProjectTakeoff` and `LumberTakeoff` (project name/fields)
    - the Projects list, via `hooks/useOptimizedProjects`
  - Components:
    - `layout/ProjectSidebar`, `projects/ProjectProgressView`, `StageTrackerByProjectId`, `WorkingEditProjectForm` (load)
    - `schedule/ScheduleSignoffBanner`, `PublishScheduleButton`
    - `site-log/NewLogDialog`, `messaging/ProjectChat`, `today/GCTodayFeed`
    - dashboard cards: `FastDashboardCards`, `MissingTasksAlertCard`, `ScheduleSlipAlarmCard`, `UnsignedSchedulesCard`
  - Libs: `buildLocation`, `ssot/bidSet`, `schedule/publishSchedule`, `progressUtils`, `taskDefaults`, `projectDefaults`, `projectBudgetMode`.
  - **Recommended fix:** a `useProject(id)` hook that uses `getDoc` for admin/GC, client, designer and sub, and `GET /api/projects/:id` for PMs. Then convert these call sites.
  - **Writes are unaffected** (the PM update allowlist still applies), except code that reads before writing in a transaction.
- **ProjectOverview client card:** for PMs, the round-1 fallback (`/client-summary`) now returns the name only.
- **Comm Center for PMs:**
  - `lib/communications/firestore.ts` runs an unfiltered `orderBy(lastMessageAt)` inbox query, which is denied as a whole.
  - The `listen*ForThread` / `listen*ForSubject` queries on actionItems and decisions (by `sourceThreadId` / `clientId`) are denied.
  - As a result, `CommDigest` and `ThreadToolsBar` are empty or show an error.
  - **Fix:** query project threads per assigned project (`subjectRef.type == 'project'`, `subjectRef.id == pid`), and add `projectId ==` to the thread-scoped listeners.
- **`PendingReviewsCard`** (filters on `status == 'pending'` only) is denied for PMs. Fix: query `projectId ==` per assigned project, or hide the card for PMs.
- **`CommsLog.tsx`:** its unfiltered `orderBy(loggedAt)` is denied for PMs, and PM writes without a `projectId` are denied.
- **`PortalActivityPanel` / `lib/clientActivity.fetchClientActivity`:** empty or an error for PMs. clientActivity reads are GC/admin only now.
- **Lots** (`ImportCenter` lots import, any lots screen): a PM is denied. This is intended.
- **Sub claim dialog (`ClaimContactDialog`):**
  - A sub now sees only the unlinked contact(s) matching their own verified email.
  - The "GC entered me under a different email" self-claim browse no longer works. That case now goes through staff (`AdminLinkQueue` / Contacts UI), or a direct `/api/contacts/claim` with a known `contactId` (still queued for review).
- **PM Contacts page / pickers using `GET /api/contacts`:** a PM now sees only assigned-project contacts, with directory fields.
- **BidCompareTool:** if the user switches the project picker after uploading, analyze returns 403, because the earlier uploads belong to the old project. They must re-upload.

## Residual TODOs (not fixed this round, with the reason)
1. **The `contacts` Firestore read rule is still `isGC()`, so PMs are company-wide there.**
   - About 40 client files read `contacts` directly as staff: bid send modals, sub pickers, the Contacts page, project setup. Narrowing the rule now would break PM bidding wholesale.
   - The API is fixed, but **a PM can still read the directory directly**. Blocker 5's direct-Firestore half stays open.
   - Fix: move PM screens to `/api/contacts` (now scoped), then make the contacts read rule `isGCOnly()` plus the verified-email self-read.
2. **Storage `communications/{threadId}/**` still admits any staff role, so PMs are unscoped there.**
   - Scoping a PM needs the thread doc *and* its project doc. With `users/{uid}` that is 3 cross-service reads, over the 2-read budget the round-1 storage rules hold to.
   - Options: stamp `projectId` and `assignedUserIds` onto the thread doc (server-side), or deny PMs and serve attachments through an API.
3. **PM frontend migration** off direct `projects/{id}` reads (list above). Until it lands, those PM screens degrade.
4. **Project-shaped data in other API routes was not audited this round** (for example `daily-workflow` and the digest routes may embed project fields). Sweep every `db.collection('projects')` read in `functions/src` that responds to a PM.
5. **`clientActivity` has no `projectId`**, so PMs never see portal engagement, even on assigned projects. Stamp `projectId` on write if PMs need it.
6. **Pre-existing and unchanged** (see round 2):
   - The `decisions` client branch compares `auth.uid` against `clientIds`, which hold contact ids.
   - `ClientDecisions` create is denied for clients.

---

# P0 round 4 (ChatGPT round-3 HOLD blockers A–E + commProjectId)

## Status

- **Edited in the working tree only.** Nothing was committed, run or deployed, and no production data was touched. This session ran no shell, `tsc`, `jest` or emulator. Every test below is written but not yet run.
- **CI must be green before merge.** Everything in rounds 1–3, plus:
  - `functions/src/__tests__/p0Round4Routes.test.ts` (run by `npm run test:bids-security`)
  - the new "P0 round 4" block in `client/src/__tests__/isolationRules.test.tsx` (`npm run test:isolation-rules`)
  - the existing `functions/src/auth/__tests__/postSignupLinkRoute.test.ts`, which must stay green (the route changed; see Blocker A)
- **Session cutoff:** `auth_time > 1796582400` is unchanged in `firestore.rules` and `storage.rules`. `storage.rules` was not edited this round. A source assertion in the new route tests pins the cutoff, and the emulator block has pre-cutoff denials for the new branches.
- **Deploy order:** functions + hosting → rules → revoke pending invites (see the token invalidation plan below and `DEPLOY.md`).

## Blocker A: `portalInvites` was publicly enumerable

**Problem.** The rule was `allow read: if true`. Anyone, anonymous included, could list the collection and read every token and invitee email. A token is the invitation capability: it lets the holder register and link to the invitee's contact before verifying their email.

**Fix.**
- **`firestore.rules` `portalInvites`:**
  - Read is now `isGCOnly()`.
  - Create, update and delete stay `isGC()`.
  - The invitee self-update branch (flip your own invite to `used`) is **removed**.
- **New `functions/src/auth/portalInviteResolveRoute.ts`, `POST /api/portal-invites/resolve`:**
  - It is public and registered before the `/api` gate.
  - The token must pass a charset/length check (`/^[A-Za-z0-9_-]{16,128}$/`), or the route returns 404 without reading Firestore.
  - Lookup is an exact token match through the Admin SDK, never a list.
  - The invite must be `pending` and unexpired. A missing or unparseable expiry fails closed (`isInviteExpired`).
  - It returns **only** `{ email, firstName, phone, role }`. Never the doc id, token, contactId or invitedBy.
  - Not found, used, revoked, expired or malformed all return **the same** generic 404 body, so the route can't be used to probe token state.
  - A best-effort in-memory throttle allows 30 requests per 10 minutes per IP and returns 429 above that.
- **`client/src/pages/SignIn.tsx`:**
  - The `?invite=` prefill now calls the resolve endpoint instead of `getDocs(portalInvites where token ==)`.
  - The client-side `setDoc(portalInvites/{id}, {status:'used'})` was removed.
  - Consumption is server-only.
- **`functions/src/auth/postSignupLinkRoute.ts`:**
  - The invite path already consumed the invite inside its redemption transaction.
  - The **early-return** paths (`already_linked`, verified `email_match`) now also consume a presented invite, through a new `consumePresentedInvite`.
  - It is transactional and best-effort, and only consumes when the invite is pending, the token matches, and the invite's email equals the caller's email.
  - Without this, removing the client update would have left those tokens pending.
- **`PortalActivityPanel`** (GC UI) keeps its direct read, which GC/admin are allowed.

**Token invalidation plan (REQUIRED at deploy; not run by this session).**
- Treat every invite that was `pending` while the public-read rule was live as **compromised**. Fixing the rule does not undo earlier harvesting: a harvested token still redeems through `post-signup-link`.
- New script `scripts/revoke-pending-portal-invites.mjs`:
  - **Dry run by default.** `--apply` writes, and prod also requires `--confirm-prod`.
  - For each pending invite it sets `status:'revoked'`, **deletes `token`**, and stamps `revokedAt` and `revokedReason`.
  - It prints a reissue list (inviteId, contactId, role, channel, masked email). It never prints tokens.
- Order:
  1. Deploy functions + hosting.
  2. Deploy rules.
  3. Run the script with `--apply --confirm-prod`.
  4. Staff reissue fresh invites from the app (new token, 30-day expiry).

  This is written into `DEPLOY.md`. Revoking **after** the rule change closes the window where a token could be harvested and then used.
- **Do NOT run `--apply` against prod from an agent session.**

**Tests.**
- Route tests:
  - A valid token returns exactly the four prefill fields.
  - Used, revoked, expired, no-expiry, unknown and malformed tokens (13 cases, including non-strings and an object) all get the identical 404 body.
  - Resolving never mutates the store.
  - `invitePrefill` fails closed.
  - Throttle 429.
  - Wiring: the route is registered before the `/api` gate.
  - Rules-source parity: no `if true` and no `request.auth.token.email` in the block.
  - `SignIn.tsx` no longer touches `portalInvites` directly.
- Emulator tests:
  - Anonymous `get`, `list` and a `where(token ==)` query are denied.
  - Client, sub (including the invitee), designer and PM `get`/`list`/query are denied.
  - GC and admin can read.
  - The invitee self-update is denied.
  - A client create is denied.
  - GC create and update are allowed.

## Blocker B: `POST /api/contacts/list-mine`

**Problem.** It matched on email even when the email was unverified, returned contacts linked to **another** user, and returned full contact docs.

**Fix.** The handler moved to `contacts/contactRoutes.ts`, with the logic in `contactScope.listMineForCaller`:
- A match on `linkedUserId == uid` is always included.
- Email and `additionalEmails` matches count **only** when `req.user.email_verified === true`.
- A contact linked to a different uid is never returned, even on an exact verified-email match.
- Rows use the DTO `MINE_CONTACT_FIELDS`: `id, name, company, email, role, type, trade, trades`, plus a derived `linkedToYou`. No notes, taxId, phone, pricing or `linkedUserId`.
- The inline `index.ts` handler was removed.

No client code calls this route today, so nothing in the UI changes.

**Tests:**
- Unverified email: only the linked match comes back.
- Verified email: own linked contact, plus unlinked email and `additionalEmails` matches.
- A contact linked to another uid is excluded.
- The DTO allowlist holds on every row.
- Anon gets 401.
- Wiring: the inline handler is gone.

## Blocker C: selection approve, and client change-order create

**Problems.**
- `POST /api/projects/:p/selections/:s/approve` let any project member approve, including a PM, sub or designer.
- It trusted `body.approvedBy`.
- It created the change order with `.add()` before updating the selection, as separate writes, so a double click or a race created duplicate COs.
- Separately, the Firestore `changeOrders` create rule was `isGCOnly() || isClient()`: any homeowner could create any CO, on any project, with any fields.

**Fix.**
- **New `functions/src/projects/selectionApproveRoute.ts`:**
  - Access: `requireRole('admin','gc','client')`, then `requireProjectAccess`. The client must own the project (`clientOwnsProject`). PM, sub, designer and other clients get 403.
  - Approver identity comes from auth: `approvedBy` is the uid, and `approvedByName`, `approvedByEmail` and `approvedByRole` come from the token and profile. CO `initiatedBy` is the same uid. Body identity fields are ignored.
  - **One transaction**:
    - Re-approving the **same** option is idempotent. It returns the existing state (`alreadyApproved: true`) with no write.
    - Approving a **different** option on an approved selection returns 409; staff must reset it first.
    - Otherwise it writes the selection and, when over allowance, a CO at the deterministic id `sel-<projectId>-<selectionId>-<optionId>`. The CO doc is read inside the transaction and reused if it already exists.
    - Concurrent approves therefore produce exactly one CO.
- **`client-portal/SelectionsTab.tsx`:**
  - Now uses `authFetch`. The old plain `fetch` sent no bearer token, so the `/api` gate always returned 401; client approval in this tab never worked.
  - It no longer sends `approvedBy`.
- **`firestore.rules` `changeOrders` create.** The one live client writer is `SelectionsBoard.tsx:74`, the overage CO, so the client branch is now exactly that shape:
  - `clientOwnsProjectId(projectId)`;
  - a `keys().hasOnly([...])` allowlist of what SelectionsBoard writes;
  - `status == 'pending'`;
  - `amount` is a number from 0 to 10,000,000;
  - a non-empty `sourceSelectionId`;
  - `createdAt`, if present, `== request.time`.

  Staff create (`isGCOnly()`) is unchanged.

**Tests:**
- Route tests:
  - PM-A, PM-B, sub, designer and the other client get 403; anon gets 401. No CO and no write.
  - Owning client succeeds, and the spoofed `approvedBy`/`initiatedBy` never reach the docs.
  - GC and admin succeed, recorded as themselves.
  - A double approve creates one CO.
  - **Three concurrent approves (client + GC) create exactly one CO.**
  - A different option returns 409.
  - 400/404 edge cases.
  - Wiring.
- Emulator tests:
  - Owning-client create succeeds.
  - Other project, other client, empty projectId and a missing project are denied.
  - Spoofed `status:'approved'`, `decidedBy`, `approvedAt`, `totalAmount`, a negative, string or oversized amount, an empty or missing `sourceSelectionId`, and a non-server `createdAt` are all denied.
  - Sub, designer and PM are denied; GC is unchanged.

## Blocker D: daily workflow, digest and materials containment

**Problem.** In `tasks/dailyWorkflowRoute.ts`:
- `GET /api/projects/:id/daily-workflow` was open to any project member, including client, sub and designer. Its response includes sub names and **phones**, escalation text and materials.
- `GET /api/daily-digest` was `requireStaff`, so any PM got every active project.
- `PATCH /api/project-tasks/:taskId`, `GET …/recommend-sub` and `POST /api/material-orders/:id/{order,delivered,delayed}` were `requireStaff` with **no project check**, since they are keyed by doc id.
- `GET /api/projects/:id/materials` was open to any member and returned full `material_orders` docs.

**Fix: containment.** All eight routes are now `requireGcOnly`. The two project-keyed ones keep `requireProjectAccess` after it. `GET /:id/tasks` (role-filtered in round 2) and `POST generate-tasks` (staff + project) are unchanged.

**Tests:** for every route, PM-A, PM-B, client, designer and sub get 403 and anon gets 401, with no store mutation. GC and admin pass every gate. The tasks and generate-tasks routes are pinned as unchanged.

**Frontend breakage (intended until these routes are properly scoped):**
- `components/workflow/DailyWorkflowCard.tsx` (calls `/api/projects/:id/daily-workflow`): for **every non-GC role, PM included**, the card shows its error state.
  - **Follow-up:** hide the card for non-GC roles, or build a PM-scoped DTO without sub phones.
- `pages/DailyDigest.tsx` (calls `/api/daily-digest`): **PMs** get 403.
  - **Follow-up:** a digest built from `accessibleProjectIds`, or hide the page for PMs.
- No client code calls `project-tasks` PATCH, `recommend-sub`, `material-orders/*` or `/materials`. `useTaskMutations` only invalidates a query key.

## Blocker E: sensitive logging

**Fixes.**
- **`POST /api/contacts` (contact create)** logged `req.headers`, which includes the caller's **bearer ID token**, plus the full request body and the full doc before save. It moved to `contacts/contactRoutes.ts`, `registerContactCreateRoute`. Logs now carry only the new doc id and type. Validation, role→type mapping and the response are unchanged, except that a 500 no longer returns `details: error.message`.
- **`/qbo/oauth/callback` (`index.ts`)** logged the first and last 3 characters of `QBO_CLIENT_SECRET`, and the first and last 5 of the client id. It now logs lengths only.
- **Sweep.** I searched `functions/src` for console lines that log `req.headers`, `headers.authorization`, `req.body`, `JSON.stringify(req.body`, `idToken`, `token` or `*secret*.slice(`:
  - Nothing else matched on a single line.
  - `bidTokenEndpoint` already passes tokens through `redactToken`.

**Tests:**
- Contact create runs with spied `console.*`. On the success path and both 400 paths, no log contains the bearer token, cookie, email, phone, notes or name.
- The route stays staff-only.
- Wiring: the inline handler is gone.
- A **source sweep** fails CI if any single-line `console.*` call in `functions/src` (tests excluded) matches the patterns above.

## `commProjectId`: `projectId` and `subjectRef.id` must agree

**Problem.** `commProjectId(t)` preferred the explicit `projectId` and ignored `subjectRef`. A thread with `projectId: A` and `subjectRef: {type:'project', id: B}` was therefore treated as project A.

**Fix.**
- When both are present and disagree, `commProjectId` returns `''` (unscoped), which means GC/admin only and **neither** PM.
- A present but non-string `projectId` is also unscoped.
- New helpers `commPidField` and `commRefPid`.
- This applies everywhere `commStaff` is used: thread read/create/update, messages and extractions.
- The round-3 `r3Field` thread (`projectId` A, `subjectRef` of type `client`) is unaffected.

**Tests (emulator):**
- Matching thread: PM-A can read the thread and its messages and can post; PM-B is denied.
- Mismatched thread: both PMs are denied on read, message read, message create and update; GC is allowed.
- Non-string `projectId`: GC only.
- A PM cannot create a mismatched thread, and cannot turn a matching thread into a mismatched one.

## Residuals (not fixed this round)

1. **Contact create still spreads the request body.** A PM can set `linkedUserId` / `linkedVia` on a **new** contact; round 2b's `changedProtectedContactFields` covers PATCH only.
   - Fix: strip or deny the protected fields on create for non-GC callers.
   - Not in the blocker list, so not changed here.
2. **`SelectionsBoard.tsx` writes the overage CO directly (`addDoc`).** The rule now pins its project, shape and status, but that path is **not idempotent**: a double click there can still create two COs. It also can't prove the amount equals the real overage, because rules can't read the option math.
   - Fix: move SelectionsBoard to the server approve endpoint, then deny client CO create entirely.
3. The CO `initiatedBy` / `clientId` fields on the client path are not bound to the caller. SelectionsBoard passes a contact id, so it can't be pinned to `auth.uid`. These fields are display and audit only; no server path trusts them.
4. **The resolve throttle is per-instance, in-memory and best-effort.** The real protection is token entropy (~88 bits from the client generator) plus the exact-match lookup.
   - Fix: a Firestore- or Redis-backed limiter, if abuse shows up.
5. **Daily workflow and materials are contained, not scoped.** PMs lose the daily-workflow card and digest until a scoped DTO lands (see the Blocker D breakage list).
6. **The logging sweep only checks single lines.** Multi-line console calls are not caught. These error-response logs remain and contain no request secrets:
   - SendGrid `err.response.body`
   - the QBO token-exchange error text, which is also echoed to the browser by the OAuth callback
   - `aiInbox`/`paymentLink` `e.body`
7. **PMs:** they can still **create** portal invites (`isGC()`) but can no longer **read** them. `PortalActivityPanel` invite status was already empty for PMs since round 3, through `clientActivity`.

## Frontend breakage summary (this round)

| Surface | Who | Effect |
|---|---|---|
| `DailyWorkflowCard` | every non-GC role (PM, client, sub, designer) | 403 error state. Hide or scope (follow-up) |
| `DailyDigest` page | PM | 403. Hide or scope (follow-up) |
| `PortalActivityPanel` invite status | PM | denied (was already degraded) |
| SignIn `?invite=` | invitee | now resolves through the server; behavior unchanged |
| `SelectionsTab` approve | owning client | **now works** (was always 401). PM/sub/designer get 403 by design |
| `SelectionsBoard` overage CO | owning client | unchanged shape still allowed. Any other shape or project is denied |

---

# P0 round 5 (ChatGPT round-4 HOLD — blocker C, active-portal bypass)

Round 4 built a correct server approve route, but the ACTIVE portal
(`SkyelineClientPortal` → `SelectionsBoard`) never called it: it updated
the selection and `addDoc`'d the overage CO directly, and the CO decision
endpoint would approve any pending CO on the project — so a homeowner
could fabricate a CO at any amount and self-approve it into
`contractAmount`.

**Fix.**
- `SelectionsBoard` and `ClientDecisions` approve via
  `POST /api/projects/:p/selections/:s/approve` (authenticated). The route
  now supports the board's **items** shape as well as options, prices the
  overage from the stored selection, enforces `locked`, requires
  `clientApprovalStatus == 'Checking w/ Client'` for clients, and stamps
  the CO `origin: 'server'`.
- `firestore.rules`: direct client `changeOrders` create **denied**
  (GC/admin only); direct client selection updates restricted by `diff()`
  to preference / needs-more-time fields (no approval, allowance, lock,
  items, or lifecycle beyond `Client-Reviewing`).
- CO routes extracted to `projects/changeOrderRoutes.ts`: create stamps
  `origin: 'gc'` + `createdBy` (spoofed origin/decidedBy stripped);
  decision is **origin-gated** for clients (`gc`/`server` only — legacy
  no-origin COs fail closed for homeowners, GC/admin can still decide),
  `decidedBy` from auth, transitions validated (pending → approved/
  declined; replay idempotent, no double contract bump; flips → 409).
- `ChangeOrdersTab` decision call is now authenticated (`authFetch`) and
  sends no `decidedBy`. Staff CO create in `ChangeOrders.tsx` stamps
  `origin: 'gc'` (direct create is `isGCOnly()` in rules).
- `DEPLOY.md` launch sequence reconciled with the workflow's fixed order
  (indexes → functions → Firestore rules → Storage → hosting), plus the
  legacy-CO reissue note.

**Tests.** `functions/src/__tests__/p0Round5Routes.test.ts` (15): items
portal flow priced server-side, double/concurrent approve = one CO,
locked 403, not-awaiting 409, fabricated $10M CO approval 403 with
contract unchanged, GC CO approved exactly once with forged `decidedBy`
ignored, cross-project denied, create stamping, portal/rules source
sweeps. Emulator rules block updated: client CO create denied in every
shape; selection allowance/lock/approval direct writes denied,
preference/needs-more-time still allowed.

### Round 6 — ChatGPT P1s: fail-closed selection state + GC CO decisions

- `selectionApproveRoute`: client approval FAILS CLOSED — items shape
  requires `clientApprovalStatus` exactly `'Checking w/ Client'`; legacy
  options shape (field absent/null) requires `status == 'pending_approval'`.
  Missing/null/unexpected state → 409 (previously missing/null failed open).
- GC `ChangeOrders.tsx` approve/reject/void no longer `updateDoc` directly:
  all three call `PATCH /api/projects/:p/change-orders/:co/decision`
  (canonical `approved`/`declined`/`voided`; legacy `rejected` display-only).
  Endpoint: void is GC/admin-only, `pending → voided` has no contract
  effect, `approved → voided` decrements `contractAmount` exactly once
  (replay idempotent), audit `decidedBy/Name/Role/At` + `previousStatus`
  from auth. `firestore.rules` forbids direct updates to
  status/amount/totalAmount/projectId/origin/decided*/sourceSelectionId
  even for GC/admin — the endpoint is the only decision path.
- Tests: round-6 block in `p0Round5Routes.test.ts` (missing/null/unexpected
  409 + no write, legacy approvable, GC approval exactly-once incl.
  concurrent, canonical decline, client void 403, void-approved reversal
  exactly once, source sweeps) + emulator rules test (GC direct
  status/amount/origin update denied, title edit allowed).

### Round 7 — pre-production CO integrity (ChatGPT pass: audit + staging)

- **Legacy options approval requires `optionId`.** A legacy options
  selection (`pending_approval`, no `clientApprovalStatus`, or options
  present with no items) approved without `optionId` used to fall
  through to the items total (usually 0) and approve with no overage
  CO. Now 400 before any write, for client and GC alike.
- **`contractAmountApplied` marker.** Server/GC CO creates start
  `false` (spoofed values stripped in the API; direct Firestore creates
  may not claim `true` or a `sourceSelectionId`, direct updates may not
  touch the marker — rules-enforced). A new approval sets it `true` in
  the same transaction that bumps `contractAmount`. Voiding an approved
  CO subtracts only when the marker is exactly `true` (then flips it
  `false`); explicit `false` voids with no subtraction; a missing or
  non-boolean marker on an approved CO is legacy-ambiguous → **409,
  manual reconciliation, zero writes**. A `true` marker on a
  pending/declining CO also fails closed (409).
- **Void returns the selection to GC review.** Voiding an approved
  selection-overage CO, in the same transaction, sets its selection to
  `clientApprovalStatus: 'Checking w/ Builder'`, `status:
  'pending_approval'`, unlinks `changeOrderId`, zeroes
  `approvedOverage`, and flips approved items back to `proposed`.
  Re-approval after GC sends it back mints a fresh revision-suffixed CO
  (`…-r2`) instead of re-pointing at the voided one. Voiding a pending
  CO does not reset the selection. Selection approval state on CO
  approval is now written in the decision transaction (was post-hoc).
- Tests: round-7 block in `p0Round5Routes.test.ts` (legacy no-optionId
  400 + snapshot unchanged, marker true on approval, void
  true/false/missing marker paths, selection GC-review reset +
  re-approval revision CO, pending void no reset) + emulator rules
  assertions (direct marker update/create spoof denied).
