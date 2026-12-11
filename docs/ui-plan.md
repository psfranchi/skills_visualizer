# UI plan: from boxes to a real visualizer

Status: draft, 2026-12-11. Inputs: the explorer inventory of `src/web` (one rounded-rect shape for all 9 kinds, pastel fills with duplicates, no clusters, no transitions, light theme only, edge data only in tooltips, attributes only in the inspector dump) and [`host-ai-plan.md`](host-ai-plan.md) (findings, client lens, effective context, staleness).

**Goal:** the viewer should answer, at a glance, *"what does each AI client actually load here, where do the files fight, and what changed since the last analysis"*. That takes several linked D3 views over one model, not one bigger box diagram.

## 1. Visual language (applies everywhere)

- **A shape per kind:**
  - instruction (AGENTS.md / CLAUDE.md) = document card with a folded corner
  - rule = shield, with the activation mode drawn as its border (solid always, dashed glob, dotted manual, ring agent-requested)
  - skill = hexagon
  - subagent = circle with a role glyph
  - MCP server = plug pill
  - directory = container
  - file/script = small dot
- **Engine as a ring segment:** UI1 shows only the engine of the adapter that found the node (one ring colour). Multi-segment rings for nodes read by several clients (claude, cursor, codex), so "shared" can be seen instead of being one more color, come in UI3, once H2.5 has verified which clients actually load each file.
- **Colour:** a validated categorical palette for engines and a separate sequential palette for severity, both following the `dataviz` skill method. **Dark mode is first-class.** All colours come from CSS tokens, including the SVG markers and shadows that are hex literals today.
- **Edges carry meaning:**
  - width and opacity from `confidence`
  - dash pattern from evidence
  - short labels from `linkKind`, shown on hover or at close zoom
  - an animated flow (moving dashes) along the selected node's load path, so "who loads what" is visible
- **Motion:** `d3.transition` (~300 ms, eased) on layout, filter and lens changes, so the graph re-arranges instead of jumping. Respects `prefers-reduced-motion`.

## 2. Views (linked: selecting in one highlights in all)

1. **Graph** (improved current view): compound **clusters by directory / scope**, collapsible (dagre `compound:true`, or ELK, already a P5 item). **Semantic zoom**: zoomed out = clusters with counts and severity halos; mid = shapes and names; close = cards with description, globs and badges. Minimap, zoom buttons, per-node unpin.
2. **Context stack** (the "effective context" from H2.5): pick a client and a directory and see the ordered layers that client loads, from the root `AGENTS.md` down to nested rules and skills. Each layer is a band sized by its bytes/tokens, with a cap line (e.g. Codex `project_doc_max_bytes`). Conflicting layers are tied together with arcs. This is the signature view.
3. **Client matrix:** rows = agent files, columns = Claude / Codex / Cursor, cells = loads / doesn't / unverified. Sortable. It shows client divergence in one screen.
4. **Conflict arcs:** an arc diagram (or chord) over files ordered by path. Arcs = H1 deterministic conflicts and host-AI findings, coloured by severity and marked when two hosts agree. Click an arc to open both citations side by side.
5. **Repo map:** a treemap or sunburst of the repo, coloured by agent-file density and token weight. It answers "where is my agent config, and how heavy is it?"

## 3. Interaction

- Hover cards: description, activation, globs, size, top diagnostics, quick actions (open source, focus, pin).
- Command palette (`/` or `Ctrl-K`): jump to a file, filter, switch view, switch lens.
- Canvas keyboard navigation (arrows move along edges, Enter to inspect).
- **URL state:** view, lens, filters, selection and zoom are all shareable links.
- Path highlight: pick two nodes and highlight the connecting subgraph (nodes and edges on any path between them, computed as the intersection of forward reachability from the first and backward reachability from the second, bounded by a node cap) plus the shortest path.
- Stale overlay: hatched nodes and a banner ("3 files changed since analysis") with the re-run command.
- Export: SVG, PNG and graph JSON.
- Resizable and collapsible side panels, responsive below 1200 px.

