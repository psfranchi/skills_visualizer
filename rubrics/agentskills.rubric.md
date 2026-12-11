---
schemaVersion: 1
id: agentskills
client: agentskills
version: 1
verifiedAt: unverified
sources:
  - title: Agent Skills specification
    url: https://agentskills.io/specification
---

# Agent Skills rubric

The shared `SKILL.md` format, for every client that reads it. This tool verified the skill shape (a folder with a `SKILL.md` that has `name` and `description` frontmatter) on 2026-10-15; the limits and loading model below have not been re-verified, so treat them as hints and quote the text, never the rule.

## name-constraints

- **Applies to:** the `name` frontmatter key of every `SKILL.md`.
- **Statement:** The specification describes `name` as short, lowercase letters, digits and hyphens (no leading, trailing or doubled hyphens), and matching the skill's folder name.
- **Source:** https://agentskills.io/specification
- **Check:** A skill `name` breaks this form or differs from its folder name. Quote the `name` line. Kind `unclear-activation`.
- **Severity hint:** `info`.

## description-constraints

- **Applies to:** the `description` frontmatter key of every `SKILL.md`.
- **Statement:** The specification requires a `description` (bounded in length) that says what the skill does and when to use it; clients pick skills by it.
- **Source:** https://agentskills.io/specification
- **Check:** A description that does not say when to use the skill, or that is so broad it matches most requests. Quote the description. Kind `unclear-activation`.
- **Severity hint:** `info`; `warning` when it would match most requests.

## progressive-disclosure

- **Applies to:** `SKILL.md` bodies and the files they reference.
- **Statement:** Clients load only `name` and `description` up front; the body loads when the skill is used, and referenced files only when needed.
- **Source:** https://agentskills.io/specification
- **Check:** A skill body holds rules meant to apply all the time (they only load with the skill; kind `unclear-activation`), or it points to a bundled file that is not in the inventory (kind `dangling-intent`). Quote the line.
- **Severity hint:** `info`; `warning` for always-on rules hidden in a skill.
