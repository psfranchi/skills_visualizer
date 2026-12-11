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

## UI2 notes (2026-12-11)

- **Clusters, not dagre compound mode.** Dagre `compound: true` still ranks the members of a cluster in one column when they have no edges between them, so it repeats the UI1 problem (a tall, small overview). `src/layout/clustered.ts` lays out each directory cluster on its own:
  - connected members get a per-component Dagre block
  - members without edges get a grid
  - blocks are shelf-packed, scored by the fitted scale of the whole graph (several grid aspects are tried and the best overall fit wins)
  - no new dependency (no ELK)

  `src/layout/clusters.ts` builds the tree: a skill lives in the directory that holds its skill folder, and a directory node lives in its own cluster. Directories with fewer than 2 members dissolve into their parent, and single-child chains collapse into one label (e.g. `overlays/typescript`). Edges between clusters are routed straight; Dagre routes are kept inside a block. On this repo the fitted overview went from k≈0.42 to k≈0.51, and enlarged labels keep names readable.
- **Collapsing:** click a cluster title, or focus it and press Enter. A collapsed cluster shows its count, kinds and worst severity. Selecting a hidden node expands its ancestors.
- **Severity halos:** an expanded cluster draws a halo only for issues on its direct members; a collapsed cluster draws its aggregate. Titles count nodes per worst severity, e.g. `name N · 1 error, 2 warnings`. Cluster titles sit in their own layer above the edges, so an edge crossing a title never takes its clicks.
- **Pins and clusters:** a cluster grows to cover a pinned member dragged outside it. That growth is reserved in the packing, so siblings make room; the layout reruns up to 3 times, because moving clusters changes where the absolute pins fall. A reservation that does not shrink a side's deficit is taken back and that side is not tried again (e.g. a pin left of a cluster packed at the left edge). Growth that would still overlap a sibling is dropped, and the pinned node then floats outside its box. Grid sizing measures at most 48 column counts, so a 5,000-node directory stays fast.
- **Semantic zoom** (`src/web/semantic-zoom.ts`):
  - far below k 0.42: clusters, counts and halos; names hidden
  - mid: shapes and names, enlarged up to 1.8× so they stay about 9 px on screen; edges between clusters fade
  - close from k 1.4: cards with badges, description and globs; edge labels show

  Cluster titles keep a constant screen size (capped at 3×).
- **Hover card** (280 ms open, 180 ms close; also on keyboard focus): description, activation, globs, size (bytes and about how many tokens), and the top 3 diagnostics. The card is pointer-transparent, so it never blocks the nodes under it. Quick actions (Open source, Focus, Pin/Unpin) sit in a small toolbar above the node; from the keyboard they are O / F / P on the focused node, and the card names those keys. While open, the card is linked to its node with `aria-describedby`. Only keyboard focus pans an item into view; a click does not, so the target never moves out from under the pointer. For a cluster header, the pan targets the left-aligned title, not the centre of the header band. Dragging a node pins it, and it then shows a pin mark; unpin from the hover toolbar, the inspector, or the palette ("Unpin all").
- **Minimap and zoom buttons** (+, −, fit) sit at the top-right of the canvas. The minimap hides while the whole graph is in view.
- **URL state** lives in the hash, so it never reaches the server: `sel`, `q`, `kind`, `eng`, `sev`, `inf`, `focus`, repeated `col` (collapsed clusters), and `z=k,cx,cy` (zoom by graph-space centre; omitted while the view is the automatic fit).
  - **History:** selection, filter and collapse changes push an entry; search text and zoom replace the current one. A completed zoom or pan is written at once; only minimap drag moves are debounced (300 ms, written when the pointer is released), so dragging does not flood the history. Writes land on the navigation state already committed, so a refit never rewrites the previous entry.
  - **Back / forward** restore the entry exactly: its `z`, or a fit when it has none. URL writes are suppressed until that camera move arrives. An unknown selection is canonicalised with a replace, not a push.
  - **Limits:** fragments longer than 64 KB are ignored, at most 4,096 `col` values are read, ids and search are capped at 4 KB, and a `z` centre is bounded to the layout plus one layout size.
  - **Round trip:** the app never writes past those limits. The search box is capped at 4 KB, "collapse all" is written as `col=*`, and an oversized collapsed list first drops clusters already hidden inside a collapsed parent. A property test checks that every state the app writes reads back.
