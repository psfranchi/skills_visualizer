# Skills Visualizer

Local tool that turns a repo’s **agent configuration** into an interactive graph across **Cursor, Claude, and Codex**: skills, rules/instructions, subagents, `AGENTS.md` / `CLAUDE.md`, MCP — with provenance on every edge, engine tags + filters, and safe raw edits to `SKILL.md` (diff → hash-checked apply → rescan).

---

## This repo is an experiment

**Governance is handed to the AI crew end-to-end.** A human set the goal and constraints; agents plan, implement, review, verify, commit, and (for this GitHub remote only) push. The owner does not gate each milestone or approve every command.

That is intentional: this project is a live test of **fully autonomous agentic development** on a real product, not a demo scaffold.

| Who | Role here |
| --- | --- |
| Human | Product intent, hard safety rails (hooks, no force-push elsewhere), occasional blocking decisions |
| Default chat agent | **Orchestrator only** — routes work, does not write app code |
| `explorer` / `planner` / `builder` / `reviewer` / `security` / `verifier` | Search, plan, implement + commit, adversarial review, security pass, prove acceptance |

Playbooks and contracts live in [`AGENTS.md`](AGENTS.md) and [`.cursor/`](.cursor/). Local git commits are conventional and trailer-free; agents may push **only** to [`psfranchi/skills_visualizer`](https://github.com/psfranchi/skills_visualizer) (force-push and other remotes stay blocked).

If you fork this for a normal human-driven workflow, treat the “Project overrides” section in `AGENTS.md` as optional experiment policy — not as the default for every repo.

---

## What it does

1. **Scan** Cursor, Claude, and Codex surfaces into one versioned graph JSON with explicit / derived / inferred evidence and per-node `engine` tags.
2. **View** the full picture in the browser (D3 + Dagre): filter by engine or kind, inspect attributes, jump to source ranges, pin layout.
3. **Edit** discovered `SKILL.md` files when writes are enabled: preview unified diff + diagnostics + edge impact, then apply only if the content hash still matches.

Designed **local-first** (`127.0.0.1`); a later hosted/upload mode is not built yet, but I/O goes through a `FileSource` so that path stays open. Scanning never executes skills, scripts, or MCP servers. MCP secret values are redacted and must not appear in graph JSON, API responses, or the UI.

Formats: [`docs/supported-formats.md`](docs/supported-formats.md). MVP plan (M0–M3 done): [`docs/mvp-plan.md`](docs/mvp-plan.md). Post-MVP roadmap: [`docs/post-mvp-plan.md`](docs/post-mvp-plan.md).

---

## Requirements

- **Node** `24.22.0` (see `.nvmrc`; `nvm use`)
- **pnpm** `12.11.2` (Corepack: `corepack enable`)

```bash
pnpm install
```

---

## Run

```bash
# Dev (Vite + API on loopback)
pnpm dev [dir]          # default dir: current repo
pnpm dev . --port 5320

# Production-ish: build UI, then serve
pnpm build
pnpm start [dir]

# Graph JSON only (no UI)
pnpm scan <dir> [--out graph.json]

# Host-AI analysis packet (H2; written to <dir>/.skills-visualizer/packet/)
pnpm exec tsx src/cli/main.ts analyze prepare [dir] [--budget 40000] [--max-pairs 200] [--changed-only]

# Submit the host's findings (H3): validate every citation, merge into <dir>/.skills-visualizer/results/
# (read back via GET /api/findings and GET /api/graph?annotations=1)
pnpm exec tsx src/cli/main.ts analyze submit <file|-> [dir]

# Effective context (H2.5): what a client loads when working at a path (JSON; also GET /api/context?client=&dir=)
pnpm exec tsx src/cli/main.ts context [dir] --client claude|codex|cursor [--at src/foo]

# Staleness (H5): has anything changed since the last analysis? No network, no model, no writes.
# Exit 0 up to date · 3 stale, never analysed, or files left unanalysed · 2 usage · 1 error
# (also GET /api/status; the viewer shows it as a banner while AI annotations are on)
pnpm exec tsx src/cli/main.ts status [dir] [--json]

# Report (H7): Markdown of the findings (dismissed hidden, stale marked) at <dir>/.skills-visualizer/report.md;
# stdout is a JSON summary. Exit 0 up to date, 3 otherwise (the report is written either way)
pnpm exec tsx src/cli/main.ts report [dir]

# View (H7): serve the built UI (run `pnpm build` first) in the foreground; the URL goes to stderr
pnpm exec tsx src/cli/main.ts view [dir] [--port <n>] [--annotations on|off]

# Rubrics (H6): shipped per-client rules, with the repo's overrides (config.rubricOverrides) marked
# (format and override rules: docs/rubrics.md)
pnpm exec tsx src/cli/main.ts rubrics list [dir] [--json]
pnpm exec tsx src/cli/main.ts rubrics show <id> [dir] [--json]
```

### Staleness check in a git hook or CI (optional, no AI needed)

`status` only compares hashes, so it is cheap enough for a hook. It never re-runs the analysis;
it tells you when to ask your AI client to. Below, `skills-visualizer` stands for however you run
the CLI (in this repo: `pnpm exec tsx src/cli/main.ts`). Both snippets **warn, never block**, and
still fail loudly on a real error (exit 1 / 2).

Local `pre-commit` hook (`.git/hooks/pre-commit`, or your hook manager):

```sh
#!/bin/sh
skills-visualizer status
code=$?
if [ "$code" -eq 3 ]; then
  echo "skills-visualizer: agent-config analysis is out of date; ask your AI client to re-run it." >&2
  exit 0
fi
exit "$code"
```

CI step (GitHub Actions):

```yaml
- name: Agent-config analysis freshness (warning only)
  run: |
    set +e
    skills-visualizer status
    code=$?
    if [ "$code" -eq 3 ]; then
      echo "::warning::agent-config analysis is out of date; re-run it from your AI client"
      exit 0
    fi
    exit "$code"
```

The analysis results live in the gitignored `.skills-visualizer/`, so a fresh CI checkout has
none and `status` reports `never analysed` (exit 3, a warning). The CI step is only useful when
that directory is restored into the job (for example from a cache); the local hook is the
common case. Writes under `.skills-visualizer/` itself never make the analysis stale.

On start, the CLI prints a URL like:

`http://127.0.0.1:<port>/?token=…`

Open **that** URL (token is only printed in the terminal). It sets an HttpOnly cookie; `/api/*` also accepts `Authorization: Bearer <token>`. Requests without auth get `401`.

### Dogfooding the host-AI loop (H7)

`.agents/skills/skills-visualizer/SKILL.md` teaches Claude Code, Codex and Cursor the workflow
(`status` → `analyze prepare` → read the packet → write findings → `analyze submit` → `report` →
`view`). In this repo the skill's `SV` is `pnpm -s sv` (the CLI from source; a published package
replaces it later). Ask a host in this repo: "analyse my agent config with the skills-visualizer
skill". `src/dogfood-e2e.test.ts` replays the same loop with canned Claude and Codex hosts.

