# Review protocol (experiment): tiered cross-model review

Status: v1, 2026-12-11 (owner direction). This repo is a product **and** an experiment in fully autonomous AI development. We want to learn which builder / reviewer combinations catch the most real defects for the least cost. Every PR is logged in [`review-log.md`](review-log.md).

## Principles

1. **Review is where model strength pays off.** The first (deep) review uses the **strongest available model from a different family than the builder**. A weaker model reviewing a stronger one (e.g. Sonnet reviewing Opus) is only a fallback, and the log marks it as such.
2. **Checking fixes is narrow.** Once a deep review has produced a finding list, checking that each item was fixed and nothing regressed is bounded work, so a cheaper model may do it.
3. **The author fixes.** The builder model fixes its own PR locally. That keeps authorship clear and puts the author's learning into the same context.
4. **Bounded, then decided by agents.** At most 3 review rounds. If author and reviewer still disagree, an **arbiter** decides: a model that is neither author nor reviewer (else the orchestrator), given both positions and the code, outputs a decision, rationale and merge conditions. The decision goes in the PR and the log, and the pipeline continues. Deciding is part of the experiment; the owner is asked only for owner-only matters (credentials, money, publishing, license, external accounts).
5. **Use Codex when it has room (owner, 2026-12-11).** Codex is a second budget: use it for reviews and other tasks *when ai-quota shows spare capacity*, not by default and not to burn it. `ai-quota advise --json`: Codex has room when `verdict` is `ok`, or `low` only because of pace (`pace: will_run_out`) with `headroom_pct` ≥ 30. No room when `out` or `headroom_pct` < 30 → Claude takes the work. `headroom_pct` is what is **left** (100 − used%). When it has room, Codex is the preferred R1 deep reviewer of Claude builds and may build phases that Claude then reviews.

## Roles per PR

| Step | Who | Scope |
| --- | --- | --- |
| Build | **Author A**: Opus for design-heavy phases; Sonnet allowed for routine or mechanical work (it is cheaper and keeps a stronger reviewer available) | PR + `Built-by: <engine>/<model>` in the body |
| R1 deep review | **Strongest model ≠ A's family**: Codex (high reasoning) when usable (rule 5). Otherwise: A = Sonnet → Opus; A = Opus → Opus in a **fresh context with the adversarial brief**, plus a Sonnet second opinion (logged as `same-family`) | Whole PR diff + plan acceptance criteria. Security pass by the same deep model when the PR touches hooks, config, the server, secret paths, auth or the CLI that runs on user repos |
| Fix | **A** | Critical/High always; Medium when cheap; each rejected finding gets a written reason in the PR |
| R2 fix check | **Cheaper model ≠ A** (Sonnet, or Codex at medium reasoning) | Only the fix delta + the R1 finding list: FIXED / NOT FIXED / DISPUTED per item, plus regressions in the delta |
| Escalation | Back to the **R1 deep reviewer** for R3 | When R2 says NOT FIXED or DISPUTED on a Critical/High, or the fix delta is large (> 200 changed lines) |
| Adversarial extra | A **second** different model | Only when R1 found **zero** Critical/High on a risky PR (> 400 changed lines, new public contract, or security paths). Brief: "assume there is a bug; find it or write the failing test you would add" |
| Verify | Verifier (any model) | Acceptance criteria, `pnpm check`, `pnpm build`, no AI trailers, secrets |
| Arbiter | Third model (neither author nor reviewer) | Only at the round cap or an author/reviewer disagreement: decision + rationale + conditions |
| Merge | Orchestrator | `gh pr merge --merge --delete-branch` once there is no open Critical/High |

**PR comment format** (keep it a plain code review; no process talk):

```
**Round N · <role(s)> · <engine>/<model> (<effort>)** · builder <engine>/<model> · <relation> · <cost> · **<verdict>**

| Sev | Where | Finding |
| --- | --- | --- |
| High | `path:line` | one line: what breaks |

<details><summary>Full review</summary>
reviewer's final message (never its tool transcript)
</details>
```

Repo-relative `path:line` only (no local paths). Briefs ask reviewers for short findings: one line per issue plus at most two lines of detail.

