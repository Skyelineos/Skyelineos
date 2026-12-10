# Project Manager — project isolation plan

**Status:** Gateway shipped. Full subcollection isolation NOT yet shipped (needs
the Firestore rules emulator to validate safely). Bids + bidRequests PM scoping
landed in SKY-003 round 8 on branch `fix/sky-003-quick-wins` (unmerged; rules
proven by reading only — CI must run the emulator suites before merge). This doc
is the durable plan.

## Goal
A `projectManager` should only be able to see/touch the jobs they're assigned to
(`projects/{id}.assignedUserIds` contains their uid). Admin + GC see everything.

## What's shipped (safe, no emulator needed)
1. **Client query scoping** — `useOptimizedProjects` filters the projects
   listener by `assignedUserIds array-contains <uid>` for a PM. (PR: PM role work.)
2. **Project-document gateway** — `firestore.rules` on `projects/{projectId}`:
   - `read`: `isGCOnly() || pmInList(resource.data) || client/designer/sub clauses`
   - `create`: `isGCOnly()` (PMs can't create projects — D-001)
   - `update`: `isGCOnly() || pmInList(resource.data)`
   - `pmInList(projectData)` helper: PM ∧ uid ∈ assignedUserIds.

   Because the app loads the project document before rendering any project
   screen, an unassigned PM can't open or edit a project they're not on. This
   closes the **UI-level** leak.
3. **Bids + bidRequests PM scoping (SKY-003 round 8, branch
   `fix/sky-003-quick-wins`, NOT yet merged — rules proven by reading only,
   emulator suites have never run anywhere; CI must run them before merge).**
   - New `pmAssignedTo(pid)` helper: PM ∧ project doc exists ∧ uid ∈
     `assignedUserIds` (missing doc or missing field fails closed).
   - `bids` read: `isGCOnly()` + (PM ∧ `pmAssignedTo(project)`); subs still
     read only their own bids. `bids` delete: `isGCOnly()` — a PM who needs
     a bid removed asks the GC/admin (a PM can no longer delete an awarded
     bid). `bids` update, PM disjunct: now requires `pmAssignedTo` alongside
     the round-7 F1 lock list + finite-amount bound.
   - `bidRequests` read: email branch requires `email_verified == true`;
     designer branch requires `isOnProjectFs(projectId)` (assigned projects
     only); PMs read only assigned projects (`pmAssignedTo`); GC/admin keep
     full access via `isGCOnly()`. The old DUPLICATE `bidRequests` match
     block (`allow read: if isGC() || isDesigner()`) is REMOVED — rules
     union across match blocks, so its unscoped designer read would have
     bypassed the scoping. Short-circuit order keeps sub collectionGroup
     queries `get()`-free (subs hit the invited branch before any
     `get()`-bearing branch is evaluated).
   - Award API (`POST /api/bids/award`): a PM may request an award ONLY on
     a project whose `assignedUserIds` lists them, checked against the
     BID's own projectId, never the caller's claim; missing doc fails
     closed with 403 and no queue row. GC/admin award on any project.
     Sub/designer/client have no award authority (STAFF_ROLES gate).
   - Award vendor-row provenance: the invitation check's uid arm no longer
     trusts a vendor row's `linkedUserId` outright when the row also names
     a contact — the contact must prove the uid (trusted `linkedVia`, or
     the resolved sub's verified Auth email matching the contact email).
   - **`/clients` PM scoping is NOT done — data-model blocker.** Client
     docs carry only an optional `linkedJobId` (set only when a project is
     created alongside the client) and `contactId`; there is no reliable
     project linkage on the client doc, and rules cannot reverse-lookup
     projects by client. The required data change is a denormalized
     project linkage on client docs (e.g. `projectIds[]` maintained at
     project creation/link time), after which PM reads can be scoped to
     docs whose projects intersect their assigned projects. PM `/clients`
     reads must not be denied outright in the meantime (would break PM
     workflows for most clients); the award API scoping above is the
     money control.
     HARD GATE (Claude round-8 verification — deferrable, not optional):
     fix this BEFORE the first PM account is created or onboarded, and
     BEFORE any commercial deployment where PMs sit outside Tyler's
     company. Concrete next step: (a) denormalize `projectIds[]` onto
     client docs, maintained at project creation/link time
     (`CreateProjectModal`, `NewClientModal`, and any project-link
     path); (b) a backfill migration deriving each client's projects
     from the projects collection; (c) rules — PM read allowed only
     where an assigned project intersects the client's `projectIds[]`;
     (d) emulator tests with two PMs and two clients. PRE-MERGE MANUAL
     CHECK: confirm no PM-role account exists in production (the
     verification could not check live Firebase; check the Firebase
     console user list before merging).
   - Same `isGC()` delete pattern also exists on three design collections
     (`styleComparisons`, `styleInspiration`, `selectionRecommendations`)
     — out of scope for the bid round, noted here.

## Why the rest is hard (the blocker)
The role predicates are interlocked:

```
isStaff()    = isGC()                              // admin | gc | projectManager
isDesigner() = (role == 'designer') || isStaff()   // ⟸ PM admitted here
isSub()      = (role == 'sub')      || isStaff()   // ⟸ PM admitted here
```

Almost every project SUBcollection rule (`rooms`, `selections`, `rfis`, `draws`,
`budgetItems`, `takeoffs`, `lumberTakeoffs`, `walkthroughs`, `schedules`,
`channels`, `moveInBinder`, `bidPackages`) grants access via `isGC()` **and/or**
`isDesigner()`/`isSub()`. So a PM is admitted through multiple doors. Swapping
just `isGC()` for a scoped predicate does nothing — the PM still enters via the
`isDesigner()`/`isSub()` fallback.

There is also a class of **top-level, projectId-keyed** collections (`tasks`,
`bids`, `estimates`, `documents`, `changeOrders`, `purchaseOrders`, `invoices`,
`financials`, `siteLogs`) read by unfiltered list queries on company-wide pages
(e.g. `/tasks`). Scoping those for a PM requires the *client* queries to add a
`projectId` constraint first, or the listens will be rejected outright.

## The refactor (do with the emulator)
1. **Add scoped predicates** (projectId in path):
   ```
   isAssignedPM(pid)        = isProjectManager() && uid ∈ get(projects/pid).assignedUserIds
   isProjectScopedStaff(pid)= isGCOnly() || isAssignedPM(pid)
   ```
2. **Remove the PM backdoor** from the shared fallbacks for project rules. Two
   viable shapes:
   - (a) Keep `isDesigner()/isSub()` for real designers/subs only
     (`isStaff()` → `isGCOnly()`), and in every project subcollection rule add
     `isProjectScopedStaff(projectId)` so an assigned PM keeps access. Touches
     ~30 rules. **Recommended.**
   - (b) Introduce `isDesignerOnly()`/`isSubOnly()` (no staff fallback) and use
     those in project rules, leaving `isDesigner()/isSub()` as-is elsewhere.
3. **Top-level projectId-keyed collections:** decide per collection whether a PM
   sees company-wide (current) or only-assigned. If only-assigned, the rule needs
   `isProjectScopedStaff(resource.data.projectId)` AND the client list queries on
   `/tasks`, `/bids`, etc. must add a `projectId in [...assigned]` / per-project
   constraint, or page through assigned projects. This is the largest piece.
4. **collectionGroup caution:** `bidRequests` is queried as a collectionGroup by
   the sub portal. Rules that run `get()` inside a collectionGroup query can
   silently reject docs (see the existing comment on that rule). Round 8 added
   a `get()`-bearing PM branch to the `bidRequests` read rule anyway, relying
   on short-circuit order: subs hit the invited branch (no `get()`) before any
   `get()`-bearing branch is evaluated, so their collectionGroup query stays
   `get()`-free. **This reasoning is unproven — the emulator must run the sub
   portal's collectionGroup query against the new rule before merge.** Do NOT
   add a `get()`-based PM check to `bidPackages` without the same test.
5. **Test matrix (emulator, `@firebase/rules-unit-testing`):** for each
   collection × {admin, gc, assignedPM, unassignedPM, designer, sub, client},
   assert read/create/update/delete allow/deny. Especially assert an
   *unassigned* PM is denied on every project subcollection.
6. **Deploy order:** ship client query constraints first, then rules, then smoke
   test a PM login against an assigned and an unassigned project.

## Residual risk while only the gateway is shipped
A PM cannot reach unassigned projects through the app, but a determined PM with
direct Firestore access could still read some unassigned-project *subcollection*
docs via the `isDesigner()/isSub()` fallback. Acceptable for a trusted internal
hire; close it with the refactor above when there's emulator time.