`pnpm dogfood --target repo|conflicts-basic --hosts claude[,codex|,fake-codex]` runs the loop with
real headless hosts (Claude with a narrow tool allowlist, Codex through `scripts/codex-vetted`),
then checks `/api/findings` in the viewer and stops it. Results (sanitized) are in
[`docs/dogfood-findings.md`](docs/dogfood-findings.md).

---

## Checks

```bash
pnpm check    # lint + typecheck + test
pnpm test
pnpm lint
pnpm typecheck
```

---

## Layout

| Path | Role |
| --- | --- |
| `src/core` | Pure graph model, paths, hashing, `FileSource` |
| `src/scanner` | Discovery + Cursor adapter |
| `src/layout` | Dagre layout |
| `src/source-editing` | EOL/BOM-aware replace, diff, validation |
| `src/server` | Hono API + Node local filesystem |
| `src/cli` | `dev` / `serve` / `scan` |
| `src/web` | React UI + D3 graph |
| `fixtures/` | Isolated fixtures (renamed so Cursor won’t load them as real config) |

Pure modules (`core`, `scanner`, `layout`, `source-editing`) must not import `node:*`, React, Hono, or the server/web packages.

---

## Status

MVP milestones **M0–M3** are complete (scaffold → scanner → read-only viewer → skill edit with local auth). Post-MVP **P1–P4** are complete per [`docs/post-mvp-plan.md`](docs/post-mvp-plan.md) (Cursor semantics → multi-engine → visual system → MD preview/editing). Stretch items remain under P5.

---

## License / ownership

Private experiment under the repo owner’s GitHub account. No guarantee of API stability or support outside this autonomous-run context.
