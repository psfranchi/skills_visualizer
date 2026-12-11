---
schemaVersion: 1
id: claude
client: claude
version: 1
verifiedAt: 2026-10-15
sources:
  - title: Claude Code CLAUDE.md docs
    url: https://code.claude.com/docs/en/claude-md
  - title: Claude Code .claude directory docs
    url: https://code.claude.com/docs/en/claude-directory
  - title: Claude Code skills docs
    url: https://code.claude.com/docs/en/skills
  - title: Claude Code subagents docs
    url: https://code.claude.com/docs/en/sub-agents
  - title: Claude Code MCP docs
    url: https://code.claude.com/docs/en/mcp
---

# Claude Code rubric

How Claude Code loads project files. Facts marked verified are the ones recorded in `docs/supported-formats.md` (checked 2026-10-15). Rules with `Verified at: unverified` describe documented features whose exact loading behaviour this tool has not verified: report what the text says, never assert how Claude Code will behave.

## claude-md-hierarchy

- **Applies to:** `CLAUDE.md` and `.claude/CLAUDE.md` at the repo root and in nested project scopes.
- **Statement:** Claude Code reads a project `CLAUDE.md` or `.claude/CLAUDE.md` at the root and at nested scopes. Having both files at one scope, and the order between scopes, are not documented in what this tool verified.
- **Source:** https://code.claude.com/docs/en/claude-md
- **Check:** Two `CLAUDE.md` files that Claude Code reads for the same directory (both locations at one scope, or a nested file and its parent) give opposite or diverging guidance on the same topic. Quote both lines. Kind `contradiction` or `conflict`; `clients: ["claude"]`. Do not claim which file wins.
- **Severity hint:** `error` when both cannot be followed; otherwise `warning`.

## claude-md-imports

- **Applies to:** `@path` mentions in `CLAUDE.md` and in the files it imports.
- **Statement:** `CLAUDE.md` can import other files with `@path` mentions. This tool lists imports up to 5 hops but has not verified the loading rules.
- **Source:** https://code.claude.com/docs/en/claude-md
- **Verified at:** unverified
- **Check:** An imported file contradicts the importing file (kind `contradiction`), or an `@path` import names a file that is not in the inventory (kind `dangling-intent`). Quote the import line and, for a contradiction, the opposing line.
- **Severity hint:** `warning` for a contradiction; `info` for a missing import target.

## claude-rules-paths

- **Applies to:** `.claude/rules/**/*.md`.
- **Statement:** Claude Code documents rule files in `.claude/rules/`; a `paths` frontmatter key limits a rule to matching files. This tool lists them without verified activation semantics.
- **Source:** https://code.claude.com/docs/en/claude-directory
- **Verified at:** unverified
- **Check:** A rule whose `paths` cannot match the files it talks about (kind `unclear-activation`), or a rule that contradicts `CLAUDE.md` for the same files (kind `contradiction`). Quote the `paths` line or both directives.
- **Severity hint:** `info` for activation doubts; `warning` for a contradiction.

## skill-invocation-by-description

- **Applies to:** `.claude/skills/**/SKILL.md`.
- **Statement:** Claude Code discovers skills under `.claude/skills/` (verified). Which skill runs for a request depends on its `description`; that selection is model behaviour and not verified here.
- **Source:** https://code.claude.com/docs/en/skills
- **Verified at:** unverified
- **Check:** A Claude skill whose `description` does not say when to use it (kind `unclear-activation`), or two Claude skills whose descriptions claim the same trigger (kind `activation-ambiguity`). Quote the description lines.
- **Severity hint:** `warning` for two skills with the same trigger; `info` for a vague description.

## subagent-tools-model

- **Applies to:** `.claude/agents/*.md`.
- **Statement:** Claude Code discovers subagents in `.claude/agents/` (verified). Their frontmatter can set `tools` and `model`; how omitted or unknown values behave is not verified here.
- **Source:** https://code.claude.com/docs/en/sub-agents
- **Verified at:** unverified
- **Check:** The subagent body tells it to use a tool or command that its own `tools` list leaves out, or its instructions contradict the `CLAUDE.md` it works under. Quote the `tools` line and the instruction. Kind `conflict` (or `dangling-intent` when only one file is involved).
- **Severity hint:** `warning`.

## project-vs-local-mcp

- **Applies to:** instructions that name MCP servers or MCP tools.
- **Statement:** Claude Code has project-scoped MCP servers (shared in the repo) and local or user scopes kept outside the repo. Servers outside the repo are invisible to this tool, and MCP configs are never quoted.
- **Source:** https://code.claude.com/docs/en/mcp
- **Verified at:** unverified
- **Check:** An instruction relies on an MCP server or tool that no packed MCP config defines. Quote the instruction (never the MCP config). Kind `dangling-intent`; say that it may be configured outside the repo.
- **Severity hint:** `info`.
