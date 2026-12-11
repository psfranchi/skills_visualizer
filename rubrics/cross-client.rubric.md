---
schemaVersion: 1
id: cross-client
client: cross-client
version: 2
verifiedAt: 2026-10-15
sources:
  - title: Claude Code CLAUDE.md docs
    url: https://code.claude.com/docs/en/claude-md
  - title: Codex AGENTS.md docs
    url: https://learn.chatgpt.com/docs/agent-configuration/agents-md
  - title: Cursor docs
    url: https://cursor.com/docs
  - title: Agent Skills specification
    url: https://agentskills.io/specification
---

# Cross-client rubric

Questions that involve more than one client. Per-client loading facts live in the `claude`, `cursor`, `codex` and `agentskills` rubrics. Loading facts below are the ones recorded in `docs/supported-formats.md` (verified 2026-10-15); do not assume other loading behaviour.

## contradictory-directives

- **Applies to:** instruction files (`AGENTS.md`, `CLAUDE.md`) and always-apply rules that one client loads together.
- **Statement:** Cursor combines nested `AGENTS.md` files with their parents, and the more specific file wins (documented precedence). Codex combines its `AGENTS.md` chain from the root down. Claude Code reads `CLAUDE.md`. Where no documented precedence settles two opposite directives that one client loads together, the model is left to pick one.
- **Source:** https://learn.chatgpt.com/docs/agent-configuration/agents-md
- **Check:** Two files in one client's stack in part 0 give opposite instructions (e.g. "always use npm" vs "never use npm"). Quote both. Kind `contradiction` (`conflict` if partly compatible); `clients` = clients whose stack holds both. If documented precedence decides it (nested Cursor `AGENTS.md`), say so and lower the severity.
- **Severity hint:** `error` when the directives cannot both be followed; otherwise `warning`.

## client-divergence

- **Applies to:** `CLAUDE.md` vs `AGENTS.md` (and their nested copies).
- **Statement:** Claude Code reads `CLAUDE.md`; Cursor and Codex read `AGENTS.md`. The same project therefore gives different instructions per client when the two files disagree or one omits guidance the other has.
- **Source:** https://code.claude.com/docs/en/claude-md
- **Check:** The same intent is stated differently, or only for some clients, across `CLAUDE.md` and `AGENTS.md`. Quote the diverging lines. Kind `client-divergence`; `clients` = the clients that get the different instruction.
- **Severity hint:** `warning`; `info` when the difference looks intended (client-specific notes).

## duplicated-guidance

- **Applies to:** any two packed files.
- **Statement:** Guidance kept in two files drifts when only one copy is edited.
- **Source:** https://code.claude.com/docs/en/claude-md
- **Check:** Substantially the same instructions in both files. Quote one line from each. Kind `duplicate`. Skip pairs the deterministic duplicate diagnostics already report unless you add something.
- **Severity hint:** `info`; `warning` when the copies already differ.

## overlapping-skill-descriptions

- **Applies to:** skills that one client is documented to discover together (the same skill root, or Cursor's `.cursor/skills/` with `.agents/skills/`, or Codex's `.codex/skills/` with `.agents/skills/`).
- **Statement:** Clients choose a skill from its `description`; that selection is model behaviour and not verified here. Overlapping descriptions within one client's skill roots can make the choice ambiguous.
- **Source:** https://agentskills.io/specification
- **Verified at:** unverified
- **Check:** Two skills in roots one client discovers together claim the same trigger. Quote both descriptions. Kind `activation-ambiguity`; `clients` = that client only. Skills in different clients' folders are at most `duplicate`.
- **Severity hint:** `warning`.

## unclear-or-dangling

- **Applies to:** any packed file.
- **Statement:** Instructions are only useful when the model can tell when they apply and what they point to.
- **Source:** https://agentskills.io/specification
- **Check:** A directive whose trigger is unclear (kind `unclear-activation`) or that relies on a file, tool or command that the packet shows does not exist (kind `dangling-intent`). Quote the directive.
- **Severity hint:** `info`.

## same-file-different-scoping

- **Applies to:** files that more than one client reads: `AGENTS.md` (Cursor, Codex) and skills under `.agents/skills/` (Cursor, Codex).
- **Statement:** Cursor combines nested `AGENTS.md` files and lets the more specific one win; Codex reads one file per directory from the root down and stops at a size cap. The same file can therefore reach the two clients with different scope.
- **Source:** https://learn.chatgpt.com/docs/agent-configuration/agents-md
- **Check:** Guidance in a shared file only works under one client's scoping (e.g. relies on a nested file winning, or sits past the Codex cap). Quote it. Kind `client-divergence`.
- **Severity hint:** `warning`; `info` when the effect is minor.

## claude-md-agents-md-duplication

- **Applies to:** `CLAUDE.md` and `AGENTS.md` at the same or overlapping scopes.
- **Statement:** Claude Code reads `CLAUDE.md`; Cursor and Codex read `AGENTS.md`. Projects that keep both often copy text between them, and copies drift when only one is edited.
- **Source:** https://code.claude.com/docs/en/claude-md
- **Check:** `CLAUDE.md` copies part of `AGENTS.md` (or the reverse). Quote one line from each. Kind `duplicate`; skip pairs the deterministic duplicate diagnostics report unless the copies now differ.
- **Severity hint:** `info`; `warning` when the copies already differ.
