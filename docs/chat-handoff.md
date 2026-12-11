# Chat handoff: Skills Visualizer

Purpose: a fresh start for a new chat or new agent. It captures what was decided, what was built, how the crew works, what is broken or unverified, and what to do next. Source chat: [f9243064-df69-4e3f-a517-b8a314e784a7](f9243064-df69-4e3f-a517-b8a314e784a7). Subagent chats are referenced where they produced findings.

Last updated from repo tip `a11ec65` (`fix(layout): keep self-loops and multi-edges out of dagre.layout`).


> **Update 2026-12-11 — agentic_base 0.8.1.** Governance moved to the multi-client layout: roles, skills, hooks and rules now live in `.agents/` (source) and are rendered to `.claude/`, `.cursor/`, `.codex/` by `scripts/agentic_sync.py`; install options are in `.agents/config.json` (`workflow: full`, `push_guard: off`, destructive/rewrite guards on, attribution off). The old `.cursor/rules/00-core|10-sdlc|15-orchestrator.mdc` are replaced by `AGENTS.md` + `.cursor/rules/00-contract.mdc`; the custom `.cursor/hooks/block-dangerous-git.py` (origin-only, non-force push) is retired, and "origin only, never force-push" is now a rule in `AGENTS.md` → Project notes. References below to the old paths are historical.

---

## 1. What the product is

Skills Visualizer (Agent Architecture Explorer) is a local-first tool. It scans a repo's agent configuration into a provenanced graph and shows it in a browser.

- Scans Cursor, Claude, and Codex config surfaces: `AGENTS.md`, `CLAUDE.md`, rules (`.cursor/rules/*.mdc`), skills (`SKILL.md`), subagents (`.cursor/agents`, `.claude/agents`, `.codex/agents`), and `.cursor/mcp.json`.
- Every node and edge carries evidence: `explicit`, `derived`, `inferred`, or `annotation`, plus source offsets.
- The UI is D3 + Dagre (SVG) for the graph and React for panels. It shows source, Markdown preview, and evidence.
- Skill editing (`SKILL.md` only): raw text, preview diff and impact, then hash-checked apply and rescan.
- Runs on `127.0.0.1` with a per-process token. It is not hosted yet. A later hosted or upload mode is planned, and the architecture (`FileSource` + capability flags) is meant to keep that open.
- Scanning never writes and never executes skills, scripts, or MCP servers. MCP secret values never reach graph JSON, API responses, logs, or the UI.

## 2. Governance: an autonomous agentic experiment

This is a deliberate experiment in **100% AI-governed development**. The owner sets intent and safety rails. The crew plans, builds, reviews, verifies, and commits.

- Main chat = **orchestrator only**. It routes work and does not edit app code, tests, or config. It does not run git writes.
- Crew roles (defined in `.cursor/agents/` and `AGENTS.md`):
  - `explorer`: search and map (read-only)
  - `planner`: plans (read-only)
  - `builder`: implements and makes commits (the only role that edits and commits)
  - `reviewer`: correctness review (read-only)
  - `security`: security review (read-only)
  - `verifier`: proves acceptance criteria (runs checks)
- Per phase loop: builder → reviewer + security in parallel → fix Critical/High once → verifier → next phase. No open-ended loops.
- Commits: local, small, conventional style (`feat(scanner): …`, `fix(web): …`, `docs: …`), **no `Co-authored-by` or AI trailers**, identity `psfranchi`. A local `.git/hooks/commit-msg` strips trailers.
- Push: allowed **only** to `origin` = `git@github.com:psfranchi/skills_visualizer.git`. Force-push and other remotes are blocked by `.cursor/hooks/block-dangerous-git.py`. That hook was changed on 2026-10-15 from "never push" to "push only to this repo, non-force" (commit `29b3c1a`).
- Do not edit `~/projects/agentic_base` unless the owner asks. The owner decided not to change the template.
- Ask the owner only for decisions that block progress. Otherwise take the plan's recommended option and record it in the plan doc.

Key governance files:
- [`AGENTS.md`](../AGENTS.md): roles, routing, "Project overrides (this repo only)"
- `.cursor/rules/00-core.mdc`, `10-sdlc.mdc`, `15-orchestrator.mdc`, `20-communication.mdc`, `90-stack.mdc`
- `.cursor/hooks/block-dangerous-git.py`, `scan-secrets-*.py`
- [`README.md`](../README.md): framing of the experiment for humans

## 3. Owner preferences (carry these forward)

