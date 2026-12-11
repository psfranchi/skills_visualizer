# Review log (experiment)

One row per PR. Protocol: [`review-protocol.md`](review-protocol.md). Severities are C/H/M/L as found → accepted. Relation: `cross` = different family, `same-family` = same vendor family, `weaker` = smaller model reviewing a larger one, `self` = same model.

| PR | Scope | Builder | Rounds (reviewer · relation · findings C/H/M/L) | Fixes by | Merged | Escaped defects |
| --- | --- | --- | --- | --- | --- | --- |
| #1 | agentic_base 0.8.1 upgrade, pre-push guard, scanner fixes, ai-quota advisor, host-AI plan | claude/opus (orchestrator + general-purpose stand-in builders) | R1 reviewer+security · claude/opus · **self** · 0/1/3/6 (push-guard regression High) → fixed. Scanner R1 · opus · self · **0/1** (builder's shadowing "fix" was wrong: Cursor also loads `.claude/`) → reverted. Verifier opus: 8/8 pass | claude/opus | 2026-12-11 by owner | — |
| #2 | AGENTS.md: autonomous PR flow | claude/opus (orchestrator) | R1 inline · opus · self · 0/0/0/0 | — | 2026-12-11 by agent | — |
| #3 | H0 analysis contracts and boundaries | claude/opus | R1 reviewer · claude/sonnet · **weaker** · 0/0/2/5; security · sonnet · weaker · 0/0/0/4. R2 (fix check) · sonnet · weaker · 7/7 FIXED, 0 new C/H/M | claude/opus (51baa3e) | 2026-12-11 by agent | — |
| #4 | codex-vetted launcher + review protocol v1 | claude/opus (orchestrator) | R1 reviewer+security · codex/gpt-6 high · **cross** · 0/5/2/1 · 72k tok. R2 fix check · codex medium · cross · 2/5 H fixed + 1 new H · 62k tok. R3 escalation · codex high · cross · 4 fixed, 1 accepted, 3 open + 1 M/1 L · 46k tok → **round cap hit** | claude/opus (533ab05, ecdee2a; post-cap cleanups unreviewed) | 2026-12-11 by agent, after **arbiter** claude/sonnet chose (a) | — |
| #5 | H1 deterministic conflict checks | claude/opus | R1 reviewer+security codex/gpt-6 high · cross · 1H/4M/2L · 89k tok · CHANGES; R2 codex medium · 53k · 1 NOT FIXED + 2M/1L new · CHANGES; R3 codex high · 57k · all fixed, 1M new → issue #9 · MERGE-OK | — | 2026-12-11 by agent | #9 |
| #7 | GitHub Actions CI | claude/opus | R1 reviewer+security · codex/gpt-6 high · cross · 0/0/1/1 · 45k tok · MERGE-OK; CI green 30s | — | 2026-12-11 by agent | — |
| #8 | UI plan, CI-aware protocol, dependabot | claude/opus | R1 codex/gpt-6 medium (docs-only) · cross · 1H/3M · 55k tok · CHANGES; R2 claude/sonnet fix check · $0.13 · all fixed, 2L · MERGE-OK | — | 2026-12-11 by agent | — |
| #10 | H2 analysis packet | claude/opus | R1 codex high · cross · 5H/10M · 122k; R2 codex medium · 63k · 7 not fixed + 2H new; R3 codex high · 81k · 3H new; arbiter claude/sonnet $0.13 → (b) one commit | — | 2026-12-11 by agent | #11 #12 #13 + new |
| #16 | UI1 visual language | claude/opus | R1 reviewer+security codex/gpt-6 high + 4 screenshots · cross · 1H/7M/5L · 124k tok · CHANGES; R2 codex medium + screenshots · 72k · 12/13 fixed, 1M partial + 1M/1L new · MERGE-OK | — | 2026-12-11 by agent | #17 |
| #18 | H2.5 effective context per client | claude/opus | R1 reviewer+security codex/gpt-6 high · cross · 1H/10M/3L · 127k tok · CHANGES; R2 codex medium · 69k · MERGE-OK but 6 not fixed → escalated; R3 codex medium · 53k · 0 C/H, 1 not fixed + 3M/2L new · CHANGES; arbiter claude/sonnet (inspected code) $0.17 → (a) merge | — | 2026-12-11 by agent | #19 |
| #20 | UI2 structure (clusters, semantic zoom, minimap, URL state, palette) | claude/opus | R1 reviewer+security codex/gpt-6 high + 5 screenshots · cross · 1H/11M/3L · 138k tok · CHANGES; R2 codex medium · 79k · MERGE-OK, 2 not fixed → escalated; R3 codex medium · 62k · all fixed, 3M/2L new → #21 · MERGE-OK | — | 2026-12-11 by agent | #21 |

## Notes and lessons