- **Command palette** (`/` outside text fields, or Ctrl/Cmd-K anywhere) is a native modal `<dialog>`: the page behind it is inert, Escape closes it, and focus returns to where it was. It can jump to any file, including files hidden by the filters (marked as such; choosing one widens the filters to reveal it), jump to a directory, filter by kind or engine, toggle the theme, fit, zoom levels, collapse/expand all, toggle inferred edges and focus, clear search, unpin all. Ranking order: exact, prefix, word start, substring, path, subsequence (`src/web/palette.ts`).
- **Issue #17 fixes:**
  - edge anchors follow the folder outline
  - self-loops are drawn on the shape outline, including while dragging
  - a layout tween interrupted by a pointer press resumes when the press ends
  - reading-order rows are bucketed, so the arrow keys follow visual rows
- **Deviations:**
  - the palette has no "switch view / lens" commands, because the graph is still the only view; `view` is already in the URL state for UI3
  - close-zoom cards take a fixed band under each node, which costs some overview scale
  - long edges from the root instructions cross clusters (faded at mid zoom)
- **Screenshots:** `docs/screenshots/ui2/`. `pnpm shots` now also captures the hover card, the palette, the far zoom level, all clusters collapsed, and close zoom.
- **Browser checks:** `pnpm ui-check [--no-build]` drives Chromium against `fixtures/conflicts-basic` and exits 1 on failure. It covers:
  - back/forward camera and fragment (including a refitting filter change)
  - collapse and reload
  - out-of-range `z`
  - palette modality, Escape and focus return
  - keyboard quick actions and the `aria-describedby` link
  - keyboard pan to a cluster header
  - sub-threshold drags

  Like `pnpm shots`, it is not run in CI before UI5.
- **Enlarged names** are measured (`getComputedTextLength`) and cut until they fit their column.

## UI3 notes (2026-12-11)

