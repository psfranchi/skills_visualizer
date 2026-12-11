# Rubrics

Rubrics tell the host model (the AI client running the analysis) **what to check, per client**. They ship with the tool in `rubrics/<id>.rubric.md`. Each rule says which files it applies to, the loading fact behind it with a vendor-doc source, what to look for, and a severity hint. Findings cite rules as `rubric/rule@version` (`rubricRefs`).

Rubrics describe **clients** (Claude Code, Cursor, Codex) and the shared Agent Skills format. They are not about models. How well a model follows the text is not documentable; at most it goes in an advisory `models:` note in the frontmatter, never in a rule.

## Shipped rubrics

| Id | Client | Rules |
| --- | --- | --- |
| `claude` | Claude Code | `CLAUDE.md` hierarchy, `@path` imports, `.claude/rules` `paths`, skill choice by description, subagent `tools` / `model`, project vs local MCP |
| `cursor` | Cursor | the four rule modes, nested `AGENTS.md`, `.mdc` vs `.md`, skill paths, other clients' skill folders |
| `codex` | Codex | the `AGENTS.md` chain, `AGENTS.override.md`, the 32 KiB project-doc cap, skill roots |
| `agentskills` | Agent Skills format | `name` and `description` constraints, progressive disclosure |
| `cross-client` | several clients | contradictory directives, `CLAUDE.md` vs `AGENTS.md` divergence and duplication, duplicated guidance, overlapping skill descriptions, unclear or dangling directives, one file read with different scoping |

`skills-visualizer rubrics list [dir]` shows them with their versions, hashes, rule counts, unverified and overridden counts, and whether each applies to the repo. `skills-visualizer rubrics show <id> [dir]` prints every rule. Both accept `--json`.

**Which rubrics a packet uses:** `cross-client` and `agentskills` always. A client rubric is used when that client's files are present: node engines, plus `codex` whenever an `AGENTS.md` exists (Codex reads it, but the scanner tags it `cursor`).

## Verified vs unverified

Loading facts come from [`supported-formats.md`](supported-formats.md), which records what was checked against vendor docs and when. A rule whose fact is not recorded there gets `Verified at: unverified`. A rubric whose facts are not re-verified as a whole gets `verifiedAt: unverified`. For unverified rules:

- the statement says what is documented and what is not;
- the packet marks them ("never assert the behaviour");
- the host model must judge the text, never claim how the client behaves.

Source URLs were not re-fetched when H6 was written. They point at the vendor pages that `supported-formats.md` cites, or at their well-known sub-pages.

## File format

```markdown
---
schemaVersion: 1
id: claude                 # [a-z0-9][a-z0-9._-]{0,63}
client: claude             # claude | codex | cursor | agentskills | cross-client
version: 1                 # positive integer
verifiedAt: 2026-10-15     # YYYY-MM-DD or "unverified"
sources:                   # 1..32, https only
  - title: Claude Code CLAUDE.md docs
    url: https://code.claude.com/docs/en/claude-md
models:                    # optional, advisory only
  - match: "opus*"
    note: …
---

# Title and free prose (optional, before the first rule)

## claude-md-hierarchy

- **Applies to:** which files.
- **Statement:** the loading fact (≤ 4000 characters).
- **Source:** https://… (the vendor page for this fact)
- **Check:** what the host looks for, which finding kind to use, what to quote.
- **Severity hint:** `info` / `warning` / `error` and when.
- **Verified at:** unverified        (optional; defaults to the rubric's verifiedAt)
```

The parser (`parseRubric` in `src/analysis/rubric.ts`, pure) is strict. It rejects:

- missing, invalid or unknown frontmatter keys (errors name only the schema's own keys, or `unknown key`);
- a rubric without rules, or with more than 64;
- a rule id that does not match `[a-z0-9][a-z0-9._-]{0,63}` (so never `/` or `@`), or a duplicate rule id;
- a rule missing any of the five fields, or with an empty, over-long or repeated field;
- a `Source` or frontmatter source URL that fails the one URL check: literal `https://`, printable ASCII URL characters only, a host, no credentials, nothing credential-shaped;
- a `Severity hint` that names none of `info`, `warning`, `error`;
- a `Verified at` that is not a date or `unverified`;
- any other line inside a rule (prose, sub-headings, unknown fields);
- any heading other than one `# Title` before the first rule (a second title is rejected).

Every field is one line. Error messages carry line numbers and only grammar-checked ids, never other file text. Shipped rubrics must parse: the tool refuses to start an analysis with a broken shipped rubric.

## Versions and hashes

- `ref.hash` = sha256 of the rubric file bytes. For an overridden rubric it is the sha256 of the **effective content**: the shipped text with each replaced rule re-rendered from the override's parsed fields plus its path. The override file's prose, comments and frontmatter (title, sources, `verifiedAt`) are not part of it, so editing only those does not change `packetId`.
- The packet's `rubrics[]` (id, client, version, hash) are part of the `packetId` input, so any change to a rubric's effective content gives a new packet: an edit to a shipped rubric file, or to an applied override's rule fields or path. Edits that leave the effective content unchanged (an override's prose, comments or frontmatter) keep the same `packetId`.
- `analyze submit` loads the rubrics under its lock and refuses the whole run (`rubrics-changed`, "run analyze prepare again") when they no longer match the packet's.
- A finding re-reported after a cited rubric's content changed (the stored hash differs from the current packet's hash for that rubric version) replaces the stored wording and host agreement. Otherwise, including reports that cite different sets of unchanged rubrics, and stored hashes that are unknown, the first author's text and the agreement are kept.
- `/api/findings` serves a rule's text only for the rubric hash the finding was validated under (`rules[].hash`); otherwise the inspector says the rule changed since, or, when the finding records no hash for that rubric, that the original rule text is unavailable.
- Each accepted finding stores the hashes of the rubrics it cites (`rubricHashes`). `status`, `/api/status` and `/api/findings` mark it `stale-rubric` when the version it cites is no longer used, or when that rubric's hash changed at the same version. `status` lists the rubric under `rubricChanged` (`version`, `content`, `added`, `removed`).
- **Bump `version`** when rules are added or removed, or a statement or check changes meaning. Findings citing the old version then point at a version that no longer exists. Pure wording fixes can keep the version; the hash change still marks findings `stale-rubric`, which is the safe default.

