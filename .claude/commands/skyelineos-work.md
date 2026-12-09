---
description: SkyelineOS implement-and-verify loop — branch per task, evidence before "done", nothing ships without Tyler's yes
argument-hint: <task description>
---

You are starting a SkyelineOS task: **$ARGUMENTS**

Load the `skyelineos` skill first (`.claude/skills/skyelineos/SKILL.md`). Then follow this loop exactly.

## 1. Orient (before touching code)
- Read `CLAUDE.md`, `PROJECT_OVERVIEW.md`, `SESSION_NOTES.md`, and `docs/decisions.md`. **`docs/decisions.md` wins on conflicts.** Remember the two outdated CLAUDE.md passages flagged in the skill (5-year single-tenant line → superseded by D-011; "push doesn't deploy" → wrong, push to main auto-deploys).
- If the task touches roles, rules, bids, selections, or pricing: also read the relevant `docs/*-design.md` and `ROLE_AUDIT.md` (roles).
- Relay the SessionStart GitHub sync status to Tyler.

## 2. Branch
- `git fetch origin`, then `git checkout -b <type>/<short-task-name> origin/main`. **One branch per task.** Never work on a stale or already-merged branch. Confirm `git branch --show-current` before writing anything.

## 3. Plan the proof first
- Before coding, write down how you will prove the change works: a screenshot of the affected page/role, a test result, or a live count. "It compiles" is not proof.

## 4. Implement
- Follow the skill: brand tokens (`bg-brand-gold` etc., never raw hex), shadcn primitives, routes folded into the shared `api` Express app, Firestore as the only source of truth.
- Listener hygiene: stable hook identities (`useMemo`/`useCallback`), `.limit()` on queries, no unstable deps in `onSnapshot` effects.
- Never guess a job, price, or figure — unknowns stay unknown, never zero. Clients never see raw sub-bid amounts (D-013). Compliance at award, not submit (D-016).
- No secrets in the repo. New integration → Secret Manager + `/api-storage` catalog entry (name only).
- Don't "fix" the traps listed in the skill. Don't re-fix Marsden sheet prices; don't load the pricing library into the Estimate Creator.
- Free tools only — never propose or install anything paid (free trials don't count).

## 5. Verify with evidence
- **This VM checkout has no `node_modules` — local `npm run build` / `npm run check` cannot run.** GitHub Actions CI (`production-fix-check.yml` `verify`: build + tsc + functions build) is the verifier, and it only runs once a PR exists — which requires a push, which requires Tyler's yes.
- Collect what evidence you can locally (code reads, grep of call sites, diff review), state plainly what is not yet verified, and list the exact checks CI and post-deploy probes must show (screenshots per role, E2E output, live Firestore counts).

## 6. Commit locally, then stop for approval
- Commit on the task branch with a clear message.
- **Do NOT push, open a PR, merge, or deploy without Tyler's explicit yes on the exact change.** Pushing to main auto-deploys. Show Tyler: branch name, `git diff origin/main --stat`, the key hunks, what's verified vs not, and the proof plan. When he approves shipping, run `/skyelineos-deploy`.

## 7. Report
- Branch, files changed, evidence gathered (with links/paths to screenshots or logs), what remains unverified, and anything you were unsure about. If you were blocked, say exactly where you stopped.
