---
description: SkyelineOS deploy-approval flow — exact diff to Tyler, explicit yes, push, watch CI, merge only on green, confirm deploy
argument-hint: <branch name>
---

Deploy-approval flow for branch **$ARGUMENTS**. Load the `skyelineos` skill first.

**Ground truth: push-to-`main` auto-deploys** (`.github/workflows/deploy-on-push.yml` runs `firebase deploy --only hosting,functions,firestore:rules,firestore:indexes,storage --project skyelineos`). **A push or merge to main IS a production deploy.** CLAUDE.md's "pushing to GitHub does not update the live site" passage is outdated — ignore it.

## 1. Show Tyler the exact change — then stop
- `git fetch origin`; confirm the branch is based on current `origin/main` (rebase/merge if behind, and re-show the diff if that changes anything).
- Present: branch name, `git log origin/main..HEAD --oneline`, `git diff origin/main --stat`, and the full diff (or the key hunks plus a pointer to the rest), what it changes for which roles, what's verified with evidence, what isn't yet, and whether it touches `firestore.rules` / indexes / functions (all ship on merge).
- Scan the diff for secrets (keys, tokens, passwords, service-account JSON) before anything leaves the machine.
- **Wait for Tyler's explicit yes on that exact change.** A yes on an earlier version does not cover a changed diff. No yes → no push.

## 2. Push the branch and open a PR (only after the yes)
- `git push -u origin <branch>`; `gh pr create --base main` with a summary, the evidence, and the test plan. Pushing a non-main branch does not deploy — but only do it after the yes, per the standing rule.

## 3. Watch CI
- `gh pr checks <pr> --watch` (or `gh run watch`). The `verify` job (`production-fix-check.yml`: `npm ci` → `vite build` → `tsc` → functions build) must pass.
- **CI fails → do not merge.** Fix on the branch, re-show Tyler the new diff, get a fresh yes.

## 4. Merge only if CI passes
- Merge only with CI green AND Tyler's yes (he may say "merge it" / "auto-merge" as part of the approval). Merging triggers the production deploy.

## 5. Confirm the deploy run
- `gh run list --workflow=deploy-on-push.yml --limit 3`, then `gh run watch <id>` until it finishes. Confirm conclusion = success and that the run's commit SHA matches the merge commit.
- Verify behavior on https://skyelineos.web.app with evidence: screenshot the touched page(s) per affected role and/or a live count. E2E (`e2e-critical-path.yml`) runs post-deploy and **never blocks** — check its result separately; a green deploy does not mean E2E passed.

## 6. Report the result
- PR link, CI result, merge SHA, deploy run link + conclusion, post-deploy evidence, and anything that failed or is unverified. Report failures plainly with the output.

## Never
- Never push, merge, or deploy without Tyler's yes on the exact change.
- **Never deploy Firestore rules from the Mac mini** (its rules predate the Dec 6 emergency cutoff). Avoid manual `npm run deploy*` entirely unless Tyler explicitly asks for it — CI is the deploy path.
- Never use `--force` pushes to main, skip CI, or bypass branch protection.
- Never put a secret in a commit, PR body, or log.
