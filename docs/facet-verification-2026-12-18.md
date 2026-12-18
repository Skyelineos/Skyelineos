# SkyelineOS facet verification — Dec 18, 2026

Live: yes, a082854 (~86%) verified serving skyelineos.web.app (200, bundle match).
Branch feat/facet-verify-2026-12-18 (1501ca0, 9566fb5, ca55b55) NOT merged:
Claude Opus GO after NO-GO fixes; ChatGPT check still owed (parent browser, TyBr).
Honest percent after branch: ~87%. Caps: multi-tenancy enforcement, Stripe test
proof, Nicole pilot, live per-role login verification.

## Sam / sub plans + measuring/count — was broken, fixed on branch
- Tool existed (TakeoffStudio: PDF, scale calibrate/verify, linear/area/count,
  sub-scoped subTakeoffs, attach to bid) but bid plans were NOT loaded; Sam had
  to upload his own PDF. Fixed: seedPlans opens bid-package + project PDF plans
  directly, dedupe by URL, measurements stay his.
- Count was gated behind verified scale. Fixed: count needs no scale.
- Attached measurements were saved but GC could not see them. Fixed:
  BidDetailSlideOver list w/ plan/page/scale (sub-reported), server sanitize.
- subTakeoffs rules: any signed-in user could create claiming any project;
  identity fields mutable; any PM could read all. Fixed: invite-proved create
  (trusted uid / verified invited email), immutable identity, project-scoped
  staff read. NOTE: Sam must be invited on the bid request (trustedInvitedSubIds
  or verified email) or create is denied — verify TEST invite before merge.
- EstimateBuilder takeoff push discarded items, then (first fix) would clobber.
  Final: merges into modal line items, dedupe by measurement id.
- Geometry tests added (3 pass). Client+functions tsc pass. Functions 858 pass.

## Verified in code/tests
90 routes; role model admin/gc/PM/client/sub/designer/pending_gc; PM excluded
from money by design; client own-only; designer assigned-only, no purchase
authorize; sub invited-only bids/invoices/POs; token pages; roleNormalize 34/34;
isolation/bids/session-cutoff suites exist. iPhone/iPad sign-in no overflow.

## Broken / missing (not fixed this round)
- /portal-login calls nonexistent API routes; /auth-test, /quick-tests in prod.
- /messages + /documents empty/broken for PM/client/designer/sub (query scope).
- PM /sales empty (clients GC-only); PM contacts full directory (residual).
- Sidebar shows Marketing/Hiring to PM, Management to GC (bounce-home clicks).
- Client contracts/punch/warranty ComingSoon; designer global tabs pick-a-project;
  sub no plans/documents tab, progress-photos first project only; first invite
  on unassigned project may not appear in sub bid list.
- Functions: /api/trades + /api/ai/render any signed-in role; fake-data
  project-managers/notifications endpoints.
- Hardcoded smoke-test password default in mobile-audit/page-tour scripts.
- Full iPhone/iPad authenticated audit not run: scripts sign into prod Auth;
  needs Tyler-approved test-account run or emulator preview.
- Live per-role login (Sam/Super/Alex/Nicole/Pat) not verified this round;
  admin view-as does not prove Sam's view.

## Next gates
1. ChatGPT check branch, then merge+push, verify hosting live + rules deploy.
2. Live login each TEST account; Sam: bid request -> plans -> takeoff measure/
   count -> attach -> submit; GC sees measurements.
3. Authenticated mobile audit 390/768/1024 with test account.
4. Fix messages/documents scope, portal-login, sidebar role filtering.