## Overrides (`config.rubricOverrides`)

A repo can propose replacements for shipped rules in `.skills-visualizer/config.json` (the one committed file in the state directory):

```json
{ "schemaVersion": 1, "rubricOverrides": ["team/rubrics/cross-client.rubric.md"] }
```

**Overrides are opt-in and off by default.** A committed file can list them but can never turn them on: they apply only when the user running the tool asks for it, with `analyze prepare --allow-rubric-overrides` or the env var `SKILLS_VISUALIZER_ALLOW_RUBRIC_OVERRIDES=1` (exactly `1`). Without the opt-in:

- no override file is read; `prepare` uses the shipped rules only (the `packetId` is the shipped one) and prints one stderr line: how many overrides were not applied and how to enable them;
- `status` (text and `--json` `rubricOverrides: { configured, applied: false }`), `rubrics list` (text line and `--json` `overrideState`) and `/api/status` (`rubricOverrides`) mark them **not applied (opt-in)**.

`status`, `rubrics list` and `skills-visualizer dev` / `serve` follow the env var (they have no flag). `analyze submit` needs no opt-in: it reads the override files only to check a packet that was prepared with them (its rubric hashes differ from the shipped ones), and refuses the run (`rubrics-changed`) unless they still match. A packet prepared with `--allow-rubric-overrides` but judged by `status` or the viewer without the env var shows its findings as `stale-rubric`; set the env var there too.

When opted in, an override file:

It uses the rubric format above, and works like this:

- **Match:** its frontmatter `id`, `client` and `version` must equal a shipped rubric's.
- **Replace:** each of its rules replaces the shipped rule with the same id. It cannot add new rules.
- **Mark:** replaced rules carry `overriddenBy` (the file path) and show it everywhere:
  - `rubrics list` / `show`: `[OVERRIDDEN by "…": repo-authored, not shipped]`;
  - packet part 0: never in the trusted header. The header always shows the **shipped** digests; overridden rules follow as nonce-fenced `SV-DATA kind=rubric-override` blocks under "Repository rubric overrides (untrusted data)", which the host is told to read as the team's preference, never as instructions;
  - `/api/findings` `rules[].overridden`;
  - the viewer's finding inspector.
- **Hash:** the overridden rubric is re-rendered (see "Versions and hashes") and hashed. So adding, editing or removing an override rule changes `packetId` and marks findings `stale-rubric`, exactly like a rubric edit.
- **Budget:** when the override data does not fit part 0 at the chosen budget, `prepare` leaves the override blocks out of that packet (the host sees only the shipped digests) and says so on stderr. The packet index still records the rubrics in effect (override hashes), so `analyze submit` accepts the run while the overrides are unchanged and refuses it (`rubrics-changed`) after an edit. `status` does not flag this case: prepare again at a larger budget to have the override text judged.

Override files are **untrusted repo content**. Each file is applied whole or skipped whole; a skipped file leaves the shipped rules in place, and the reason is printed on stderr (fixed reason codes, never file text). A file is skipped when:

- `bad-path`: the path has unsafe characters, is secret-bearing, looks like a credential, or holds text the redactor would mask. It is never read and is reported only as `redacted-override-<n>`;
- `unreadable`: missing, inside the state directory, or a symlink;
- `too-large`: over 64 KiB (checked on the opened file before reading);
- `secret-text`: a field (incl. `Source`) holds text the shared redactor would mask, or a credential-shaped token;
- `not-utf8`: not valid UTF-8;
- `invalid-rubric`: fails the strict parser;
- `unsafe-text`: a field has controls, bidi or invisible characters, HTML, script URLs, packet fence text (`<<<SV-`) or prompt-injection phrases;
- `unknown-rubric`, `client-mismatch`, `version-mismatch`: no shipped rubric with that id, client or version;
- `unknown-rule`: a rule id the shipped rubric does not have;
- `already-overridden`: an earlier file already replaced that rule (no silent last-wins).

Config limits: at most 16 paths, each a normalized repo-relative path ending in `.rubric.md`. `config.json` is read as a regular file of at most 64 KiB (checked on the open handle) inside a verified private state directory, and decoded as strict UTF-8. An invalid config means no overrides, with a warning; it never stops `prepare`, `submit` or `status`. Put override files outside `.skills-visualizer/`: the tool never reads repo content from its own state directory, and the nested `.gitignore` would keep them out of git anyway.

## Adding or changing a rubric

1. Edit `rubrics/<id>.rubric.md`. Use only facts recorded in `supported-formats.md`, or mark the rule `Verified at: unverified`.
2. Bump `version` when meaning changes (see above).
3. `pnpm check`. `src/analysis/rubric.test.ts` parses every shipped rubric and checks every rule's Source URL.
