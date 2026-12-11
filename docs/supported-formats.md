# Supported formats

What the scanner reads for each AI engine. Verified against [Cursor docs](https://cursor.com/docs), [Claude Code docs](https://code.claude.com/docs), [Codex / ChatGPT agent docs](https://learn.chatgpt.com/docs), and the [Agent Skills specification](https://agentskills.io/specification) (checked 2026-10-15). Scanning never writes files and never executes anything (no scripts, no MCP servers).

Every graph node carries an **`engine`** attribute: `cursor` | `claude` | `codex` | `shared`. Adapters run together (`SUPPORTED_ADAPTERS = cursor, claude, codex`) and merge into one graph with path-based IDs.

## Cursor

**Engine tag:** `cursor` (`.agents` skills are `shared`).

### Verified

- **`AGENTS.md`:** at the repo root and in any subdirectory. Nested files combine with their parents; the more specific file wins. Tagged `engine: cursor` (also consumed by Codex as project guidance — same file, one node).
- **Rules:** `.cursor/rules/**/*.mdc` only (subfolders allowed; `.md` ignored). Frontmatter: `description`, `globs`, `alwaysApply` → four activation modes. `@file` mentions are explicit edges. **Not** applied to Claude/Codex files.
- **Skills:** `.cursor/skills/` and `.agents/skills/` (shared), walked recursively. Nested `.cursor/skills/` is scoped to that directory. Agent Skills + Cursor extras (`paths` / legacy `globs`, etc.). **Editable:** discovered `SKILL.md` only.
- **Subagents:** `.cursor/agents/*.md`.
- **MCP:** `.cursor/mcp.json` only (stdio / remote; secrets redacted).

### Not verified / diagnostics only

- Nested `.cursor/rules/` or `.cursor/agents/`; `AGENTS.md` case variants; rule `@path` base ambiguity; `mcp.json` comments; Cursor runtime attach beyond discovered-path glob matching.

### How the scanner treats Cursor (M1 + P1)

- **Edges:** Markdown links / `@mentions` explicit; backtick paths inferred; rule `globs` / skill `paths` → derived `applies-to` (`linkKind: glob-apply`) against the scan path list (caps + warnings as in P1).
- Near misses are diagnostics, not nodes. Symlinks skipped; files over 1 MB skipped; binary UTF-8 failures diagnosed.

## Claude

**Engine tag:** `claude`. Verified against [Claude Code memory / CLAUDE.md docs](https://code.claude.com/docs/en/claude-md) and [`.claude` directory docs](https://code.claude.com/docs/en/claude-directory).

### Verified

- **`CLAUDE.md`:** project root `CLAUDE.md` or `.claude/CLAUDE.md` (and nested project scopes). Parsed as `instruction` with reference edges and scope `applies-to` — **not** Cursor rule activation.
- **Skills:** `.claude/skills/**/SKILL.md` (Agent Skills shape; editable like other skills).
- **Subagents:** `.claude/agents/*.md`.

### Not given Cursor semantics

- **`.claude/rules/*`:** documented by Claude Code but surfaced as `unverified-claude-rules` diagnostics only — no `activation` / Cursor glob modes.
- User-level `~/.claude`, hooks, settings.json, auto-memory: not read.

## Codex

**Engine tag:** `codex`. Skills/agents under `.codex/` are discovered. Repo `AGENTS.md` is owned by the Cursor adapter (Codex also reads it per [Codex AGENTS.md docs](https://learn.chatgpt.com/docs/agent-configuration/agents-md)); no separate Codex-only instruction filename is given extra semantics in-repo. User-level `~/.codex` is not read.

### Verified (this pass)

- **Skills:** `.codex/skills/**/SKILL.md`.
- **Subagents:** `.codex/agents/*.md`.

### Shared / elsewhere

- **`.agents/skills`:** tagged `engine: shared` (Cursor adapter discovery; used by Codex skill layouts too).

## Cross-engine

- **Shadowing:** same agent or skill **name** at repo scope across roots → `agent-shadowed` / `skill-shadowed` warnings. Precedence: `.cursor` > `.claude` > `.codex` > `.agents`.
- **UI:** toolbar engine chips (All / Cursor / Claude / Codex); node badges and graph stroke tint by engine; legend lists engines.
- **Edit policy:** unchanged — any discovered editable `SKILL.md` via `adapter.editable()`, hash-checked apply.

## Conflict checks (H1, deterministic)

Zero-token diagnostics computed from file text after parsing (`src/scanner/conflicts.ts`, pure). They state facts about the text (duplication, size, overlap); they never judge meaning — e.g. "always use npm" vs "never use npm" is **not** flagged here (host-AI phase). "Instruction-like" = `instruction` nodes (`AGENTS.md`, `CLAUDE.md`) plus Cursor rules with `alwaysApply: true`. Pair diagnostics sit on the later path (sorted) and name the other file. Matching is case-insensitive on Unicode words (letters, digits and combining marks, NFC-normalized so NFC and NFD spellings match; spans still point into the original text); frontmatter is ignored for text comparison, using the same frontmatter range as the Markdown parser (so empty frontmatter followed by a `---` divider keeps the body).

| Code | Severity | Fires when | Span |
| --- | --- | --- | --- |
| `duplicate-instruction` | warning | Two instruction-like files are byte-identical (same SHA-256). | — |
| `near-duplicate-instruction` | warning | Two instruction-like files (not byte-identical, each ≥ 10 shingles) have 5-word shingle Jaccard **≥ 0.6**. | First shared shingle |
| `similar-skill-descriptions` | warning | Two skills with **different names** have `description` token-set Jaccard **≥ 0.6** (common stopwords dropped, ≥ 3 tokens each) **and one client loads both** — a shared client and overlapping skill scopes (either contains the other; sibling nested `.cursor/skills` folders do not load together) (skill roots: `.cursor` → Cursor; `.agents` → Cursor, Codex; `.claude` → Claude; `.codex` → Codex, per the sections above) — activation may be ambiguous. Same-name skills are `skill-shadowed` instead. | Parsed `description` key (quoted / indented keys included) |
| `similar-skill-descriptions-cross-client` | info | Same overlap, but no client loads both skills (e.g. `.cursor` vs `.claude`, or sibling scopes): textual similarity only, not activation ambiguity. | Parsed `description` key |
| `rule-duplicates-agents-md` | warning | An always-apply rule shares **≥ 2** body lines of **≥ 40** characters (after NFC, trimming list/heading markers, collapsing whitespace, lowercasing) with an `AGENTS.md` whose directory overlaps the rule's scope (either contains the other — e.g. a root rule and a nested `packages/x/AGENTS.md`). Reports textual overlap (kept twice, can drift); it does not claim both are in context at once. Skipped when the pair is already a (near-)duplicate. | First shared line in the rule |
| `codex-project-doc-cap` | warning | The Codex project-doc chain from the root down to a directory first exceeds **32 768 bytes** (Codex `project_doc_max_bytes` default). Per directory the first non-empty of `AGENTS.override.md`, `AGENTS.md` counts (an override replaces `AGENTS.md` there; empty files are skipped). Raw file bytes, joining blank lines not counted; a chain exactly at 32 768 bytes is not flagged. Sits on the crossing file (an override has a path but no node). | — |
| `codex-project-doc-cap-incomplete` | info | A chain's `AGENTS.override.md` / `AGENTS.md` exists but was not read (e.g. skipped by the source as over 1 MiB, or unreadable): its size is unknown, so the cap is not evaluated for that directory and below. Reported once, on the unread file. | — |
| `conflict-checks-capped` | info | A work limit was hit (see below); names the check and what was cut. No path. | — |
| `glob-no-match` (P1, existing) | warning | A rule `globs` / skill `paths` pattern matches no discovered file. | — |

**Work limits (deterministic):** each pairwise check (`near-duplicate-instruction`, `similar-skill-descriptions`, `rule-duplicates-agents-md`) visits at most **10 000** pairs in sorted path order — every visited pair counts, including ones then skipped (same name, disjoint scope, already duplicates), so enumeration is bounded; each code keeps at most **100** diagnostics (first in that order). Text comparisons (near duplicates, rule lines) skip files over **32 KiB** (exact duplicates still use the content hash; such an `AGENTS.md` usually also hits the Codex cap). Each hit limit adds one `conflict-checks-capped` info diagnostic; the size cutoff adds one with the number of files skipped.

**Codex cap source:** [Codex AGENTS.md docs](https://learn.chatgpt.com/docs/agent-configuration/agents-md) (checked 2026-12-11): "In each directory along the path, it checks for AGENTS.override.md, then AGENTS.md, then any fallback names", "Codex includes at most one file per directory", "Codex uses only the first non-empty file at this level", and Codex "skips empty files and stops adding files once the combined size reaches the limit defined by `project_doc_max_bytes` (32 KiB by default)". `AGENTS.override.md` is not a graph node; the scanner only reads its size for this check ("empty" = 0 bytes). Not modelled: a user-configured limit (`~/.codex/config.toml` is not read), `project_doc_fallback_filenames`, the global `~/.codex/AGENTS.md`, and whether the crossing file is truncated or dropped (the docs do not say).

## Effective context (H2.5)

`skills-visualizer context [dir] --client <claude|codex|cursor> [--at <path>]` and `GET /api/context?client=&dir=` list, per client and directory, the files that client loads there, in stack order (`src/analysis/context-stack.ts`, pure). `--at` is repo-relative; a file means its directory. Each layer has `load` (`always` · `conditional` = only on a trigger: matching file, description, mention, on-demand skill · `excluded` = on disk but not loaded here), `verified` (true only when this page states the fact), and `docRef` (the section of this page it comes from); unverified layers always carry a `note`. Skills add `discoveryVerified` (discovery at that root is documented); their `verified` is always false, since when a skill body loads and precedence among skills are not documented. The response also says whether the **order** is documented (Codex: project docs only). Response schema: `ContextResponseSchema` in `src/analysis/schema.ts`. `GET /api/context/matrix` (viewer, UI3) folds the same stacks over every stack directory (`contextDirs`) into one row per agent file and client: the strongest load (always > conditional > excluded > none), whether a layer at that load is verified, and in how many directories it loads (`ContextMatrixResponseSchema`, `src/analysis/context-matrix.ts`); it states nothing a stack does not.

| Client | Layers, in order | Verified | Not verified (`verified: false`, listed with a note) |
| --- | --- | --- | --- |
| Claude | `CLAUDE.md` / `.claude/CLAUDE.md` whose scope contains the directory, root first, each followed by its `@imports`; then `.claude/rules/**/*.md`; then skills | `<scope>/CLAUDE.md` or `<scope>/.claude/CLAUDE.md` (root and nested scopes) when only one of the two exists | Both locations at one scope (the docs say "or"; a diagnosed, unlisted sibling counts); any other `CLAUDE.md` location; `@import` loading; `.claude/rules` (with `paths` frontmatter → `conditional`); the relative order |
| Codex | Per directory root → target, the first non-empty of `AGENTS.override.md`, `AGENTS.md` (the other is `excluded`), until the combined size reaches 32 768 bytes; then skills | Override first / one file per directory / empty skipped / once the chain has reached 32 768 bytes nothing more is added (`excluded`); the project-doc order | The file that crosses the cap (truncated or dropped is undocumented); a file that exists but was not read as UTF-8 (too large — found via scanner diagnostics too —, unreadable, or invalid UTF-8; its size is not counted), the file it may shadow, and files below it while the cap is not yet reached |
| Cursor | `AGENTS.md` root → target (the more specific wins); then `.cursor/rules` by mode — always-apply (`always`), globs matching a scanned file at or below the directory (matched against the full listing, bounded), description, manual (all `conditional`; glob rules with no match there are left out); then skills | AGENTS.md nesting; a rule whose single activation field gives its mode | Rules that set more than one of `alwaysApply: true`, `globs`, `description` (precedence undocumented; a `globs` + `description` rule is listed even when its globs match nothing here); nested `.cursor/rules`; glob match not determined within the work/pattern limits; the order of rules and skills relative to `AGENTS.md` |

**Claude `@imports`** (all unverified): prose `@path` mentions (not code), resolved relative to the importing file, depth-first up to 5 hops; a file is listed once but re-expanded when reached by a shorter route; a scoped `CLAUDE.md` of the same stack is never turned into an import. Only Markdown targets are read and expanded (never MCP configs or other files). Per stack, at most 64 files and 1 MiB are read (the listed size is checked before reading) and 2 000 references resolved (cut before resolving); hitting a budget skips further expansion and adds a note. A Markdown import that cannot be decoded keeps an "could not be read" note. Unresolved, out-of-repo and secret-bearing references are only counted in a note, never echoed.

Secret-bearing paths are never read or listed. User-level config is not modelled. The analysis packet's `stacks` keep only layers that are `always`, `verified` and graph nodes, and each stack carries `orderVerified` (part 0: `order=documented|undocumented`); pairs within one stack get the `same-stack` reason (one pass per distinct member set, at most 50 000 pair visits).

## Not read (all engines)

Secret-bearing files (one denylist, `src/core/secret-paths.ts`: `.env*`, keys and certificates, `credentials*`, `.claude/settings*.json`, `.claude/.credentials.json`, `.codex/config.toml`, `.codex/auth.json`, `.gemini/settings.json`, `.gemini/oauth_creds.json`, …) are denied before any read: the scanner may show a linked one as a node, but never reads or hashes it, and no route serves it.

User-level config (`~/.cursor`, `~/.claude`, `~/.codex`), hooks, commands, `.gitignore` (fixed ignore list: `node_modules`, `.git`, `dist`, `build`, `coverage`, `.next`, `.venv`, `vendor`, `.agentic` — agentic_base installer state such as `.agentic/backup/`).
