---
name: skyelineos
description: Baseline context for any work in the SkyelineOS repo (Skyeline Homes construction-management app). Covers what the app is, how each role should feel, exact design tokens, architecture, decisions D-001 to D-016, deliberate "traps" not to fix, and Tyler's standing workflow rules (nothing pushes, merges, or deploys without his yes). Load before touching code, rules, roles, bids, pricing, or deploys.
---

# SkyelineOS — repo baseline

Read order still applies: `CLAUDE.md` → `PROJECT_OVERVIEW.md` → `SESSION_NOTES.md` → `docs/decisions.md`.
**`docs/decisions.md` wins every conflict** (its own precedence list: decisions → domain design docs → CLAUDE/OVERVIEW/SESSION_NOTES → CHECKPOINT → anything else). `CHECKPOINT.md` is a stale July 2026 snapshot — ignore unless clearly relevant.

Source: SkyelineOS baseline brief (2026-12-08). File:line references below were re-checked against `origin/main @3ce9abc` on 2026-12-09; re-verify before relying on a line number.

---

## 0. Workflow rules (non-negotiable)

1. **NOTHING pushes, merges, or deploys without Tyler's yes on the exact change.** Push-to-`main` auto-deploys (`.github/workflows/deploy-on-push.yml`) — **a push to main IS a deploy.**
2. **Separate branch per task.** Never stack unrelated work; never work on a stale/merged branch. `git fetch origin` and branch from `origin/main`.
3. **Free tools/plugins only.** Never propose or install anything that costs money for Claude or ChatGPT. A free trial does not count as free. If a free tier's limits matter, say so.
4. **Done = tested and verified with evidence** (screenshots, test results, live counts) — never "it compiles." A green `tsc` + `vite build` is never enough alone.
5. **QuickBooks stays the money ledger; SkyelineOS is the job system.** No QBO two-way sync unless Tyler scopes it.
6. **Clients NEVER see raw sub-bid amounts** (D-013). Cost-plus **12%**, **15% with internal design**.
7. **Compliance is checked at AWARD, not submit** (D-016). Don't re-add a submit-time gate.
8. **Never guess a job, a price, or a figure.** Unknowns stay unknown — never zero, never "pulled" without a verified pull.
9. **Secrets live in Google Secret Manager only** — never in the repo, never in the browser. New integration → catalog entry on `/api-storage` (`client/src/pages/ApiStorage.tsx`) with the variable NAME only.
10. **Listener hygiene is load-bearing.** Hook identities must be stable (`useMemo`/`useCallback`). Unstable deps in listener effects caused the Dec 2026 read burn (~142M reads, Dec 4–8; fix SKY-004 in `use-auth.ts`, `useRoleAccess.ts`). Never put an unstable object/function in a `useEffect` dep list that owns an `onSnapshot`. Add `.limit()` to dashboard queries.
11. **Do NOT re-fix Marsden sheet prices, and do NOT load the pricing library into the Estimate Creator** (Tyler's standing rule).
12. **Nothing goes to a third party without Tyler seeing the exact wording first.**
13. **Usage guardrail:** don't start work that can't finish on the available usage — hold it rather than stall halfway.
14. **Never deploy Firestore rules from the Mac mini** (its rules predate the Dec 6 emergency cutoff).
15. **Local verification is limited:** the VM checkout has no `node_modules` — local `npm run build` / `npm run check` cannot run. **GitHub Actions CI is the verifier** (`production-fix-check.yml` `verify` job on PRs: `npm ci` → `vite build` → `tsc` → functions build). E2E (`e2e-critical-path.yml`) runs post-deploy and never blocks.

### ⚠ Two outdated passages in CLAUDE.md
- **"Single-tenant … not on the roadmap for the next ~5 years"** — superseded by **D-011** (productization within 2 years) and Tyler's **Dec 8 commercial-SaaS directive**. Single-tenant *now*; don't build multi-tenancy unprompted, but leave room for `companyId` and don't hardcode brand strings (D-005/D-011). `PROJECT_OVERVIEW.md:48` repeats the same stale line.
- **"Pushing to GitHub does not by itself update the live site — a Firebase deploy does"** — **wrong.** CI auto-deploys on push to `main` (`firebase deploy --only hosting,functions,firestore:rules,firestore:indexes,storage`). Following CLAUDE.md literally risks a double deploy or an unapproved one.

Also stale in `PROJECT_OVERVIEW.md`: "Designer Portal waits for the ingestion spike" (shipped, Sessions 18/22), "Functions Node 20" (runtime moved to 22 per June CHECKPOINT; CI deploy job still pins Node 20 for the CLI).

---

## 1. What it is & how each role should feel

Operating system for one custom home builder (Skyeline Homes, Mapleton UT): lead intake → estimates → bid packages → schedule → site logs/photos → invoicing → client/sub/designer portals. Prod https://skyelineos.web.app, Firebase project `skyelineos`. North star: `docs/mind-map.md` (four portals on one shared foundation).

| Role | Display | Should feel |
|---|---|---|
| `admin` | Administrator | Full access; the only role touching secrets, user mgmt, org settings (`/api-storage`, `/admin/*`). |
| `gc` | Skyeline Team (Tyler) | Dense, operational daily surface: dashboard cards, CRM kanban, projects, EstimateBuilder, bids, schedule, finance. Nothing hidden. |
| `projectManager` | Project Manager | GC delegate (D-001), scoped to `assignedUserIds[]`. No billing/payment writes, no final selection signoffs, no settings/user mgmt. |
| `client` | Home Owner | Calm, focused portal: status, timeline, photos, budget/allowances, design review, selections, messages, approvals, docs. Own project only; only `publishedClientPrice`. |
| `sub` | Subcontractor | Bid requests, claim profile, compliance uploads, submission, contracts. Own bids only. Can submit with zero compliance (D-016). |
| `designer` | Designer | Design-first workspace (rooms, mood boards, selections, decisions, files). No costs/margins — allowance lines only. |
| `pending_gc` | Pending Approval | The wall — **internal team sign-ups only**. Portal users self-create and get in immediately (Session 15, `derivePortalRole()` in `AuthContext.tsx`). |

Portals: one job per tab. Visibility rules are enforced in `firestore.rules`, not just hidden in UI. Don't touch role strings without reading `ROLE_AUDIT.md` (20 legacy variants, 4 `UserRole` types, 5 normalizers; refactor not executed).

---

## 2. Design language

Premium, architectural, warm European transitional. Natural stone, symmetry, mountain settings. Never generic, cheap, or promotional.

**Use Tailwind brand names (`bg-brand-gold`, `text-brand-gold`, `hover:bg-brand-gold-dark`, `bg-brand-cream`, `bg-brand-black`) — never raw hex in page code.** Tokens: `client/src/index.css` `:root` + `tailwind.config.ts:76-90`.

| Token | Value | Where (index.css) |
|---|---|---|
| Gold (primary accent) | `#C9A96E` | `:41` `--accent-color`, `:58` `--brand-gold`, `:63` `--theme-primary` |
| Gold hover / active | `#B8935A` / `#A8864A` | `:64-65` (`--brand-gold-dark` = `#A8864A`, `:59`) |
| Brand black | `#141414` | `:53` `--brand-black` |
| Sidebar bg | `#1b1b1b` | `:75` `--color-sidebar-bg` — sampled from the logo; single source for every left rail. Must not drift back to navy `#0f172a` / `bg-slate-900`. |
| Cream page bg | `#FAFAF6` | `:60` `--brand-cream`; `body` uses it (`:146`) |
| Warm ivory `--background` | `40 20% 97%` (HSL) | `:20` |
| Beige / light gray-blue / dark gray-blue | `#F5F0E8` / `#EAE5DC` / `#4A4540` | `:54-57` |
| `--primary` (shadcn) | `38 45% 57%` | `:30` |
| Radius | `0.5rem` | |

**Type:** headings **Cormorant Garamond** (`font-heading` / `font-display`, `tailwind.config.ts:22-23`); body/UI **Inter** (`index.css:143`). Google Fonts import at `index.css:1`. Fluid `clamp()` type scale — no fixed px headings.

**Patterns:** shadcn/Radix primitives in `components/ui/` (don't hand-roll). Shared `Input` selects-on-focus for numbers + `tabular-nums` (keep). Sidebars unified brand-black + gold (`Sidebar.tsx` is the main GC sidebar). Dashboard cards: white `rounded-xl border shadow-sm`; warnings `border-l-4 border-amber-500 bg-amber-50` + `AlertTriangle`; premium dark card = `#1b1b1b` bg, gold-tinted border, Cormorant gold heading. Icons `lucide-react`. Relative time `date-fns formatDistanceToNow`. Toasts `useToast()`. iOS polish in `index.css` (safe areas, no input-focus zoom) — keep. Dark theme is generic shadcn; don't brand it without asking.

---

## 3. Architecture

- **Stack:** TS everywhere · React 18.3 + Vite 5.4 · Wouter 3.3 · Tailwind 3.4 + shadcn · TanStack Query 5.60 + Firestore `onSnapshot` · Firebase Auth (role in `users/{uid}.role`) · **Firestore is the only source of truth** · Hosting SPA (`dist/public/`) + Cloud Functions · Anthropic SDK (bill OCR, AI Inbox, Ingestion Lab) · SendGrid / Twilio / FCM · QBO (OAuth wired, sync not built) · Stripe (deps only; back on the table per D-007).
- **Routes:** ~70 in `client/src/App.tsx`. GC: `/dashboard`, `/sales`, `/contacts`, `/projects/:id/*`, `/estimates`, `/schedule`, `/financials/:tab?`, `/bills`, `/settings`… Portals: `/client-portal/:tab*`, `/subcontractor-portal/:tab*`, `/designer-portal/:tab*`, `/projects/:id/designer`, `/bid/respond/:token`. Admin: `/admin/ai-inbox`, `/admin/ingestion-lab`, `/admin/link-queue`, `/api-storage`. Public: `/feedback`, `/sign-in`, `/sms-*`.
- **Backend (`functions/src/`):** `index.ts` is one Express `api` app (~2,874 lines). **Org IAM blocks new Cloud Run services — fold every new route into `api`; never add a new `onCall`/`onRequest` export.** Domain dirs: `auth/ bids/ bills/ communications/ compliance/ contracts/ designer/ email/ estimates/ feedback/ ingestionLab/ aiInbox/ leads/ notifications/ projects/ qbo/ sms/ sub/ tasks/ uploads/ …`. Triggers: `notifications/dispatch.ts`, `scheduledDueSweep.ts` (7am MT), `leads/newLeadAlert.ts`, `projects/warrantyReminders.ts`, `auth/ensureContactAuth.ts`.
- **Data model:** top-level `users, projects, contacts, clients, costCodes, estimates, invoices, bids, tasks, communications(+messages,+extractions), changeOrders, documents, notificationJobs, companySettings, ai_inbox_items, ingestion_lab/**…`. Project subcollections: `rooms, selections, moodBoards, designDecisions, designFiles, channels, rfis, expenses, draws, budgetItems, takeoffs, schedules, signoffEvents, bidRequests…`. Cost codes: 118 codes / 17 divisions, `NN-NNN` (`data/skyeline_cost_codes.csv`, `scripts/seed-cost-codes.mjs`). `firestore.rules` (104 `match` blocks) is the single source of truth for access.
- **Bids:** canonical module `client/src/components/bidding/` (`PortalBidsPanel` = GC screen; live send path `SendBidPackageModal` → `/api/bid-requests/send`). `bidRequests.invitedSubIds` = contact ID + linkedUserId + lowercased email (the `subContactId` side is known-broken on some paths — SKY-002/SKY-006; don't assume it works). Award: `POST /api/bids/award` (`functions/src/bids/awardBidRoute.ts`, `checkSubCompliance`) → `400 {error, missingItems}`. `/api/bid-processes|bid-responses|bid-invitations/*` don't exist.
- **Build/deploy:** `npm run build` (vite) · `npm run check` (tsc) · `npm run deploy[:hosting|:rules|:functions]` (manual, still valid) · **push to main = full CI deploy.** Use `/skyelineos-deploy` for the approval flow.

---

## 4. Decisions D-001 – D-016 (`docs/decisions.md` — read the full entry before changing these areas)

| ID | Date | Decision |
|---|---|---|
| D-001 | 2026-05-22 | `projectManager` is a real GC-delegate role scoped to `assignedUserIds[]`; explicit permissions matrix (no billing/payment writes, no final selection signoffs, no settings). |
| D-002 | 2026-05-22 | Selections = four-stakeholder workflow (designer · contractor · client · GC); multi-option `options[]`; option upload auto-prompts a bid; **$500/option past 3 options**; lock after signoff; change-order unlock only. |
| D-003 | 2026-05-22 | Change orders are first-class docs (`changeOrders/{coId}`) with their own signoff cycle; approval unlocks the target. |
| D-004 | 2026-05-22 | AI Rendering Studio GO: Claude router picks image model (FLUX 1.1 Pro default); client quota 5 rooms × 10 iterations/project, then $500/room, $250/wall; GC unlimited + private by default. |
| D-005 | 2026-05-22 | Single-tenant now, multi-tenant Phase 2. No tenant scoping built — but no hardcoded "Skyeline" strings; leave room for `companyId`. |
| D-006 | 2026-05-22 | Dead `AIRenderingStudio.tsx`: replace with the real studio, don't delete. |
| D-007 | 2026-05-22 | Stripe back on the table (paywall rail for D-002/D-004); real-time charge vs accrue-and-settle undecided. |
| D-008 | 2026-05-22 | AuthContext test-mode bypass — decision pending → resolved by D-009 (kill / gate behind `import.meta.env.DEV`). |
| D-009 | 2026-05-22 | Batch approval of all `docs/open-questions.md` recommendations (incl. §O3 test-mode gate). |
| D-010 | 2026-05-22 | Port `feat/selections-v2-dashboard-reminders` into the four-stakeholder model (Slice 4); branch stays until verified. |
| D-011 | 2026-05-22 | **Productization within 2 years** (SaaS vs self-hosted TBD). CLAUDE.md's "single-tenant for 5 years" is outdated. |
| D-012 | 2026-05-24 | Subs are first-class portal users; W-9 + COI + signed agreement; magic links route through the portal; tiers **Parade Home Level / Mid Luxury Level / Low Luxury Level**; `project.defaultTier`; general vs item bids; auto follow-up on selection finalize. |
| D-013 | 2026-05-24 | **Cost-plus 12% / 15% with internal design** (soft design billed separately). **Clients NEVER see raw sub-bid amounts** — staff-only review queue → markup → Publish → client sees `publishedClientPrice` only (locked at publish; republish overwrites). |
| D-014 | 2026-05-24 | Client Onboarding Wizard `/client/onboarding/:projectId` (7 steps: welcome, tier quiz, Parade intent, contract, photo quiz, inspiration, review). |
| D-015 | 2026-05-24 | Native in-app contract signatures (`react-signature-canvas` → Storage PNG → `pdf-lib` finalized PDF, ESIGN/UETA audit trail); replaces DocuSign. Attorney validates before first production signing. |
| D-016 | 2026-05-28 | **Compliance gate moves from submit to award** (supersedes D-012-d). Award requires `w9Filed`, `insuranceCurrent`, `agreementSigned`, `contractorLicenseNumber`, enforced server-side at `POST /api/bids/award`. |

---

## 5. Traps — look like bugs, are deliberate or known. Do NOT "fix" unprompted

| Trap | Status on `main @3ce9abc` |
|---|---|
| **Firebase web config keys hardcoded** (fallbacks in `client/src/lib/firebase.ts:7-15`, `client/public/firebase-messaging-sw.js:13`; VAPID public key in `lib/push-notifications.ts`). By design — public keys, access gated by rules + App Check. Don't scrub. | present |
| **AuthContext test-mode bypass** (`client/src/auth/AuthContext.tsx:105-125`, listener skip `:282`). D-008/D-009. Don't rely on it; if a user is mysteriously admin in dev, check `localStorage.testMode`. | already gated behind `import.meta.env.DEV` (prod no-op); the `:282` listener skip is not gated — leave unless asked |
| **ModernTimelineBuilder tsc errors** (SESSION_NOTES: lines 815/816/1342). Don't chase. | file no longer exists on main; CI `tsc` passes — the SESSION_NOTES entry is stale |
| **No `get()` inside collection-group rules** — fails silently. Compare uid/email directly against `invitedSubIds`. | present |
| **`RealtimeProvider` is simulated** (`components/realtime/RealtimeProvider.tsx:27-34`, 30s interval + `Math.random`). Socket.IO retired. Don't wire features to it. | present |
| **Gantt/schedule not wired to Firestore** (`components/gantt/useScheduleData.ts:48,71,94` TODOs). No real critical-path engine (placeholders only). Don't present as working. | present |
| **Project progress is a placeholder** (`lib/projectUtils.ts:105-108` returns `0`). | present |
| **Dead code that is not dead:** `hooks/useFinancialData.ts` (no importer, but memoized in SKY-004 — leave it); `bidding/RequestBidsModal.tsx` orphaned (live path is `SendBidPackageModal`); `AIRenderingStudio.tsx` is replace-not-delete per D-006. | `StartBidModal.tsx` and `AIRenderingStudio.tsx` already gone from main — D-006 now means "build the studio fresh" |
| `components/auth/RoleGuard.tsx:51` reads `isLoading` from `useAuth()` but AuthContext exposes `loading`. Flag for role refactor; don't fix in isolation. | present |
| `pending_team` dead role state (written by `ensureContactAuth`, recognized nowhere); duplicate `UserRole` in `shared/types.ts`; `functions/src/index.ts` hardcoded `role === 'gc'` checks (e.g. `:1920`) need `projectManager` when the refactor lands. | present |
| Duplicate `bidRequests` match blocks in `firestore.rules` (union — behavior correct). | present |
| `TooltipProvider` disabled in `pages/projects/EditProjectForm.tsx:17` (comment: "temporarily disabled due to React hook error"). Don't re-enable without fixing the underlying error. Note: `components/ui/sidebar.tsx:138` does wrap content in `TooltipProvider` — don't assume it is disabled there. | present |
| Ingestion Lab / `qboConnections` OAuth tokens stored in Firestore (KMS deferred); AI daily spend caps ($5 / $10) are guardrails, not billing. | present |
| 212 prod deps incl. several Gantt + PDF libs; `prepare: husky` with no hooks. Dep audit is a planned cleanup, not a drive-by. | present |
| EstimateBuilder is the central screen (`pages/EstimateBuilder.tsx`, now ~2,378 lines) — don't refactor casually. | present |

---

## 6. Before you start a task, ask yourself
- Does it touch roles, rules, bids, selections, or pricing? → read `docs/decisions.md` + the relevant `docs/*-design.md` first.
- Does it touch a hook or listener? → stable identities, `.limit()`, no unstable deps.
- Does it touch money? → QuickBooks is the ledger; no guessed figures; clients never see raw sub costs.
- How will I prove it works? → screenshot, test output, or live count — decide before coding.
- Who approves shipping? → Tyler, on the exact diff. See `/skyelineos-deploy`.
