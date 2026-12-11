---
schemaVersion: 1
id: cross-client
client: cross-client
version: 1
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

# Cross-client rubric (minimal, H2)

Shipped with Skills Visualizer so the analysis loop works end to end. H6 completes per-client coverage. Loading facts below are the ones recorded in `docs/supported-formats.md` (verified 2026-10-15); do not assume other loading behaviour.

## contradictory-directives

- **Applies to:** instruction files (`AGENTS.md`, `CLAUDE.md`) and always-apply rules that one client loads together.
- **Statement:** Cursor combines nested `AGENTS.md` files with their parents (the more specific file wins); Codex reads `AGENTS.md` as project guidance; Claude Code reads `CLAUDE.md`. Files one client loads together reach the model as one context, so opposite directives on the same topic leave the model to pick one.
- **Source:** https://learn.chatgpt.com/docs/agent-configuration/agents-md
- **Check:** Two loaded-together files give opposite instructions on the same topic (e.g. "always use npm" vs "never use npm"). Quote both directives verbatim. Kind `contradiction` (or `conflict` when both can be followed only partly). List only clients that load both files.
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
- **Check:** Substantially the same instruction text appears in both files. Quote one representative line from each. Kind `duplicate`. Skip pairs already reported by deterministic diagnostics (`duplicate-instruction`, `near-duplicate-instruction`, `rule-duplicates-agents-md`) unless you add something they miss.
- **Severity hint:** `info`; `warning` when the copies already differ.

## overlapping-skill-descriptions

- **Applies to:** skills one client discovers together.
- **Statement:** Agent Skills are selected by their `description`; overlapping descriptions make the choice ambiguous.
- **Source:** https://agentskills.io/specification
- **Check:** Two skills loaded by the same client describe the same trigger. Quote both descriptions. Kind `activation-ambiguity`.
- **Severity hint:** `warning`.

## unclear-or-dangling

- **Applies to:** any packed file.
- **Statement:** Instructions are only useful when the model can tell when they apply and what they point to.
- **Source:** https://agentskills.io/specification
- **Check:** A directive whose trigger is unclear (kind `unclear-activation`) or that relies on a file, tool or command that the packet shows does not exist (kind `dangling-intent`). Quote the directive.
- **Severity hint:** `info`.
