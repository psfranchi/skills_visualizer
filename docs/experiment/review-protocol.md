# Review protocol (experiment): tiered cross-model review

Status: v1, 2026-12-11 (owner direction). This repo is a product **and** an experiment in fully autonomous AI development. We want to learn which builder / reviewer combinations catch the most real defects for the least cost. Every PR is logged in [`review-log.md`](review-log.md).

## Principles

1. **Review is where model strength pays off.** The first (deep) review uses the **strongest available model from a different family than the builder**. A weaker model reviewing a stronger one (e.g. Sonnet reviewing Opus) is only a fallback, and the log marks it as such.
2. **Checking fixes is narrow.** Once a deep review has produced a finding list, checking that each item was fixed and nothing regressed is bounded work, so a cheaper model may do it.
3. **The author fixes.** The builder model fixes its own PR locally. That keeps authorship clear and puts the author's learning into the same context.
4. **Bounded.** At most 3 review rounds. If still blocked, stop and ask the owner. No open-ended loops.
5. **Use Codex when it has room (owner, 2026-12-11).** Codex is a second budget: use it for reviews and other tasks *when ai-quota shows spare capacity*, not by default and not to burn it. `ai-quota advise --json`: Codex has room when `verdict` is `ok`, or `low` only because of pace (`pace: will_run_out`) with `headroom_pct` ≥ 30. No room when `out` or `headroom_pct` < 30 → Claude takes the work. `headroom_pct` is what is **left** (100 − used%). When it has room, Codex is the preferred R1 deep reviewer of Claude builds and may build phases that Claude then reviews.

## Roles per PR

| Step | Who | Scope |
| --- | --- | --- |
| Build | **Author A**: Opus for design-heavy phases; Sonnet allowed for routine or mechanical work (it is cheaper and keeps a stronger reviewer available) | PR + `Built-by: <engine>/<model>` in the body |
| R1 deep review | **Strongest model ≠ A's family**: Codex (high reasoning) when usable (rule 5). Otherwise: A = Sonnet → Opus; A = Opus → Opus in a **fresh context with the adversarial brief**, plus a Sonnet second opinion (logged as `same-family`) | Whole PR diff + plan acceptance criteria. Security pass by the same deep model when the PR touches hooks, config, the server, secret paths, auth or the CLI that runs on user repos |
| Fix | **A** | Critical/High always; Medium when cheap; each rejected finding gets a written reason in the PR |
| R2 fix check | **Cheaper model ≠ A** (Sonnet, or Codex at low reasoning) | Only the fix delta + the R1 finding list: FIXED / NOT FIXED / DISPUTED per item, plus regressions in the delta |
| Escalation | Back to the **R1 deep reviewer** for R3 | When R2 says NOT FIXED or DISPUTED on a Critical/High, or the fix delta is large (> 200 changed lines) |
| Adversarial extra | A **second** different model | Only when R1 found **zero** Critical/High on a risky PR (> 400 changed lines, new public contract, or security paths). Brief: "assume there is a bug; find it or write the failing test you would add" |
| Verify | Verifier (any model) | Acceptance criteria, `pnpm check`, `pnpm build`, no AI trailers, secrets |
| Merge | Orchestrator | `gh pr merge --merge --delete-branch` once there is no open Critical/High |

**PR comment format.** One comment per round (and role, if run separately):

```
## Review round N · <role(s)> · <engine>/<model> (<effort>)
Builder: <engine>/<model> · relation: cross-family|same-family|weaker · cost: <tokens or $> · verdict: **MERGE-OK|CHANGES-REQUESTED**

### High / ### Medium / ### Low …
```

Only the reviewer's final message, never its tool transcript. File references are repo-relative `path:line`, linked as GitHub permalinks at the reviewed commit (`https://github.com/psfranchi/skills_visualizer/blob/<sha>/<path>#L<n>`), never local absolute paths. Briefs tell reviewers to cite `path:line` without links.

## Briefs

- **Deep (R1):** goal + plan section + diff range. "Find correctness, security, contract and test-gap defects. Rank Critical/High/Medium/Low with file:line and a concrete failure scenario. For each High+, say how a test would catch it. End with MERGE-OK or CHANGES-REQUESTED."
- **Fix check (R2):** the R1 finding list verbatim + fix delta range. "Per item: FIXED / NOT FIXED / DISPUTED with evidence. Then only *new* defects in the delta."
- **Adversarial:** "Assume this PR has a defect the previous reviewer missed. Find it, or propose the single most valuable failing test."

## Invocation

- Claude reviewers: `claude -p --agent <reviewer|security|verifier> --model <opus|sonnet> --output-format json --allowedTools "Read,Grep,Glob,Bash(git diff:*),Bash(git log:*),Bash(git show:*),Bash(pnpm check),Bash(pnpm test:*)"` with the brief on stdin. The JSON gives cost and usage for the log.
- Codex reviewers: `scripts/codex-vetted exec -s read-only -c model_reasoning_effort="high" -o <file> -` with the brief on stdin. `-o` keeps **only the final message**; the transcript must never go into a PR comment. Token count: the `tokens used` line of the run output.
- In a git worktree, Codex loads project hooks from the **main checkout**, so the main checkout must be up to date with `main` (verified 2026-12-11; see `review-log.md` notes).

## What we measure (per PR, in `review-log.md`)

- Builder model; each round's reviewer model, its family relation (`cross` / `same-family` / `weaker`) and its cost (USD or tokens).
- Findings by severity per round, and how many were **accepted** (fixed) vs **rejected** (with reason).
- Rounds to merge; wall time.
- **Escaped defects:** any bug found later that traces back to a merged PR is added to that PR's row. This is the main signal of reviewer quality.
- Notable events (wrong fixes caught, reviewer false positives, tooling failures).

Review this protocol every ~10 PRs against the log and record changes here with a date.
