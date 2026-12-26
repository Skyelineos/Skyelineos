# Select + Schedule core (Slice D, branch feat/select-schedule)

## Selections designer basics
- Canonical pipeline on `projects/{id}/selections`: `pipelineStatus`
  proposed → approved → ordered → delivered → installed
  (`client/src/lib/selections/pipeline.ts`). Legacy `designStatus` is a
  mirror; `delivered` mirrors as `ordered` there.
- Fields: `vendor`, `sku`, `manufacturer`, `unitPrice`, `quantity`,
  `leadTimeDays`, `selectedAmount` (line total), room boards group by
  `roomId`, else legacy room name, else General / Unassigned — nothing
  disappears.
- Approval versioning: every approval appends an immutable snapshot to
  `approvalHistory` and bumps `approvalVersion`. Client approval goes
  through `POST /api/projects/:p/selections/:s/approve` (server stamps the
  audit; direct client writes stay denied). Staff/designer curation uses
  the same transition logic client-side.
- **Approval != purchase authorization.** Approval sets
  `purchaseAuthorization: 'not_authorized'`. Only staff (admin/gc/PM) can
  authorize purchase (separate button), and `ordered` is refused until
  then. Firestore rules also bar designers from setting `'authorized'`.
- Print/PDF snapshot: per-room printable HTML (browser Save-as-PDF) with
  approval version + purchase-authorization state per item; unknown prices
  print as unknown, never $0.

## Materio bridge (CSV, review queue)
- No Materio API: export CSV from Materio, import in the room's Selections
  tab ("Materio CSV"). Parse + match are local
  (`client/src/lib/designer/materioCsv.ts`); **nothing writes until a human
  checks rows and clicks import**.
- Header aliases are flexible (Item/Product/Name, Room/Area, Vendor/Supplier,
  SKU/Model, Price/Unit Price, Qty, Lead Time, …). Unmapped columns are
  reported, not guessed.
- Matching: exact SKU → update spec fields only; same room+category+name →
  possible match (unchecked by default); duplicate in file / row errors →
  unchecked. Creates land `proposed` + `Pending Options` (not sent to the
  client) regardless of any status claimed in the file.

## Schedule unification + sub capacity
- `/global-schedule` computes everything from real `tasks` under the
  caller's project scope (`client/src/lib/schedule/crossJob.ts`): jobs with
  tasks, open/overdue/due-this-week, per-job table, calendar.
- Unknowns are explicit: open tasks with no date, no project, or no
  assignee are counted and labeled, never given invented dates.
- Sub/assignee load: assigned jobs, open/overdue/due-≤14d tasks, undated
  tasks, cross-job overlap pairs, Unassigned bucket. **Crew capacity is not
  tracked anywhere in the app yet**, so capacity/headroom shows as unknown;
  `assigneeCapacity` accepts a real capacity map when that data exists.

## Client portal simplification
- Sign-out in the portal header (hard redirect to /sign-in).
- "Needs you" badge (header + Decisions tab) counts live pending client
  actions: selections awaiting approval (sent ones only) + pending design
  decisions. Zero pending = no badge.
- Staff Documents tool hidden from clients (nav + direct URL + sidebar);
  admin impersonation preview also hides it. Non-impersonating admin/gc/PM
  keep access.
- One "Design" nav entry; Studio / Room boards / Selections switch inside
  it. Legacy `/client-portal/design-review` and `/selections` links still
  resolve and highlight Design.

## Real vs stub
- Real: pipeline + audit + purchase gate (logic, UI, rules, server approve
  stamp), room grouping, print snapshot, Materio CSV parse/match/review/
  write-on-approve, cross-job + load from live tasks, portal nav/badge/
  sign-out.
- Stub/unknown by design: Materio API sync (CSV only), crew capacity
  numbers (no source data), client "request change" in room boards routes
  to Discussion instead of a fake reject write.