- Run commands without approval prompts. Safety comes from hooks and rules.
- Keep the orchestrator thin. Use the crew for search, plans, builds, reviews, and verification.
- Commit small and often, locally. Push to GitHub when asked (the owner later said "feel free to push", and the hook now allows the project remote).
- Prefer a plan before big multi-phase work. Plan mode is acceptable. The owner has approved plans with "ok lets make decision on the plan so agents just can work freely".
- The owner wants a *full picture* product: all agent surfaces across engines (Cursor, Claude, Codex), with clear activation and link semantics.
- No LLM inventing edges in core. Edges must come from files. Optional AI suggestions, if ever added, go in a separate `annotation` layer, off by default.
- Owner dislikes repeated approval prompts and has said so several times.
## 4. Timeline and milestones

### MVP (M0–M3): done, 2026-10-15

- **M0** scaffold, toolchain, overlay, fixtures
- **M1** FileSource, Cursor adapter, graph JSON
- **M2** local server API and read-only D3 viewer (drag-to-pin, view state)
- **M3** raw SKILL.md edit → diff → hash-checked apply → rescan. Local auth added (cookie `sv_token` or Bearer). Write hardening: `/proc/self/fd` binding on Linux, `O_NOFOLLOW` reads, serialized edits, diff size caps.
- Plan doc: [`docs/mvp-plan.md`](mvp-plan.md)

### Post-MVP P1–P4: done, 2026-10-15

Plan doc: [`docs/post-mvp-plan.md`](post-mvp-plan.md).

- **P1 Cursor semantics**: rule activation badges, deterministic glob and `paths` edges (capped at 50 matches per pattern, 32 patterns per node, 500 glob edges per scan), `linkKind` tags on edges, focus selection (default on), search does not hide graph nodes.
- **P2 Multi-engine**: `cursor` | `claude` | `codex` | `shared` engine tags. `SUPPORTED_ADAPTERS` derives from `ENGINE_ADAPTERS`. Claude `CLAUDE.md` is parsed as an instruction. `.claude/rules` is diagnostic-only (`unverified-claude-rules`), with no Cursor activation semantics. Shadowing diagnostics: `.cursor` wins over `.claude`, then `.codex`, then `.agents`. `.claude/settings.json` is treated as secret-bearing like `settings.local.json`. Fixtures: `claude-basic`, `codex-basic`.
- **P3 Visual system**: cool slate and teal tokens, Source Sans 3 and IBM Plex Mono (Google Fonts removed on security advice, so the system stack is used), richer D3 nodes (kind chip, engine stripe, activation mark, focus chrome). Pin saves are single-flight. Reset cannot lose to an in-flight save. Pins are pruned. View-state writes are queued.
- **P4 Markdown and editing**: sanitized Markdown preview (remark → rehype-sanitize → React, http/https links only) with Preview | Source for `.md` and `.mdc`. CodeMirror 6 skill editor with live preview. Conflict UI locks the editor until "Load disk" or "Keep draft". Redacted files are not rich-rendered and not editable.

### Post-P4 fixes (2026-10-15, after P4)

- `fad1bf0` `fix(web): fit viewport when revealing inferred edges`. Toggling "Show inferred edges" grew the layout but did not refit the camera. Added `filtersChangingFit`, stronger inferred strokes, and a count `Show inferred edges (N)`.
- `a11ec65` `fix(layout): keep self-loops and multi-edges out of dagre.layout`. Toggling inferred edges crashed Dagre with `Not possible to find intersection inside of the rectangle`, which blanked the UI. Cause: dense parallel edges (up to 5 on one node pair in this repo). Fix: one representative edge per node pair goes into Dagre, self-loops are routed after layout, and there is a grid plus straight-route fallback if Dagre still throws.

### Current state of this repo

- Branch `master`, tracking `origin/master`, clean at `a11ec65` (as of this doc).
- `pnpm check` was green at 372 tests at `fad1bf0`. The builder reported green again at `a11ec65`.
- Real-scan numbers for this repo at `a11ec65`: 40 nodes, 63 edges, 57 inferred.
- **Not yet re-verified in a live browser after `a11ec65`.** The owner's last check was the crash. Re-test before trusting it.

## 5. Architecture summary

```
src/core        pure: graph schema (zod), ids, paths, hashing, FileSource, MemoryFileSource, graph builder
src/scanner     pure: markdown parse, references (explicit/inferred), adapters
                  adapters/cursor (classify, markdown-kinds, frontmatter, mcp, redact, glob-edges)
                  adapters/claude, adapters/codex, adapters/multi (merge)
src/layout      Dagre hierarchy layout (pure), pins, self-loop routes
src/source-editing  EOL/BOM-preserving replace, diff, validation, impact (pure)
src/server      Hono app (auth, guards, edits, services interface); node/ = LocalFileSource, main, view-state
src/cli         scan / dev / serve entry points
src/web         React panels + D3 graph (graph-render.ts), CodeMirror, Markdown preview
src/test-support  fixture materialize helpers
fixtures/       cursor-basic, cursor-edge, agentic-base-snapshot, claude-basic, codex-basic
```