- **Data:** the context stack view reads `GET /api/context` per client and directory. The client matrix and the graph rings read one new route, `GET /api/context/matrix` (`src/analysis/context-matrix.ts`, pure): for every agent file and client, the strongest load over all stack directories (`contextDirs`: root, instruction / rule / skill scopes, Codex override directories), whether that load is verified in **every** directory at that load (a partly documented load reads as unverified), and in how many directories it has that load. The response is cached per graph version and carries `truncated` when files or directories hit the list caps (the matrix then says it is partial). Sizes come from the listing (`FileSource.size`, else a read), never for secret-bearing paths. Instruction, rule and skill files that no client loads keep a row (all `none`). Deviation: the plan named only `/api/context`; one aggregate route avoids 3 × N requests.
- **View switcher** (toolbar segmented control, palette "Switch view: …", "Lens: <client> context stack", "Context stack at <dir>/"): `view`, `cl` and `dir` live in the URL fragment like the UI2 state; a change pushes a history entry, so Back / Forward walk views. The graph stays mounted (hidden, camera kept) while another view is open; a node picked there is centred when the graph comes back. Graph-only toolbar controls hide in the other views; the search box filters the matrix.
- **Context stack** (`ContextStackView.tsx`, model in `context-model.ts`):
  - three sections, *Always loaded*, *On trigger*, *Not loaded here*, bands in stack order, numbered
  - band height linear in bytes on **one fixed scale for every client and directory**: 32 KiB (the Codex cap) = 240 px, stated above the stack; minimum 30 px; bands over 200 px (only folded skill groups in practice) are cut with a zigzag break and "bar cut", the label keeps the real size; labels are centred on their band
  - always = solid client colour, on trigger = wash with a client-colour edge, excluded = empty dashed outline with the path struck through; **unverified** layers are hatched (45°) and carry an "unverified" tag (a folded group: both when any of its skills is unverified); the note is in the tooltip and, on taller bands, a second line
  - Codex: a reference line at `project_doc_max_bytes` (32 KiB), placed in byte space ("≈" when a band on the way is stretched to the minimum height), and, below the docs, a dashed slot for the room left; a stat tile shows the share used. Sizes for the cap come from the same source as the bands; when a counted doc's size is unknown the tile says "≥ N %" and no slot or line is drawn. Far below the cap the line is omitted (share still shown)
  - order caveat above the stack when the client's order is undocumented (Claude, Cursor), with the response's note
  - conflict arcs in the left gutter for H1 pair diagnostics whose two files are both in the stack (the other file is the diagnostic's `relatedPath`, set by the scanner for all five pair codes; parsing the message is only a fallback for older graphs), coloured with the same severity ink as the conflict list; the same conflicts are listed as text under the stack
  - four or more consecutive skills under one root fold into one group band (Enter / click to expand, "Fold skills" to fold again)
  - click / Enter on a layer selects its node in every view; arrows / Home / End move between bands (one roving tab stop, kept in React state)
  - a `dir` from the URL that no scanned file lies under shows "Directory not in the scanned repo" above the stack
- **Client matrix** (`ClientMatrix.tsx`, model in `client-matrix.ts`): rows = agent files, columns File / Kind / Size / Claude / Codex / Cursor; cells = mark + word (● always, ○ on trigger, ⊘ excluded, — not loaded) + an "unverified" tag (hatched / dotted mark), `N dirs` when it loads in several. Sortable headers (`aria-sort`; client columns sort by load, then verified); summary tiles (files; clients disagree, also counted by name so the `.claude` / `.cursor` / `.agents` copies of one skill count once; all three; none) and an "only files the clients disagree on" filter. The body is an ARIA grid with one tab stop: arrows, Home / End (Ctrl: corners), Page Up / Down; Enter or a click selects the row's node.
- **Multi-client rings:** a node some client loads gets three fixed slots (Claude, Codex, Cursor clockwise from 12 o'clock), so a slot's position names the client as well as its colour: 4 px slots: solid = verified, short dashes = unverified, dotted grey = excluded (on disk, not loaded: replaced, empty or over the cap), thin grey track = not loaded. Other nodes keep the UI1 single engine ring. The node title and hover card add "Clients: …". The legend explains both.
- **Text only:** paths, notes and diagnostic messages render as React text; nothing is parsed as HTML or Markdown.
- **Tests:** `context-matrix.test.ts` (aggregation, imports, secrets), `context-model.test.ts` (grouping, band sizing, cap line and headroom, arcs, summary), `client-matrix.test.ts` (sort, filter, cell text, grid keys, ring slots and arcs), URL and palette tests; `pnpm ui-check` adds view switching by URL / toolbar / palette, Back, layer click → selection, stack and matrix keyboard, sorting and ring slots.
- **Screenshots:** `docs/screenshots/ui3/`; `pnpm shots` adds the context stack for each client at the root and a nested directory, the matrix, and a rings close-up.
- **Deferred:** a byte scale axis on the stack; per-directory matrix columns; showing H3 host findings as arcs (UI4).

## UI4 notes (2026-12-11, merged with H4)

- Built as H4 (details: [`host-ai-plan.md`](host-ai-plan.md), "H4 as built"): AI annotation arcs and finding badges in the graph, the client lens, the findings panel and finding inspector, triage, the stale overlay (hatched files, faded stale findings, a banner with the re-run command), and host findings as arcs in the context stack (deferred from UI3).
- **Colour:** no new palette. Arcs and badges reuse the validated severity ramp (graph) and the severity inks (context stack), always with a glyph or the "AI" mark, so severity is never colour alone; stale uses texture (45° hatch, broken dash), the lens uses fading (opacity + greyscale), never a new hue.
- **Conflict arcs as a separate view** (an arc diagram over all files) is not built: the graph arcs and the context stack arcs cover it; revisit with UI5.
- **Checks:** `pnpm ui-check` asserts the H4 acceptance in a browser (DOM identical after annotations on / off, arcs equal the findings' cited pairs, no node moves, exact span, lens, stale, dismiss across reload and re-run, context arcs). Screenshots: `docs/screenshots/h4/`.

## UI5 notes (2026-12-11)

- **Renderer switch:** from 400 drawn nodes (`CANVAS_THRESHOLD`, `src/web/canvas-scene.ts`) the graph view draws on a `<canvas>`; below it, SVG as before. `?render=svg`, `?render=canvas` or `?render=<n>` (a threshold) override it; it is a query parameter, not part of the hash state, so it never enters history or shared view state. `pnpm ui-check` uses `?render=canvas` on `fixtures/conflicts-basic`.
- **Canvas mode = raster + SVG overlay.** The canvas (`canvas-draw.ts`) draws cluster boxes and halos, edges (dash, width, opacity, arrowheads; kind labels at close zoom) and nodes (shapes, rule borders, engine rings and client slots, names cut to fit, captions, severity and finding badges, pins, stale hatch, close-zoom cards), with the SVG renderer's semantic zoom and dimming rules. Every colour is a CSS token read from the graph element (re-read when `data-theme` changes); `canvas-draw.test.ts` asserts that no colour literal is ever painted. The SVG keeps:
  - one invisible proxy per node (`g.node` + hit rect): roving tab stop, arrow / Home / End, Enter, O / F / P, `aria-label`, `aria-describedby` to the hover card, the pan-into-view on keyboard focus, and the hover card's anchor;
  - cluster headers (toggle buttons in the same reading order);
  - the edges of the selection and its load path (animated flow, selection arrowheads);
  - the AI annotation arcs; the lens and stale classes stay on the proxies, the canvas draws the fading.
- **Pointer input in canvas mode** goes through a D3 quadtree over the node boxes (`hitTest`): hover opens the hover card, click selects, and a press on a node drags it (d3-drag on the SVG; the zoom filter skips presses that hit a node). A release past the click distance pins, as in SVG mode. Nodes win over the overlay (annotation arcs, selection edges), matching the SVG paint order. Proxies and overlay edges take no pointer events.
- **What canvas mode does not do (deviations):** no layout tweens (positions jump; the SVG overlay jumps with them), no native `<title>` tooltips on edges and nodes (the hover card and the inspector carry that text), and while a node is dragged its selection edges are drawn by the canvas (the overlay copies hide until release). The lens's `grayscale` filter stays SVG-only (≤ 400 nodes); the canvas greys lens-out nodes by drawing their rings and badges in the muted ink.
- **Far-zoom summaries (canvas):** below `SUMMARY_BELOW` (≈ 0.24, where even 3×-capped cluster titles fall under 9 px) the canvas draws one readable pill per topmost visible directory group (name, node count, issues), descending through a lone top folder such as `packages/`. Only titles a pill replaces (the group and everything inside it) step aside, and only while keyboard focus is not on them; groups that got no pill (too small, collapsed) keep their titles. Zooming in brings the members and titles back.
- **Touch and focus:** a canvas node drag resolves the touch by its identifier (pinches always zoom). A second finger during a node drag cancels the drag (node back in place, overlay edges shown) and zoom takes the gesture. Crossing the renderer threshold (filter, collapse) keeps keyboard focus on the same item's new element, or on the roving tab stop when the item is gone; when filters hide every item, a focusable stand-in ("Graph, no visible items") takes focus, so it never drops to the page. Focus is restored after the nodes are positioned. A relayout also forgets the hovered node and its cursor.
- **Incremental layout:** `layoutClustered` takes a `LayoutCache` (the app keeps one for its lifetime). Each group layout (a cluster's content or the top level) is cached under an unambiguous structural key (JSON) of exactly what determines it: its items in order with their sizes, the edges among its nodes, and the grid aspect tried. Dagre blocks are cached the same way; both share one LRU lookup. A filter change, collapse or rescan therefore re-lays out only clusters whose structure changed, plus ancestors whose child box sizes changed. LRU, 32,768 entries (a 2,000-node layout stores about 4,000). The cached result is identical to an uncached run (tested).
- **Measured** (`src/web/scale-perf.test.ts`, synthetic 2,203 nodes / 2,608 edges / 807 clusters from `src/test-support/synthetic-repo.ts`):
  - layout about 0.5 s, scene build + first canvas frame about 30 ms
  - CI budget 8 s for layout + first frame: generous for shared runners; an accidental quadratic step still fails it
  - relayout after a filter change: 33 ms instead of 423 ms cold; 4,035 groups reused, 5 recomputed
  - in Chromium (`pnpm ui-check`): first canvas frame about 2.5 s after navigation, including the scan and the fetch; budget 20 s. A full redraw at the fitted overview takes about 22 ms.
- **Hot spots removed:** the remaining `Math.min(...spread)` / `Math.max(...spread)` (fit-to-cited-nodes camera, block packing) are loops now. No per-node SVG shadow filters were left (UI1 removed them).
- **Export** (toolbar "Export", palette "Export…", "Export as SVG", "Export as PNG (2×)", "Export graph JSON"):
  - **SVG:** the whole graph as currently shown (filters, collapse, selection and load path, lens, AI layer if on), not the camera viewport. The frame fits everything drawn (edges, self-loops, AI arcs and marks), not only the boxes. The lens grey is baked into the colours (the CSS filter is not exported). The SVG renderer draws it off screen whatever the live renderer is (both renderers give byte-identical exports, checked). Computed styles are inlined, so the current theme's tokens are baked in and the file needs no stylesheet. A background in the theme's canvas colour is added, and hidden elements are dropped.
  - **SVG safety:** the tree is sanitized (`sanitizeSvgTree`): allowlisted elements and attributes only, `style` reduced to parsed, allowlisted declarations with plain values, and URL-capable presentation attributes (`fill`, `stroke`, `marker-*`; `filter`, `clip-path` and `mask` are not exported) held to the same value rules, `url()` only to local `#ids`; no script, `foreignObject`, `image`, `use`, links, handlers, `data-*`, aria or tabindex. The serialized markup is then checked again as text (`svgTextProblems`, markup only, since text content is escaped). A failing check refuses the export.
  - **PNG:** the SVG rasterized at 2×, or less when the canvas would pass 16,384 px a side or 120 Mpx (checked on the rounded integer size; the SVG's intrinsic size is set to it before decoding, viewBox kept) (the 2,000-node graph exports at about 1.7×, 13,527 × 8,871 px, in about 5.6 s; its SVG is 6.8 MB in 2.4 s).
  - **Graph JSON:** an export-specific allowlist, the H2 analysis-graph one (`format: skills-visualizer-graph-export`): node id, kind, name, engine, path, content hash; edges; diagnostic code, severity, path, node, line. Every repo string goes through `redactText`, credential-shaped ids and paths are aliased; raw frontmatter, descriptions, attributes and diagnostic messages are never included (a frontmatter `api_key` sentinel is tested absent, with and without annotations). "Include AI annotations" (enabled while findings are shown) adds the annotation edges derived from the shown findings and those findings, with redacted title / rationale and no verbatim quotes.
  - Files are named `skills-graph-<repo>-<yyyy-mm-dd>.<ext>`.
- **CI visual job** (`visual` in `.github/workflows/ci.yml`, read-only permissions, 25 min timeout):
  - installs Chromium with `pnpm exec playwright-core install --with-deps chromium`; the browser revision is pinned by the lockfile's `playwright-core`, and no browser action is used
  - points `CHROMIUM_PATH` at that Chromium, builds, then runs `pnpm ui-check --require-browser` and `pnpm shots --require-browser` for `fixtures/conflicts-basic` plus the UI5 shots of `synthetic:2000`. `--require-browser` turns "no browser" into a failure in CI; locally the scripts still skip without one.
  - writes the shots to a fresh `$RUNNER_TEMP/shots/` and uploads only its PNGs as the artifact `ui-screenshots-<run-id>-<attempt>` (issue #31; `actions/upload-artifact` pinned to the owner-approved v7.0.2 SHA). Find it on the run's summary page or fetch it with `gh run download <run-id> -n ui-screenshots-<run-id>-<attempt>`; it expires after 7 days. The upload also runs when an earlier step failed (not when the run is cancelled), so a failed run may upload a partial set; a run with no screenshots only warns and leaves no artifact.
- **Shots:** `pnpm shots --only ui5 fixture:conflicts-basic synthetic:2000` (`synthetic:<n>` serves a generated repo). Screenshots: `docs/screenshots/ui5/`.
- **Tests:**
  - `canvas-scene.test.ts`: renderer choice and override parsing, scene states, overlay edges, a quadtree hit test against brute force on 600 random boxes, drag moves
  - `canvas-draw.test.ts`: tokens only, culling, overlay edges skipped, semantic zoom text, alphas
  - `export.test.ts`: sanitizer, text check, style inlining, PNG scale, graph JSON, file names
  - `clustered.test.ts`: cache identity, only changed clusters recomputed, LRU bound
  - `synthetic-repo.test.ts` and `scale-perf.test.ts`
  - `pnpm ui-check` adds the canvas-mode, export and scale checks
- **Not built:** a separate conflict-arc view (UI4 deferral; still covered by the graph and context-stack arcs) and WebGL.