## Briefs

- **Deep (R1):** goal + plan section + diff range. "Find correctness, security, contract and test-gap defects. Rank Critical/High/Medium/Low with file:line and a concrete failure scenario. For each High+, say how a test would catch it. End with MERGE-OK or CHANGES-REQUESTED."
- **Fix check (R2):** the R1 finding list verbatim + fix delta range. "Per item: FIXED / NOT FIXED / DISPUTED with evidence. Then only *new* defects in the delta."
- **Adversarial:** "Assume this PR has a defect the previous reviewer missed. Find it, or propose the single most valuable failing test."

Brief must include:

- **GitHub scope:** "Only access GitHub repos under `psfranchi/*`. Never query other repos (no `gh api` on `actions/*` or others, no clones, no web fetches of their pages)." Pinned action SHAs are updated by Dependabot PRs (`.github/dependabot.yml`), not by agents looking them up upstream.

## Invocation

- Claude reviewers: `claude -p --agent <reviewer|security|verifier> --model <opus|sonnet> --output-format json --allowedTools "Read,Grep,Glob,Bash(git diff:*),Bash(git log:*),Bash(git show:*),Bash(gh pr checks:*),Bash(gh pr view:*),Bash(gh run list:*),Bash(gh run view:*),Bash(pnpm check),Bash(pnpm build),Bash(pnpm test:*)"` with the brief on stdin. The JSON gives cost and usage for the log. The `gh pr` / `gh run` entries are needed for the CI-first rule below and `pnpm build` for the fallback when CI cannot be trusted. Either the reviewer gets these tools, or the orchestrator runs the commands and puts the results in the brief: the CI run list with each run's head SHA and conclusion, the reviewed `headRefOid`, failing-job logs, and local `pnpm check` / `pnpm build` output when needed.
- Codex reviewers: `scripts/codex-vetted exec -s read-only -c model_reasoning_effort="<effort>" -o <file> -` (effort: `high` for R1 and escalations, `medium` for R2 fix checks) with the brief on stdin. `-o` keeps **only the final message**; the transcript must never go into a PR comment. Token count: the `tokens used` line of the run output.
- **CI first:** reviewers and the verifier start with the CI state of the PR (GitHub Actions `CI`: `pnpm check` + `pnpm build`, plus shellcheck / `bash -n` / `agentic_sync.py --check` on the scripts). `gh pr checks <n>` shows no SHA, so it is not enough on its own. Get the reviewed head with `gh pr view <n> --repo psfranchi/skills_visualizer --json headRefOid,statusCheckRollup` and the runs with `gh run list --repo psfranchi/skills_visualizer --branch <head-branch> --json headSha,conclusion,name,status --limit 10`. Skip local `pnpm check` / `pnpm build` only when **every** CI job has a run whose `headSha` equals the reviewed `headRefOid`, with `status` completed and `conclusion` success; then run only targeted commands (e.g. a single `pnpm test <file>`). `pull_request` CI tests the merge commit with the base **as it was when the run started**: if `main` has advanced since that run, re-run CI (`gh run rerun <run-id>`) and wait for it, or check that the branch is up to date with `main`, before skipping local checks. A branch update means a new head SHA, so wait for CI on it. If the PR changes `.github/workflows/` or the package scripts, review those changes before trusting the CI result. When CI is red, read the failing job log (`gh run view <run-id> --log-failed`) before anything else.
- In a git worktree, Codex loads project hooks from the **main checkout**, so the main checkout must be up to date with `main` (verified 2026-12-11; see `review-log.md` notes).

## What we measure (per PR, in `review-log.md`)

- Builder model; each round's reviewer model, its family relation (`cross` / `same-family` / `weaker`) and its cost (USD or tokens).
- Findings by severity per round, and how many were **accepted** (fixed) vs **rejected** (with reason).
- Rounds to merge; wall time.
- **Escaped defects:** any bug found later that traces back to a merged PR is added to that PR's row. This is the main signal of reviewer quality.
- Notable events (wrong fixes caught, reviewer false positives, tooling failures).

Review this protocol every ~10 PRs against the log and record changes here with a date.