Hard boundaries:
- `src/core`, `src/scanner`, `src/layout`, `src/source-editing` must not import `node:*`, `hono`, `react`, `d3`, `src/server`, `src/web`, or `src/cli`. Enforced by `tsconfig.core.json` and Biome.
- `src/web` must not import `node:*`.
- Fixtures under `fixtures/` use renamed config names (`dot-cursor/`, `AGENTS.fixture.md`) so Cursor never loads them as real config. Byte-exact CRLF and BOM.
- Secret sentinels in fixtures are `SENTINEL-NOT-A-SECRET-*`.

Edge model:
- **explicit**: Markdown links, images, reference definitions, rule `@path` mentions, `mcp.json` relations. Solid lines.
- **derived**: folder containment, rule globs and skill `paths` matched against the discovered path list, `applies-to`. Dashed.
- **inferred**: inline-code backtick text that passes `looksLikePath` (has `/` or an extension, no spaces or globs, no URL scheme) and resolves to a real file or owner. Confidence 0.5. If it does not resolve, it is silently dropped (`onMissing: 'ignore'`). Hidden by default.
- **annotation**: reserved for future optional suggestions. Not used.

Relevant files: [`src/scanner/references.ts`](../src/scanner/references.ts), [`src/core/graph.ts`](../src/core/graph.ts), [`src/scanner/adapters/cursor/markdown-kinds.ts`](../src/scanner/adapters/cursor/markdown-kinds.ts), [`src/web/model.ts`](../src/web/model.ts) (`visibleGraph`, `inferredOnlyNodeIds`, `focusNeighborhood`), [`src/layout/dagre.ts`](../src/layout/dagre.ts), [`src/web/graph-render.ts`](../src/web/graph-render.ts).

## 6. How to run and check

Requires Node 24.22.0 (`.nvmrc`, `nvm use`) and pnpm 12.11.2 (corepack). `~/.zshenv` puts node on PATH for non-interactive shells.

```bash
pnpm install
pnpm check                      # lint + typecheck + tests
pnpm build                      # dist/web
pnpm dev . --port 5320          # dev server, prints http://127.0.0.1:5320/?token=…
pnpm start . --port 5320        # after build
pnpm scan . --out graph.json    # graph JSON only
```

Open the printed `?token=` URL. The cookie `sv_token` is set, and `/api/*` also accepts `Authorization: Bearer <token>`. Requests without auth get 401.

Inferred-edge sanity check:

```bash
pnpm scan . 2>/dev/null | node -e "
let s=''; process.stdin.on('data',d=>s+=d); process.stdin.on('end',()=>{
  const g=JSON.parse(s);
  console.log('inferred:', g.edges.filter(e=>e.evidence==='inferred').length, 'total:', g.edges.length);
});"
```

## 7. Known issues and open questions

1. **Live re-check of inferred toggle and layout** after `a11ec65`. Not yet confirmed in a browser.
2. **Agents look unlinked.** This is accurate for today's content. Agent files mostly name roles in prose or bare backticks (for example `` `15-orchestrator` ``, which fails `looksLikePath`). `AGENTS.md` uses `` `.cursor/agents/<role>.md` `` placeholders, which also fail. Rules do not reference `.cursor/agents`. So there is no agent↔orchestrator or agent↔SDLC edge. The visualizer correctly refuses to invent one. Options under consideration (not decided):
   - Write real links or `@paths` in `AGENTS.md` and agent files (content change in this repo).
   - Add a deterministic derived edge type, for example "agents referenced by the `## Roles` table in `AGENTS.md`", or "orchestrator = rule `15-orchestrator.mdc` governs all `.cursor/agents`". This needs a scanner rule and must be labeled `derived` with a clear explanation.
   - Owner decision still pending. Leaning: the derived-convention option, with a diagnostic when it cannot resolve.