- **2026-12-11: self-review still caught real defects.** On #1, same-model reviewers caught a hook regression and a wrong scanner fix (the builder invented client semantics; the reviewer checked vendor docs). Grounding reviewers in sources beats trusting the builder's summary.
- **2026-12-11: weaker-reviewer case (#3).** Sonnet reviewing an Opus build found only Medium/Low. Each was valid and cheap to fix, but this is the case the owner flagged. Protocol v1 now makes R1 the strongest different-family model, with Sonnet limited to fix checks.
- **2026-12-11: ai-quota reading.** `headroom_pct` = what's left. Codex showed `low` with 92% left because the pace forecast was `will_run_out`. Policy at the time: Codex skipped while `low`. Superseded the same day by protocol rule 5 (use Codex when it has room: `ok`, or pace-only `low` with ≥ 30% headroom).
- **2026-12-11: tooling.** Codex project hooks in a git worktree are loaded from the **main checkout** (tested: hooks present only in the worktree → PreToolUse never fired). `scripts/codex-vetted` adds `--dangerously-bypass-hook-trust` only when the hook sources in the current and main checkout equal freshly fetched `origin/main` (byte check, not the index); no `--trust` (worktrees inherit the main checkout's folder trust). Background `tail -2` fails (that `tail` needs `-n 2`): harmless, but it marked two review runs as "failed".
- **2026-12-11: first cross-family deep review (#4).** Codex (high) on an Opus-written security wrapper found **5 High** that two Opus-authored passes had not considered (worktree vs main-checkout hook loading, extra hook sources, index-based checks fooled by assume-unchanged, persistent `--trust`). 72k Codex tokens. Strong early signal for protocol v1. Its PR comment first included the whole Codex transcript; fixed with `codex exec -o <file>` and a comment format rule.
- **2026-12-11: round cap hit on a security wrapper (#4).** Cross-family Codex kept finding real but increasingly narrow issues (each fix widened the surface: preserving cwd exposed nested layers). Total 180k Codex tokens over 3 rounds. Lesson: for security tooling, agree a **threat model before R1** and put it in the brief, so reviewer and author argue about the same scope; otherwise scope creeps every round.
- **2026-12-11: owner rule — agents decide.** Escalating the #4 deadlock to the owner was wrong for this experiment. Added the arbiter step: a third model weighs both positions and decides. First arbiter run (Sonnet, ~25 lines) took about a minute and produced concrete merge conditions.
- **2026-12-11: Codex guard live.** After the owner pulled the main checkout, `scripts/codex-vetted` ran Codex in an untrusted worktree without prompts, and the repo PreToolUse guard denied `git reset --hard HEAD` before git ran.
- **2026-12-11: GitHub scope breach.** The CI builder looked up action SHAs via `gh api` on `actions/*` repos, and a review brief invited the same. Both are outside the owner's psfranchi-only rule. Fix: a GitHub scope line in every brief (`review-protocol.md`, "Brief must include") and Dependabot (`.github/dependabot.yml`) for action pins.
- **2026-12-11: CI.** First run green in ~30 s. Reviewers now rely on CI for full test runs (only when both jobs passed on the reviewed head SHA; see `review-protocol.md`).
- **2026-12-11: PR #5 used all 3 rounds.** R2 caught an incomplete High fix (budget charged after skip checks) that the author reported as fixed — evidence the fix check is worth it; the cap held with no arbiter needed.
- **2026-12-11: cheap R2 for docs-only (#8).** R2 for a docs-only PR can use the cheaper same-vendor different model (Sonnet for an Opus build) at ~$0.13.
- **2026-12-11: PR #10 arbiter (b)** — first arbiter-capped build; redaction is best-effort defense-in-depth; remaining items #11–#15 as issues.
- **2026-12-11: screenshots in review (#16).** Codex reviewed the UI with the PNGs attached (`codex exec -i`) and flagged visual issues (label scale, overview legibility, glyph contrast) besides code; the orchestrator also inspected the PNGs before merge.
- **2026-12-11: arbiter inspected code (#18).** Unlike #10 (summary-only), the arbiter read the code and showed the remaining `size()` finding was latent (all output paths filter secrets). Arbiter briefs should require code inspection for security findings. Also: R1 on #18 found a pre-existing High (credential files missing from the central denylist) — reviews of new features also surface old gaps.
- **2026-12-11: escalation on MERGE-OK.** #18 and #20 both had R2 MERGE-OK with NOT FIXED items; one more author pass + R3 closed them all, and each R3 still found 3 new Mediums in the fix delta (fixes breed edge cases; diminishing returns after R3).
- **2026-12-11: quota floor.** Codex weekly headroom fell to 28% after ~1.2M review tokens overnight; per rule 5 the next R1 falls back to fresh-context Opus + Sonnet. ai-quota's `reason` text once disagreed with `headroom_pct` (17% vs 41%): trust the numeric field.

## Decisions (arbiter)

- **#4 · arbiter claude/sonnet · decision (a) accept live-edit risk.** Rationale: outside the guard's purpose (stop unreviewed hook changes arriving via branches); blast radius one session; (b) adds surface for a gap inside the threat model; (c) breaks unattended runs. Conditions met: pnpm check + shellcheck, wrapper smoke tests (clean → 0, touched hook → 1, `-C` → plain codex), accepted risk documented in AGENTS.md, follow-up issue opened.

## Owner follow-ups

- (none open; owner-only matters only: npm name/publish, license)

<details><summary>Superseded: #4 escalation text (before the arbiter rule)</summary>

- **#4 (codex-vetted):** one decision left. Hook files can still be edited *during* a running Codex session and later hook events run them; Codex rates accepting that as unreasonable. Options: (a) accept the risk (agents editing `.agents/hooks/` already need a reviewed PR to reach `main`); (b) keep the bypass but run hooks from a read-only snapshot (more code); (c) drop the bypass and approve hooks once per new worktree in the TUI. After deciding: merge #4 (or say so and the agents will).

</details>
