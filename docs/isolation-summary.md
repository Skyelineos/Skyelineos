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
