# ChatGPT consult prompt — Materio vs SkyelineOS selections + e-sign

Ready to send as-is (parent sends in browser; do not add client names, prices,
or project-identifying details beyond what is below).

---

You are a product/UX and construction-software reviewer. Be direct, specific,
and rank everything by impact for a designer and a homeowner client. No generic
advice — tie every point to the numbers and flows below.

Context: SkyelineOS is our construction-management app for custom home
builders. Our designer currently uses Materio for finish selections and will
only switch voluntarily if SkyelineOS is genuinely easier. One real Materio
project export: 612 items, 625 options, 38 locations, 25 categories. Statuses:
open / approval requested / approved. Each item/option carries product, finish,
dimensions, SKU, pricing, vendor, notes, and images. Many prices are blank.

SkyelineOS model: pipeline proposed → approved → ordered → delivered →
installed, plus a client-approval mirror (pending options / checking with
client / checking with builder / approved), versioned approval snapshots
(who/when/price/SKU), allowance variance with overage becoming a change order,
and a hard rule that approval is NOT purchase authorization — ordering needs a
separate staff action. Materio CSV import lands rows as "proposed" through a
human review queue even if the file claims "approved."

Just shipped in this pass (critique these, don't re-suggest them):
- Instant multi-word search; filters for status (incl. "awaiting client"),
  room/location, category, pricing completeness (missing vendor/price/SKU/
  image/lead time); room vs whole-project scope; clickable status/option
  summary counts.
- Per-row pricing-completeness badges naming each missing field; unknown price
  renders "price unknown," never $0; variance only when price + allowance known.
- Ready-to-send blockers (hard: not proposed, TBD/N/A, no option/spec link,
  already awaiting client; warnings: missing vendor/price/SKU/image/lead).
- Bulk select + guarded bulk send-for-approval with confirm count, skipped
  items with reasons, sticky action bar. Sending never approves and never
  authorizes ordering.
- Chunked rendering (60 cards at a time) instead of true virtualization,
  because card heights vary. Mobile-stacked cards, sticky search/bulk bars.
- Option compare for items with 2+ options. Change-after-approval detection
  against the approved snapshot; purchase authorization blocked when vendor is
  missing, price unknown, or spec changed since approval.
- Client e-sign: approval packets, full-screen proposal review (price or
  "price unknown" per item), grouped signature with per-item exceptions,
  approve/request-changes, typed or drawn signature, consent text, signer name
  prefill. Proposed API: GET/POST /api/projects/:projectId/selection-proposals
  and POST …/:proposalId/sign {decision, signatureType, signatureData, comment}
  with item snapshots frozen at send time.

Questions — answer each, ranked, with concrete UI/flow changes:
1. Ease audit: at 612 items / 38 locations, where will a designer still find
   Materio easier than the above? What are the top 5 remaining friction points
   and the smallest fix for each? Is chunked rendering enough, or do we need a
   compact table + true virtualization now?
2. Workflow audit: walk proposed → awaiting client → approved → purchase
   authorized → ordered. Where can a user do the wrong thing, get stuck, or
   not know whose turn it is? What should each role (designer, builder/PM,
   client) see as their single next action?
3. Ready-to-send: are our hard blockers vs warnings right? Should missing
   price or missing vendor block sending for approval (not just the PO)? What
   does a client approving a "price unknown" item legally/financially mean, and
   how should the UI phrase it?
4. E-sign: critique the grouped-packet + item-exceptions model vs signing item
   by item. What must the signed record contain to be defensible (snapshot,
   consent, identity, timestamp)? Typed vs drawn signature risks? What happens
   on partial approval, expiry, re-send after edits, and two clients (spouses)
   needing to sign?
5. Change-after-approval: is flag + re-approve + block PO enough? What about
   price-only changes under a threshold, vendor substitutions, and items
   already ordered when a change is requested?
6. Option compare: most items have exactly one option (625/612). How should
   alternates be presented so the common case stays one-glance simple? Should
   the client pick between options, or only approve/reject the designer's pick?
7. Pilot plan: our designer keeps Materio as source of truth until she asks to
   switch. Design a 2-week side-by-side pilot on one real project: exact tasks,
   success metrics, and the pass/fail line. What would make you tell us to stop
   building and keep Materio?

Format: per question, a short verdict, then ranked specifics. Flag anything
that is a legal/compliance question for an attorney rather than a product call.
