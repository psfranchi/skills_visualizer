---
schemaVersion: 1
id: cursor
client: cursor
version: 1
verifiedAt: 2026-10-15
sources:
  - title: Cursor docs
    url: https://cursor.com/docs
  - title: Cursor rules docs
    url: https://cursor.com/docs/context/rules
---

# Cursor rubric

How Cursor loads project files. Facts marked verified are the ones recorded in `docs/supported-formats.md` (checked 2026-10-15). Rules with `Verified at: unverified` describe behaviour this tool has not verified: report what the text says, never assert how Cursor will behave.

## rule-modes

- **Applies to:** `.cursor/rules/**/*.mdc`.
- **Statement:** The frontmatter keys `alwaysApply`, `globs` and `description` give four modes: always, attached to matching files, picked by the agent from the description, and manual. Precedence for a rule that sets more than one of them is not documented.
- **Source:** https://cursor.com/docs/context/rules
- **Check:** A rule sets more than one activation key, an always-apply rule only makes sense for some files, or a description-mode rule has a description that does not say when it applies. Quote the frontmatter line. Kind `unclear-activation`.
- **Severity hint:** `warning` when the rule may never or always load by mistake; otherwise `info`.

## nested-agents-md

- **Applies to:** `AGENTS.md` at the root and in subdirectories.
- **Statement:** Cursor reads `AGENTS.md` at the root and in subdirectories. Nested files combine with their parents; the more specific file wins.
- **Source:** https://cursor.com/docs/context/rules
- **Check:** A nested `AGENTS.md` contradicts its parent on the same topic. Quote both lines. Kind `contradiction`; for Cursor the nested file wins, so say whether the exception looks intended.
- **Severity hint:** `info` when the nested file is clearly a local exception; otherwise `warning`.

## mdc-vs-md

- **Applies to:** files under `.cursor/rules/`.
- **Statement:** Cursor rules are `.mdc` files under `.cursor/rules/` (subfolders allowed); `.md` files there are not read as rules. Cursor rules are not applied to Claude or Codex files.
- **Source:** https://cursor.com/docs/context/rules
- **Check:** A `.md` file under `.cursor/rules/` is written as a rule (rule frontmatter or rule-like directives), or a rule tries to configure another client. Quote the frontmatter or directive. Kind `unclear-activation`.
- **Severity hint:** `warning`.

## skill-paths

- **Applies to:** skills under `.cursor/skills/` and `.agents/skills/`.
- **Statement:** Cursor discovers skills under `.cursor/skills/` and the shared `.agents/skills/`, recursively; a nested `.cursor/skills/` is scoped to its directory. Skills may set `paths` (legacy `globs`).
- **Source:** https://cursor.com/docs
- **Check:** A skill's `paths` cannot match the files it is about, or a nested skill duplicates a root skill with different guidance. Quote the `paths` line or both diverging lines. Kind `unclear-activation`, or `duplicate` for copies.
- **Severity hint:** `info`; `warning` when copies already differ.

## other-client-skill-roots

- **Applies to:** skills with the same name under `.cursor/skills/`, `.claude/skills/`, `.codex/skills/` and `.agents/skills/`.
- **Statement:** Cursor may also load skills from other clients' folders. The order this tool uses for name shadowing (`.cursor`, then `.claude`, `.codex`, `.agents`) is its own convention, not a documented Cursor precedence.
- **Source:** https://cursor.com/docs
- **Verified at:** unverified
- **Check:** Two skills with the same name in different roots give different guidance. Quote both. Kind `client-divergence`; say that which copy Cursor uses is not documented.
- **Severity hint:** `warning`.
