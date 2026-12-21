# Builder 2 setup + pricing (Dec 20, 2026)

## Setup mode shipped in code
Settings → Setup (admin/GC): company name, tagline, contact email/phone,
website, address, primary/secondary/accent colors, client welcome, live
client-portal preview, Finish setup. Logo upload remains Settings → Company.
All values save server-side to `companySettings/{orgId}` (legacy Skyeline:
`companySettings/legacy` until its org doc is written), resolved from the
caller's active membership — a forged `X-Org-Id` is 403 and body `orgId`
is rejected. Builder 2 never dual-reads Skyeline legacy branding. Branding
cache is keyed by active org; navbar logo/company and CSS colors use it.

## Holds still in force
No production backfill, enforcement wave, Builder 2 invite, public signup,
or billing charge until: two-org proof across sensitive collections,
Tyler gate, brief freeze/backfill, strict enforcement, 7-day soak.
Setup mode does not by itself make multi-tenancy safe.

## Recommended price
- Solo $49/mo annual ($59 monthly): 1 internal user, 2 active projects.
- Builder $99/mo annual ($119 monthly): 5 internal users, 5 active projects.
- Team $179/mo annual ($199 monthly): 15 internal users, 15 active projects.
- Unlimited client/sub portal users + archived projects all tiers.
- Extra user/project $10/mo; guided onboarding $499; migration $999.
- Founding 10–20 builders: Builder $79/mo locked 24 months, async support.
- No phone support, account manager, custom development, or data entry.
  Async response: Solo 2 business days, Builder next, Team same.
Competitors checked Dec 20, 2026: JobTread 5 users ~$279/mo monthly;
JACK $261; Houzz Teams $399; Materio Team $249 / Team Plus $495;
Contractor Foreman Plus $166 annual; CoConstruct $349 after intro and
sunsetting new projects Mar 31, 2027; Buildertrend quote-only.
At $99, support must average ≤30 min/customer/month. Measure founding
cohort support/infra 90 days before publishing/locking list price.
