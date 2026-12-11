# H7 dogfood findings

What happened when real hosts ran the host-AI loop (`pnpm dogfood`, driver in `scripts/dogfood.mjs`) on this repository and on the seeded `conflicts-basic` fixture. Sanitized by hand and checked by `src/dogfood-findings.test.ts`: no run ids, tokens, URLs, machine names or absolute paths. Findings are AI annotations that were checked only for citation accuracy; hosts and models are self-reported.

## Setup and fallback

- Real Claude host: `claude -p` headless, model alias `sonnet`, started from the repo root, read-only tools plus the `pnpm -s sv status|analyze submit|report` commands the skill allows and an edit rule limited to the findings inbox, in `dontAsk` mode (anything else is denied, never prompted). The driver runs `analyze prepare` first; the host follows the skill from there and submits its own inbox.
- Real Codex host: implemented in the driver (`codex-vetted exec -s read-only`, the driver submits and allows one fix round) but **not run**. Codex plan headroom was 20% on 2026-12-11, below the floor, so the documented fallback applied: real Claude plus a scripted `fake-codex` (the canned Codex inbox from the e2e) on `conflicts-basic`, real Claude only on this repo. The real Codex run is tracked in a follow-up issue.
- Agreement: strict agreement (the same finding id reported by two hosts, shown as "2 hosts (self-reported)") is proven by the fake-host e2e. In real runs a host "found" a seeded issue when it has an accepted finding citing the same file pair.
- Viewer check: after each run the driver starts `view --annotations on` in the background, fetches `/api/findings` with the Bearer token, prints the per-host counts and always stops the server.

## Run 1: this repository, real Claude (Sonnet)

| Item | Result |
| --- | --- |
| Hosts | claude (self-reported), 1 real run that is counted |
| Accepted / rejected | 6 / 0 |
| Cost and effort | about 1.53 USD, 23 turns |
| `/api/findings` in the viewer | 6 findings, all from claude, all current |
| Seeded issues | none seeded here |

The earlier tries on this target were allowlist debugging, see "Driver lessons". One of them produced a partial inbox (5 accepted, 1 rejected: a title or rationale contained raw HTML, and findings are plain text); the counted run had no rejections.

Accepted findings, by severity then kind (all kind `contradiction`; every quote was verified against the cited file):

| Sev | Title (shortened) | Files | Assessment |
| --- | --- | --- | --- |
| warning | Builder agent forbids commit and push; AGENTS.md says the builder commits and pushes | `.claude/agents/builder.md`, `AGENTS.md` | True wording conflict; the repo documents the override, so it is deliberate drift in a generated file |
| warning | herdr-crew skill offers `--kind codex`; AGENTS.md says not to use it here | `.claude/skills/herdr-crew/SKILL.md`, `AGENTS.md` | True; override documented in AGENTS.md |
| warning | herdr-crew skill and clients doc say agents never merge or push; AGENTS.md has agents merge PRs | `.claude/skills/herdr-crew/SKILL.md`, `docs/clients.md`, `AGENTS.md` | True; override documented |
| warning | Workflow doc requires the user's OK before a fix pass; AGENTS.md sends Critical and High findings to the builder at once | `docs/workflow.md`, `AGENTS.md` | True; override documented |
| warning | debug-incident skill forbids auto-running reviewer, security and verifier; AGENTS.md workflow runs them | `.claude/skills/debug-incident/SKILL.md`, `AGENTS.md` | True; override documented |
| info | docs/clients.md says 00-contract is the only always-apply rule; 90-stack.mdc is also alwaysApply | `docs/clients.md`, `.cursor/rules/90-stack.mdc` | True and not covered by an override: the doc is out of date |

Reading: five of six are real contradictions between template text and this repo's documented project overrides (the tool cannot know an override is intended, only that two files disagree). One is a plain stale doc. No finding was invented or mis-cited. There were no false positives in the sense of wrong quotes, but the severity of the first five is arguably lower for a repo that states its overrides.

## Run 2: `conflicts-basic`, scripted Codex

| Item | Result |
| --- | --- |
| Host | fake-codex (canned inbox, self-reported client codex) |
| Accepted / rejected | 5 / 0 |
| `/api/findings` in the viewer | 5 findings, all from codex, all current |
| Seeded coverage (same file pair) | codex 5 of 5 (by construction) |

## Run 3: `conflicts-basic`, real Claude

Not completed. Two real runs were spent finding the allowlist syntax (see below) and produced no findings, which used the two-run cost cap for this target. Seeded-issue coverage of a real host on `conflicts-basic` is therefore still open; the next run needs the cap lifted by the owner.

## Driver lessons

- Permission rules for a path outside the working directory start with a double slash (`//` plus the path); a single slash is relative to the project root. Edit rules govern the Write tool too, so the inbox is allowed with one Edit rule; a Write rule alone did not match.
- In `dontAsk` mode a denied shell search (a host reaching for `rg`) makes some hosts give up on the allowed commands too. The brief now says: use Read only, ignore a denial, submit yourself.
- The skill works as written for a host on this repo; a host on another directory needs the directory argument in every command and the directory prefix on every state path (the brief states it).
- `.skills-visualizer/` was not git-ignored, so analysing this repo left untracked state in the checkout; it is ignored now.