## 4. Performance

- Incremental layout: re-run dagre only when structure changes, never on hover or focus. Cache by structural hash.
- Above ~400 nodes: canvas rendering for the graph view (D3 with `<canvas>` and a quadtree for hit-testing), with SVG kept for the selection overlay.
- Drop per-node SVG filters (shadows) in favour of cheap strokes. Replace `Math.min(...spread)` with loops.

## 5. Phases (interleaved with the host-AI plan)

| Phase | Content | Depends on |
| --- | --- | --- |
| **UI1** Visual language | Tokens + dark mode, shapes per kind, single-engine rings (adapter engine), complete legend, confidence-weighted edges, transitions | none |
| **UI2** Structure | Directory clusters (collapsible), semantic zoom, minimap, hover cards, URL state, command palette | UI1 |
| **UI3** Context stack + client matrix | The two client-aware views, from `/api/context`; multi-client engine rings in the graph | H2.5 |
| **UI4** Findings | Conflict arcs, severity halos, finding inspector, client lens, stale overlay (merges with H4) | H3, H5 |
| **UI5** Scale + export | Canvas renderer, incremental layout, export; CI runs `pnpm shots` and uploads artifacts | UI2 |

**Accept (per phase):**
- `pnpm check` green, with pure view-model helpers unit-tested.
- Screenshots of `fixtures/conflicts-basic` and this repo, light and dark, attached to the PR.
- No new runtime dependencies without a note (D3 sub-modules are fine).
- The reviewer gets the screenshots in the brief.

**Visual verification:** add a small Playwright screenshot script (`pnpm shots`) that captures each view for a fixture (done in UI1; screenshots are committed to the PR under `docs/screenshots/<phase>/`). **Deferred to UI5 (Scale + export):** CI runs `pnpm shots` and uploads the images as artifacts, so reviewers and the owner see the UI without running it. UI1–UI4 do not change CI for this.

## UI1 notes (2026-12-11)

- **Palettes** (validated with the `dataviz` skill validator; values in `src/web/theme.ts`, mirrored as CSS tokens and kept in sync by `theme.test.ts`): engines use categorical slots 1-3 (Cursor blue, Claude orange, Codex aqua; all-pairs CVD ΔE ≥ 12.6 in both modes, light orange/aqua under 3:1 so engine identity always ships with its name); `shared` is neutral gray. Severity is a one-hue ordinal red ramp (info → error), each badge also carries a glyph (`i` / `!` / `×`). Selection and load-path flow use a violet accent that is not an engine colour.
- **Shapes** live inside the existing layout boxes (layout unchanged); compact kinds (subagent, file, script) draw a mark with the label beside it. The engine ring wraps compact marks and is a small badge inside the larger shapes; UI3 can split it into arc segments.
- **Rule borders:** solid always, dashed glob, double (inner outline) agent-decides, dotted manual. Inspector badges reuse the same border styles for activation and evidence.
- **Legend** is docked under the canvas (collapsible, remembered) so it never covers nodes.
- **Screenshots:** `pnpm shots` (playwright-core + system Chromium, `CHROMIUM_PATH`), output in `shots/` (gitignored). The browser only reaches the local server (other origins aborted, service workers blocked) and gets the token as a cookie. CI artifact upload is deferred to UI5.
- **Highlighted path** (review round 1): "path to nearest instruction" follows only directed load edges (explicit / derived markdown links, @mentions, contains, glob and scope edges; never inferred or AI annotations), walked from the selection toward the instruction, and drawn as an animated overlay that keeps the edge's own dash and width. The inspector's "Path to nearest instruction" line uses the same helper, so both always agree.
- **Known limitation:** on this repo dagre stacks the many unconnected skills/agents into one tall column, so the fitted overview is small; directory clusters (UI2) fix this.