3. **Inferred edges are noisy.** Many come from `AGENTS.md` pointing at docs. Consider a stronger heuristic, or a per-kind toggle.
4. **Focus selection dims unrelated inferred edges** by design. Users may read this as "nothing shows". Legend explains it. Consider an automatic fit or a clearer explanation in the empty state.
5. **Glob and `paths` edges** are not documented as runtime semantics on purpose. Only "matches discovered paths" is claimed.
6. **Security backlog** (before any hosted or upload mode): quadratic `serverKeyOffset` in `mcp.ts`, unbounded recursion in `markdown.ts` and `graph.ts` cycle search, TOCTOU in `LocalFileSource.read`, multiline MCP args bypassing redaction, `contentHash` exposure for secret-bearing files, macOS parent-dir rename TOCTOU (no `/proc/self/fd` binding), no multi-user auth, scan budget for classify and parse volume, `.claude/settings.json`-style files served through instruction links (fixed for settings.json only), `id_*` denylist over-blocking. Full list in [`docs/mvp-plan.md`](mvp-plan.md) and [`docs/post-mvp-plan.md`](post-mvp-plan.md).
7. **Playwright E2E for drag-to-pin** is not automated. Cursor's browser blocks CDP pointer input, so drag is covered by unit tests only.
8. **Overlay and stack-commands skill** still describe some commands as stubs. The CLI implements `dev`, `start`, and `scan`. Update them when touching overlays.
9. **Untracked `.vitest/` output** can break Biome. Added to `.gitignore`.
10. **P5 stretch** is not started: chokidar watcher, ELK layout, editable rules and agents, export, hosted upload, user-level `~/.cursor` config, optional AI annotations.

## 8. Lessons from this chat (do not repeat)

- Dagre throws on dense parallel edges. Keep self-loops and duplicate pairs out of `dagre.layout`, and keep a fallback.
- Toggling a filter that changes layout must also refit the viewport.
- Agents are not "unlinked" because of a bug. Edges come from file content only. Explain this in the UI, and say honestly when the content does not declare a relation.
- The browser tool cannot drive CDP pointer input. Use `browser_fill` and `browser_click` with refs, and verify persistence through the API or reload.
- Background shell processes can orphan `tsx … serve` on ports. Check `ss -ltn` and `pgrep -af "cli/main.ts serve"` and kill by PID before finishing.
- Subagent model names must come from the approved list in the system catalog. When asked for a model, use only those names.
- `SwitchMode` requires `target_mode_id` (`plan` or `agent`). `AskQuestion` is not available in this environment. Ask questions inline.
- Plan mode is read-only. Plans go to `/home/koz/.cursor/plans/`. The post-MVP plan there was approved, and its final copy is in `docs/post-mvp-plan.md`.

## 9. Recent chat decisions (short list)

- Push allowed to this repo only (hook rewritten, `29b3c1a`). README added (`48b8ab1`).
- Multi-engine is in scope and was built as P2.
- No LLM for linking. AI annotations only, later, off by default.
- No WebGL or 3D. SVG and D3 with a stronger visual system.
- CodeMirror for skill editing, sanitized Markdown preview everywhere.
- Owner: "ok lets make decision on the plan so agents just can work freely" (2026-10-15). This is the instruction that started P1–P4 autonomous execution.

## 10. Where to look next

1. Browser-check the inferred toggle and the layout after `a11ec65`.
2. Decide the agent-linking approach (item 7.2 above). Then plan it as P5 or a small follow-up.
3. Consider running reviewer, security, and verifier on `fad1bf0` and `a11ec65` (not yet run for those two commits).
4. Consider a stronger inferred-edge heuristic or per-kind controls.
5. Decide when to start P5 stretch items.

## 11. Source references

- Plans: [`docs/mvp-plan.md`](mvp-plan.md), [`docs/post-mvp-plan.md`](post-mvp-plan.md), [`docs/agent-architecture-explorer-plan.md`](agent-architecture-explorer-plan.md)
- Formats: [`docs/supported-formats.md`](supported-formats.md)
- Workflow and overlays: [`docs/workflow.md`](workflow.md), [`docs/overlay-guide.md`](overlay-guide.md), [`docs/recommended-skills.md`](recommended-skills.md), [`docs/mcp.md`](mcp.md)
- Agent contract: [`AGENTS.md`](../AGENTS.md)
- Earlier chats (same workspace): [f9243064-df69-4e3f-a517-b8a314e784a7](f9243064-df69-4e3f-a517-b8a314e784a7) (main chat, M0–P4). Subagent chats: [6f4cdf68-96c1-432d-9301-71a0664f3364](6f4cdf68-96c1-432d-9301-71a0664f3364) (P1–P4 builder), [b819ef8e-3a98-4c3b-8dac-2b77a4b5e02e](b819ef8e-3a98-4c3b-8dac-2b77a4b5e02e) (M2 verify), [16f6f79e-3419-46fc-9b34-dbbc3d56698c](16f6f79e-3419-46fc-9b34-dbbc3d56698c) (M3 builder).
