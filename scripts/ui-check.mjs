#!/usr/bin/env node
/**
 * Browser checks of the viewer's interaction contracts: `pnpm ui-check [--no-build]`.
 *
 * Serves `fixtures/conflicts-basic` with the built static server, drives system Chromium through
 * playwright-core (same isolation as `pnpm shots`: other origins aborted, service workers
 * blocked, the token only as a cookie) and asserts:
 * - URL state: selection pushes an entry, zoom replaces it, Back restores the previous entry's
 *   camera exactly (no `z` = fit) without rewriting it, Forward restores the zoom;
 *   collapse writes `col`, reload restores; an out-of-range `z` never blanks the graph;
 * - the command palette is a modal dialog (background inert, Escape, focus returns);
 * - keyboard: quick actions on a focused node, the hover preview is associated with it.
 * - UI3: a fragment opens the context stack (client, directory); clicking a layer selects its node
 *   in every view; the toolbar and the palette switch views / lenses and Back restores them; the
 *   client matrix sorts and is a keyboard grid (arrows, End, one tab stop, Enter selects);
 *   multi-client rings draw one slot per client.
 * - H4 (findings seeded through the real analyze prepare / submit path, one cited file edited so
 *   it is stale): annotations off ⇒ no AI element and the graph DOM is byte-identical after an
 *   on / off round trip; on ⇒ every finding with two cited nodes is an arc between exactly those
 *   nodes and no node moves; selecting a finding highlights exactly its quote; the lens changes
 *   the list and dims nodes; stale findings and files look different; a dismissal survives a
 *   reload and a re-run (prepare + submit again); the context stack draws AI arcs. H5: the stale
 *   banner counts changed files and stale findings.
 * - UI5: canvas mode (`?render=canvas`): the raster draws, the SVG keeps only proxies and the
 *   overlay, pointer hits (hover card, click select, drag pin) go through the quadtree,
 *   keyboard focus / quick actions / roving arrows still work, the selection's edges, AI arcs
 *   and lens dimming stay; exports: SVG (text-safe, identical from both renderers), PNG (2×)
 *   and graph JSON (allowlisted structure; the shown findings and their edges only on request);
 *   scale: a synthetic
 *   2,000-node repository switches to canvas on its own and draws its first frame in budget.
 * Exits 1 on any failed check. Without Chromium it prints a note and exits 0, unless
 * `--require-browser` (CI) is given: then a missing browser fails.
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const SETTLE_MS = 900;
/** Longer than the viewport URL write debounce in `App.tsx`. */
const URL_WRITE_MS = 700;

function chromiumPath() {
  const candidates = [process.env.CHROMIUM_PATH, '/snap/bin/chromium'].filter(Boolean);
  for (const candidate of candidates) {
    const absolute = path.resolve(candidate);
    try {
      accessSync(absolute, constants.X_OK);
      if (statSync(absolute).isFile()) return absolute;
    } catch {
      // not usable; try the next candidate
    }
  }
  return null;
}

const failures = [];
/** Server tokens, redacted from anything printed. */
const tokens = new Set();
const redact = (text) => {
  let out = String(text);
  for (const t of tokens) out = out.split(t).join('[redacted]');
  return out;
};
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failures.push(name);
}

/** Scale and translation of the D3-owned root `<g>`; null when the transform does not parse. */
async function camera(page) {
  const t = (await page.locator('.graph-canvas > g').first().getAttribute('transform')) ?? '';
  const m = /^translate\(([-+\d.e]+),([-+\d.e]+)\)\s*scale\(([-+\d.e]+)\)$/.exec(t.trim());
  if (!m) return null;
  const c = { x: Number(m[1]), y: Number(m[2]), k: Number(m[3]) };
  return Object.values(c).every(Number.isFinite) ? c : null;
}

const near = (a, b, eps = 0.5) =>
  a !== null &&
  b !== null &&
  Math.abs(a.k - b.k) < 0.002 &&
  Math.abs(a.x - b.x) < eps &&
  Math.abs(a.y - b.y) < eps;

async function run(page, server) {
  const hash = () => page.evaluate(() => window.location.hash);
  const settle = (ms = SETTLE_MS) => page.waitForTimeout(ms);
  await page.goto(server.url);
  await page.waitForSelector('.graph-canvas g.node', { timeout: 30_000 });
  await settle();
  const fit = await camera(page);
  check('camera transform parses', fit !== null);
  check('fresh load keeps the fit out of the URL', (await hash()) === '', await hash());

  // Select → push; zoom → replace; Back → previous entry's fit, unchanged; Forward → zoom.
  await page.locator('.node-list [role=option]').first().click();
  await settle(300);
  const selected = await hash();
  check('selection writes sel', selected.includes('sel='), selected);
  // Back right after a completed zoom (well within the minimap debounce) must keep it.
  await page.getByRole('button', { name: 'Zoom in' }).click();
  await settle(80);
  const zoomed = await camera(page);
  const zoomedHash = await hash();
  check('a completed zoom writes z at once', zoomedHash.includes('z='), zoomedHash);
  await page.goBack();
  await settle(URL_WRITE_MS + 300);
  check('Back restores the previous fragment untouched', (await hash()) === '', await hash());
  check('Back restores the previous camera (fit)', near(await camera(page), fit));
  await page.goForward();
  await settle(URL_WRITE_MS + 300);
  check('Forward restores the fragment', (await hash()) === zoomedHash, await hash());
  check('Forward restores the zoom', near(await camera(page), zoomed, 2));

  // A filter change that refits pushes its own entry; the previous one keeps its zoom.
  await page.getByLabel(/Show inferred edges/).check();
  await settle(URL_WRITE_MS);
  check('refitting filter pushes inf', (await hash()).includes('inf=1'), await hash());
  await page.goBack();
  await settle(URL_WRITE_MS + 300);
  check(
    'Back after a refitting filter keeps the old zoom',
    (await hash()) === zoomedHash,
    await hash(),
  );
  check('…and its camera', near(await camera(page), zoomed, 2));

  // Collapse writes col; reload restores it.
  await page.getByRole('button', { name: 'Fit graph to view' }).click();
  await settle(URL_WRITE_MS);
  await page.locator('.graph-canvas g.cluster-header').first().click();
  await settle(URL_WRITE_MS);
  check('collapse writes col', (await hash()).includes('col='), await hash());
  await page.reload();
  await page.waitForSelector('.graph-canvas g.node');
  await settle();
  check('reload restores collapse', (await page.locator('g.cluster.collapsed').count()) > 0);

  // Collapse all is written compactly and reads back.
  await page.keyboard.press('Control+k');
  await page.keyboard.type('collapse all');
  await page.keyboard.press('Enter');
  await settle(URL_WRITE_MS);
  check('collapse all writes col=*', (await hash()).includes('col=*'), await hash());
  await page.reload();
  await page.waitForSelector('.graph-canvas g.cluster');
  await settle();
  const shown = await page.locator('.graph-canvas g.cluster').count();
  const folded = await page.locator('.graph-canvas g.cluster.collapsed').count();
  check('reload restores collapse all', shown > 0 && shown === folded, `${folded}/${shown}`);

  // A hand-edited, out-of-range zoom never blanks the graph.
  await page.goto(`${server.url}#z=1,1e300,0`);
  await page.reload();
  await page.waitForSelector('.graph-canvas g.node');
  await settle();
  const wild = await camera(page);
  check('out-of-range z is ignored (finite camera)', wild !== null, JSON.stringify(wild));
  await page.goto(`${server.url}#z=1,999999,-999999`);
  await page.reload();
  await page.waitForSelector('.graph-canvas g.node');
  await settle();
  const visible = await page.locator('.graph-canvas g.node').first().boundingBox();
  const bounded = await camera(page);
  check(
    'far-away z centre is bounded to the layout',
    visible !== null && bounded !== null && Math.abs(bounded.x) < 1e5 && Math.abs(bounded.y) < 1e5,
    JSON.stringify(bounded),
  );

  // Palette: modal dialog, inert background, Escape, focus return.
  await page.goto(server.url);
  await page.waitForSelector('.graph-canvas g.node');
  await settle();
  const search = page.getByPlaceholder('Search nodes…');
  await search.focus();
  await page.keyboard.press('Control+k');
  await settle(200);
  check('Ctrl-K opens a modal dialog', (await page.locator('dialog.palette[open]').count()) === 1);
  await page.locator('.palette-hint').click();
  check(
    'clicking the hint keeps the combobox focused',
    await page.evaluate(() => document.activeElement?.classList.contains('palette-input')),
  );
  for (let i = 0; i < 4; i++) await page.keyboard.press('Tab');
  check(
    'Tab stays inside the palette',
    await page.evaluate(() => document.activeElement?.closest('dialog.palette') !== null),
  );
  await page.keyboard.press('Escape');
  await settle(200);
  check('Escape closes the palette', (await page.locator('dialog.palette[open]').count()) === 0);
  check(
    'focus returns to where it was',
    await page.evaluate(
      () => document.activeElement?.getAttribute('placeholder') === 'Search nodes…',
    ),
  );

  // A sub-threshold drag (a press that moves a few pixels) leaves the node and edges in place.
  const edgePath = () =>
    page.evaluate(() =>
      document.querySelector('.graph-canvas g.edge path.edge-line')?.getAttribute('d'),
    );
  const before = await edgePath();
  const first = page.locator('.graph-canvas g.node.kind-instruction').first();
  const nodeBefore = await first.getAttribute('transform');
  const box = await first.boundingBox();
  if (box) {
    await page.mouse.move(box.x + 12, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 14, box.y + box.height / 2 + 1, { steps: 2 });
    await page.mouse.up();
  }
  await settle(400);
  check('sub-threshold drag restores edge routes', (await edgePath()) === before);
  check(
    'sub-threshold drag restores the node',
    (await first.getAttribute('transform')) === nodeBefore,
  );
  check(
    'sub-threshold drag does not pin',
    (await page.locator('.graph-canvas g.node.pinned').count()) === 0,
  );

  // An out-and-back drag (moves, then returns: zero net displacement) restores the routes too.
  const box2 = await first.boundingBox();
  if (box2) {
    const sx = box2.x + 12;
    const sy = box2.y + box2.height / 2;
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    await page.mouse.move(sx + 60, sy + 40, { steps: 5 });
    await page.mouse.move(sx, sy, { steps: 5 });
    await page.mouse.up();
  }
  await settle(400);
  check('out-and-back drag restores edge routes', (await edgePath()) === before);
  check(
    'out-and-back drag restores the node',
    (await first.getAttribute('transform')) === nodeBefore,
  );

  // Keyboard quick actions and the preview's association with its node.
  const node = page.locator('.graph-canvas g.node').first();
  await node.focus();
  await settle(300);
  check(
    'focused node is described by the preview',
    (await node.getAttribute('aria-describedby')) === 'hover-card' &&
      (await page.locator('#hover-card').count()) === 1,
  );
  await page.keyboard.press('p');
  await settle(300);
  check(
    'P pins the focused node',
    (await page.locator('.graph-canvas g.node.pinned').count()) === 1,
  );
  await page.locator('.graph-canvas g.node.pinned').first().focus();
  await page.keyboard.press('p');
  await settle(300);
  check('P again unpins it', (await page.locator('.graph-canvas g.node.pinned').count()) === 0);

  // Keyboard focus on an off-screen cluster header pans its (left-aligned) title into view.
  for (let i = 0; i < 6; i++) await page.getByRole('button', { name: 'Zoom in' }).click();
  await settle();
  await page.locator('.graph-canvas g.node').last().focus();
  await page.keyboard.press('Home');
  await settle();
  const inView = await page.evaluate(() => {
    const el = document.activeElement;
    const svg = document.querySelector('.graph-canvas');
    if (!el || !svg) return false;
    const a = el.getBoundingClientRect();
    const b = svg.getBoundingClientRect();
    return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
  });
  check('Home focuses the first item and pans it into view', inView);
  // The widest header: its title (not just the header band's centre) must end up visible.
  await page.keyboard.press('Shift'); // keyboard modality, so programmatic focus is focus-visible
  const titleVisible = await page.evaluate(async () => {
    const headers = [...document.querySelectorAll('.graph-canvas g.cluster-header')];
    const widest = headers.sort(
      (a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width,
    )[0];
    if (!widest) return false;
    widest.focus();
    await new Promise((resolve) => setTimeout(resolve, 600));
    const title = widest.querySelector('.cluster-title');
    const svg = document.querySelector('.graph-canvas');
    if (!title || !svg) return false;
    const a = title.getBoundingClientRect();
    const b = svg.getBoundingClientRect();
    return a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom;
  });
  check('focusing a wide header pans its title fully into view', titleVisible);

  await checkContextViews(page, server);
}

/** UI3: view switch (URL, toolbar, palette), context stack, client matrix, rings. */
async function checkContextViews(page, server) {
  const hash = () => page.evaluate(() => window.location.hash);
  const settle = (ms = SETTLE_MS) => page.waitForTimeout(ms);
  // Fresh document on a view fragment: the URL alone opens the context stack.
  await page.goto('about:blank');
  await page.goto(`${server.url}#view=context&cl=cursor&dir=packages%2Fapi`);
  await page.waitForSelector('.context-view .stack', { timeout: 30_000 });
  await settle(300);
  check(
    'URL opens the context view for the client',
    (await page.locator('.context-view [role=radio][aria-checked=true]').textContent())?.trim() ===
      'Cursor',
  );
  check(
    'URL sets the context directory',
    (await page.locator('.dir-picker select').inputValue()) === 'packages/api',
  );
  check(
    'the toolbar view switch shows the context view',
    (await page.locator('.view-switch [aria-checked=true]').textContent())?.trim() ===
      'Context stack',
  );
  check(
    'the stack lists the nested AGENTS.md after the root one',
    (await page.locator('.context-view .band').evaluateAll((els) => els.map((e) => e.dataset.path)))
      .slice(0, 2)
      .join(',') === 'AGENTS.md,packages/api/AGENTS.md',
  );
  check(
    'unverified layers are labelled',
    (await page.locator('.band.unverified .unverified-tag').count()) > 0,
  );
  check(
    'a conflict between two layers of the stack is an arc',
    (await page.locator('.stack-arcs path.conflict-arc').count()) >= 1,
  );

  // Click a layer: selects its node (URL, aria), and the graph shows it selected.
  await page.locator('.band[data-path="AGENTS.md"]').click();
  await settle(300);
  check(
    'clicking a layer selects its node',
    (await hash()).includes('sel=instruction%3AAGENTS.md'),
    await hash(),
  );
  check(
    'the clicked layer is marked selected',
    (await page.locator('.band[data-path="AGENTS.md"]').getAttribute('aria-pressed')) === 'true',
  );
  // Keyboard inside the stack: ArrowDown moves to the next band.
  await page.locator('.band[data-path="AGENTS.md"]').focus();
  await page.keyboard.press('ArrowDown');
  check(
    'ArrowDown moves focus to the next layer',
    (await page.evaluate(() => document.activeElement?.getAttribute('data-path'))) ===
      'packages/api/AGENTS.md',
  );
  await page.getByRole('radio', { name: 'Graph' }).click();
  await page.waitForSelector('.graph-canvas g.node.selected');
  await settle(300);
  check(
    'switching to the graph keeps the selection',
    (await page.locator('.graph-canvas g.node.selected').getAttribute('data-node-id')) ===
      'instruction:AGENTS.md',
  );
  check('the view switch writes the URL', !(await hash()).includes('view='), await hash());
  check(
    'multi-client rings: one slot per client',
    (await page
      .locator('.graph-canvas g.node.multi-client')
      .first()
      .locator('path.ring-slot')
      .count()) === 3,
  );

  // Palette: switch view and lens.
  await page.keyboard.press('Control+k');
  await page.keyboard.type('switch view client matrix');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.matrix tbody tr');
  await settle(300);
  check('palette switches to the matrix', (await hash()).includes('view=matrix'), await hash());
  await page.keyboard.press('Control+k');
  await page.keyboard.type('lens codex');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.context-view .stack');
  await settle(300);
  check(
    'palette lens opens the Codex context stack',
    (await hash()).includes('view=context') && (await hash()).includes('cl=codex'),
    await hash(),
  );
  await page.goBack();
  await page.waitForSelector('.matrix tbody tr');
  await settle(300);
  check('Back returns to the matrix', (await hash()).includes('view=matrix'), await hash());

  // Matrix: sortable, keyboard navigable, Enter selects.
  await page.locator('.matrix thead th.col-codex button').click();
  check(
    'a client column sorts',
    (await page.locator('.matrix thead th.col-codex').getAttribute('aria-sort')) === 'descending',
  );
  await page.locator('.matrix thead th.col-path button').click();
  await page.locator('.matrix tbody th').first().focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  check(
    'arrows move the grid focus',
    (await page.evaluate(() => document.activeElement?.id)) === 'matrix-cell-1-1',
  );
  await page.keyboard.press('End');
  check(
    'End moves to the last column',
    (await page.evaluate(() => document.activeElement?.id)) === 'matrix-cell-1-5',
  );
  check(
    'only the focused cell is a tab stop',
    (await page.locator('.matrix tbody [tabindex="0"]').count()) === 1,
  );
  const path = await page.locator('.matrix tbody tr').nth(1).locator('th').textContent();
  await page.keyboard.press('Enter');
  await settle(300);
  check(
    'Enter selects the row’s node',
    (await page.locator('.matrix tbody tr').nth(1).getAttribute('aria-selected')) === 'true' &&
      (await hash()).includes('sel='),
    `${path} ${await hash()}`,
  );
}

/** Graph DOM without volatile bits (camera transform, focus ring), for identity checks. */
async function graphMarkup(page) {
  return page.locator('.graph-canvas > g').evaluate((g) => g.innerHTML);
}

/** Bounding boxes of the drawn graph (nodes and clusters) and of the canvas. */
async function graphRects(page) {
  return page.evaluate(() => {
    const svg = document.querySelector('svg.graph-canvas')?.getBoundingClientRect();
    const boxes = [
      ...document.querySelectorAll('.graph-canvas g.node, .graph-canvas g.cluster'),
    ].map((e) => e.getBoundingClientRect());
    if (!svg || boxes.length === 0) return null;
    return {
      svg: { top: svg.top, left: svg.left, bottom: svg.bottom, right: svg.right },
      graph: {
        top: Math.min(...boxes.map((b) => b.top)),
        left: Math.min(...boxes.map((b) => b.left)),
        bottom: Math.max(...boxes.map((b) => b.bottom)),
        right: Math.max(...boxes.map((b) => b.right)),
      },
    };
  });
}

/** Every node and cluster lies inside the canvas (fit mode keeps the whole graph in view). */
async function graphInViewport(page) {
  const r = await graphRects(page);
  if (!r) return false;
  const slack = 2;
  return (
    r.graph.top >= r.svg.top - slack &&
    r.graph.left >= r.svg.left - slack &&
    r.graph.bottom <= r.svg.bottom + slack &&
    r.graph.right <= r.svg.right + slack
  );
}

/** Node id → drawn transform. */
async function nodeTransforms(page) {
  return page
    .locator('.graph-canvas g.node')
    .evaluateAll((els) =>
      Object.fromEntries(els.map((e) => [e.dataset.nodeId, e.getAttribute('transform')])),
    );
}

async function runFindings(page, server, root, seedFindings) {
  const hash = () => page.evaluate(() => window.location.hash);
  const settle = (ms = SETTLE_MS) => page.waitForTimeout(ms);
  await page.goto('about:blank');
  await page.goto(server.url);
  await page.waitForSelector('.graph-canvas g.node');
  await settle();
  const aiElements = () =>
    page
      .locator(
        '.graph-canvas .annotations, .graph-canvas .finding-badge, .graph-canvas .stale-mark, #stale-hatch',
      )
      .count();
  check(
    'annotations are off by default',
    (await page.getByLabel('AI annotations').isChecked()) === false,
  );
  check('off: no AI element in the graph', (await aiElements()) === 0);
  const before = await graphMarkup(page);
  const positions = await nodeTransforms(page);

  await page.getByLabel('AI annotations').check();
  await page.waitForSelector('.graph-canvas g.annotation');
  await settle();
  check(
    'the toggle writes annotations=on',
    (await hash()).includes('annotations=on'),
    await hash(),
  );
  const api = await page.evaluate(async () => (await fetch('/api/findings')).json());
  const expected = [];
  for (const f of api.findings) {
    const nodes = [...new Set(f.citations.map((c) => c.nodeId))];
    for (let i = 0; i < nodes.length; i++)
      for (let j = i + 1; j < nodes.length; j++) expected.push(`${f.id}|${nodes[i]}|${nodes[j]}`);
  }
  const drawn = await page
    .locator('.graph-canvas g.annotation')
    .evaluateAll((els) =>
      els.map((e) => `${e.dataset.findingId}|${e.dataset.source}|${e.dataset.target}`),
    );
  check(
    'on: each finding is an arc between its cited nodes',
    expected.length === 4 && [...expected].sort().join() === [...drawn].sort().join(),
    `${drawn.length} drawn, ${expected.length} expected`,
  );
  check(
    'on: the contradiction joins CLAUDE.md and AGENTS.md',
    (await page
      .locator(
        '.graph-canvas g.annotation.severity-error[data-source="instruction:CLAUDE.md"][data-target="instruction:AGENTS.md"]',
      )
      .count()) === 1,
  );
  check(
    'on: no node moved',
    JSON.stringify(await nodeTransforms(page)) === JSON.stringify(positions),
  );
  check(
    'on: the fitted graph still fits the (smaller) canvas',
    await graphInViewport(page),
    JSON.stringify(await graphRects(page)),
  );
  check(
    'on: finding badges on cited nodes',
    (await page.locator('.graph-canvas .finding-badge').count()) >= 6,
  );
  check(
    'legend names the AI layer',
    (await page.locator('.legend-ai h2').textContent())?.includes('AI annotation (host model)') ===
      true,
  );

  // Stale: the edited file is hatched, its finding is faded and tagged, the banner says so.
  check(
    'stale file is hatched',
    (await page.locator('.graph-canvas g.node.stale-file .stale-mark').count()) === 1,
  );
  check(
    'stale finding arc differs',
    (await page.locator('.graph-canvas g.annotation.stale').count()) === 1,
  );
  check(
    'stale finding is tagged in the list',
    (await page.locator('.finding-option.stale .tag.stale').count()) === 1,
  );
  check(
    'the banner counts changed files and stale findings (H5)',
    (await page.locator('.analysis-banner').textContent())?.includes(
      '1 file changed since analysis, 1 finding stale.',
    ) === true,
  );
  check(
    'the banner gives the re-run command',
    (await page.locator('.analysis-banner code').textContent())?.includes('analyze prepare') ===
      true,
  );

  // Exact span: the inspector marks exactly the first citation's quote.
  const npm = api.findings.find((f) => f.kind === 'contradiction');
  await page.locator('.findings-panel [role=option]', { hasText: 'always use npm' }).click();
  await page.waitForSelector('.finding-inspector .source mark');
  await settle(300);
  check(
    'the highlighted span is exactly the quote',
    (await page.locator('.finding-inspector .source mark').textContent()) ===
      npm?.citations[0]?.quote,
    await page.locator('.finding-inspector .source mark').textContent(),
  );
  // The minimap folds and unfolds with one toggle that keeps keyboard focus.
  const mapToggle = page.locator('.minimap-box .minimap-toggle');
  if ((await mapToggle.count()) === 1) {
    await mapToggle.focus();
    await page.keyboard.press('Enter');
    const folded = await page.evaluate(() => ({
      focused: document.activeElement?.classList.contains('minimap-toggle') === true,
      svg: document.querySelectorAll('svg.minimap').length,
    }));
    await page.keyboard.press('Enter');
    const unfolded = await page.evaluate(() => ({
      focused: document.activeElement?.classList.contains('minimap-toggle') === true,
      svg: document.querySelectorAll('svg.minimap').length,
    }));
    check(
      'the minimap toggle folds and unfolds and keeps focus',
      folded.focused && folded.svg === 0 && unfolded.focused && unfolded.svg === 1,
      JSON.stringify({ folded, unfolded }),
    );
  } else check('the minimap is shown when focused on a finding', false);
  check('selecting writes fnd', (await hash()).includes(`fnd=${npm?.id}`));
  check(
    'the model is labelled self-reported',
    (await page.locator('.finding-inspector').textContent())?.includes(
      'self-reported, unverified',
    ) === true,
  );
  const rule = page.locator('.finding-rules a', { hasText: 'Source' }).first();
  check(
    'rubric source is an https link',
    (await rule.getAttribute('href'))?.startsWith('https://') === true,
  );
  await page.locator('.finding-citations button', { hasText: 'Show in source' }).first().click();
  await settle(300);
  check(
    'the second citation highlights its quote',
    (await page.locator('.finding-inspector .source mark').textContent()) ===
      npm?.citations[1]?.quote,
  );

  // Lens: Codex keeps its findings, dims files it does not read.
  const listed = () => page.locator('.findings-panel [role=option]').count();
  const all = await listed();
  await page.locator('.lens-switch button', { hasText: 'Codex' }).click();
  await settle(300);
  const codex = await listed();
  check('the lens filters findings by client', codex > 0 && codex < all, `${codex} of ${all}`);
  check(
    'the lens dims files the client does not read',
    (await page
      .locator('.graph-canvas g.node.lens-out[data-node-id="instruction:CLAUDE.md"]')
      .count()) === 1 &&
      (await page
        .locator('.graph-canvas g.node.lens-out[data-node-id="instruction:AGENTS.md"]')
        .count()) === 0,
  );
  check('the lens is in the URL', (await hash()).includes('lens=codex'));
  await page.locator('.lens-stack-link').click();
  await page.waitForSelector('.context-view .stack');
  check(
    'the lens links to its context stack',
    (
      await page.locator('.context-view .segmented [aria-checked=true]').first().textContent()
    )?.includes('Codex') === true,
  );
  await page.locator('.lens-switch button', { hasText: 'All clients' }).click();
  await page.locator('.view-switch button', { hasText: 'Context stack' }).click();
  await page.locator('.context-view .segmented button', { hasText: 'Cursor' }).click();
  await page.waitForSelector('.stack-arcs path.finding-arc');
  check(
    'the context stack draws AI finding arcs',
    (await page.locator('.stack-arcs path.finding-arc').count()) >= 1,
  );
  await page.locator('.view-switch button', { hasText: 'Graph' }).click();
  await settle(300);

  // Dismiss persists across reload and re-run.
  await page.locator('.findings-panel [role=option]', { hasText: 'always use npm' }).click();
  await page.locator('.triage-actions button', { hasText: 'Dismiss' }).click();
  await settle(500);
  const hidden = async () =>
    (await page.locator('.findings-panel [role=option]', { hasText: 'always use npm' }).count()) ===
    0;
  check('dismiss hides the finding', await hidden());
  await page.reload();
  await page.waitForSelector('.findings-panel');
  await settle();
  check('dismiss survives a reload', await hidden());
  await seedFindings(root, { runPrefix: 'rerun' });
  await page.locator('.toolbar button', { hasText: 'Rescan' }).click();
  await settle();
  await page.reload();
  await page.waitForSelector('.findings-panel');
  await settle();
  const after = await page.evaluate(async () => (await fetch('/api/findings')).json());
  check(
    'dismiss survives a re-run (same id reported again)',
    (await hidden()) &&
      after.findings.some((f) => f.id === npm?.id && f.runIds.length > 2) &&
      after.triage.some((t) => t.findingId === npm?.id && t.state === 'dismissed'),
  );
  await page.getByLabel('Show dismissed').check();
  check(
    'show dismissed brings it back, marked',
    (await page.locator('.finding-option.dismissed', { hasText: 'always use npm' }).count()) === 1,
  );

  // Off again: the graph DOM is exactly what it was before annotations were turned on.
  await page.goto('about:blank');
  await page.goto(server.url);
  await page.waitForSelector('.graph-canvas g.node');
  await settle();
  await page.getByLabel('AI annotations').check();
  await page.waitForSelector('.graph-canvas g.annotation');
  await settle();
  await page.getByLabel('AI annotations').uncheck();
  await settle();
  check('off again: no AI element', (await aiElements()) === 0);
  const afterMarkup = await graphMarkup(page);
  check(
    'off again: the graph DOM is identical',
    afterMarkup === before,
    `${before.length} vs ${afterMarkup.length}`,
  );
  check('off again: the fitted graph fits the canvas', await graphInViewport(page));

  // Rescan with the inspector open: the open citation refetches and shows the file as changed.
  await page.goto('about:blank');
  await page.goto(`${server.url}#annotations=on&dism=1&fnd=${npm?.id}`);
  await page.waitForSelector('.finding-inspector .source mark');
  await settle(300);
  await writeFile(
    path.join(root, 'CLAUDE.md'),
    `${await readFile(path.join(root, 'CLAUDE.md'), 'utf8')}\nEdited while the inspector is open.\n`,
  );
  await page.locator('.toolbar button', { hasText: 'Rescan' }).click();
  await page
    .waitForSelector('.finding-inspector .source .error', { timeout: 10_000 })
    .catch(() => {});
  check(
    'rescan with the inspector open: the span is no longer shown on the changed file',
    (await page.locator('.finding-inspector .source mark').count()) === 0 &&
      (await page.locator('.finding-inspector .source .error').textContent())?.includes(
        'file changed since the analysis',
      ) === true,
  );

  // Hiding the selected finding with a filter closes its inspector.
  await page.goto('about:blank');
  await page.goto(`${server.url}#annotations=on&dism=1&fnd=${npm?.id}`);
  await page.waitForSelector('.finding-inspector');
  await page.locator('.findings-panel label', { hasText: 'error' }).locator('input').uncheck();
  await settle(300);
  check(
    'a filter that hides the selected finding closes its inspector',
    (await page.locator('.finding-inspector').count()) === 0 && !(await hash()).includes('fnd='),
    await hash(),
  );
}

/** Synthetic repository size and first-frame budget for the scale check (generous for CI). */
const SCALE_NODES = 2000;
const SCALE_FIRST_DRAW_MS = 20_000;

/** Centre (client px) and id of drawn node proxies, optionally only those inside the canvas. */
async function proxyCentres(page, selector = 'g.node') {
  return page.evaluate((sel) => {
    const frame = document.querySelector('svg.graph-canvas')?.getBoundingClientRect();
    if (!frame) return [];
    return [...document.querySelectorAll(`.graph-canvas ${sel}`)]
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          id: el.getAttribute('data-node-id'),
          x: r.left + r.width / 2,
          y: r.top + r.height / 2,
        };
      })
      .filter(
        (c) =>
          c.x > frame.left + 40 &&
          c.x < frame.right - 220 &&
          c.y > frame.top + 40 &&
          c.y < frame.bottom - 40,
      );
  }, selector);
}

/** Alpha of the canvas pixel under a client point (0 when nothing is drawn there). */
async function canvasAlphaAt(page, x, y) {
  return page.evaluate(
    ([cx, cy]) => {
      const canvas = document.querySelector('.graph-raster canvas');
      if (!canvas) return -1;
      const r = canvas.getBoundingClientRect();
      const sx = Math.round(((cx - r.left) * canvas.width) / r.width);
      const sy = Math.round(((cy - r.top) * canvas.height) / r.height);
      return canvas.getContext('2d').getImageData(sx, sy, 1, 1).data[3];
    },
    [x, y],
  );
}

/** Captures downloads in the page (blob links) instead of the browser's download manager. */
async function captureDownloads(page) {
  await page.evaluate(() => {
    window.__exports = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (!this.download) return click.call(this);
      const name = this.download;
      fetch(this.href)
        .then((r) => r.arrayBuffer())
        .then((b) => {
          const bytes = new Uint8Array(b);
          window.__exports.push({
            name,
            size: bytes.length,
            head: [...bytes.slice(0, 24)],
            text: name.endsWith('.png') ? null : new TextDecoder().decode(bytes),
          });
        });
    };
  });
}

/** Runs one export (palette command) and returns the captured file. */
async function exportVia(page, label) {
  const count = await page.evaluate(() => window.__exports.length);
  await page.keyboard.press('Control+k');
  await page.keyboard.type(label);
  await page.keyboard.press('Enter');
  await page.waitForFunction((n) => window.__exports.length > n, count, { timeout: 60_000 });
  return page.evaluate((n) => window.__exports[n], count);
}

/** UI5: the canvas renderer keeps every interaction contract of the SVG one. */
async function runCanvas(page, server) {
  const settle = (ms = SETTLE_MS) => page.waitForTimeout(ms);
  const hash = () => page.evaluate(() => window.location.hash);
  await page.goto('about:blank');
  await page.goto(`${server.url}?render=svg`);
  await page.waitForSelector('.graph-canvas g.node');
  const svgNodes = await page.locator('.graph-canvas g.node').count();
  await page.goto('about:blank');
  await page.goto(`${server.url}?render=canvas`);
  await page.waitForSelector('.graph-canvas[data-renderer=canvas] g.node');
  await page.waitForFunction(
    () => performance.getEntriesByName('sv-canvas-first-draw').length > 0,
    null,
    { timeout: 30_000 },
  );
  await settle();
  check(
    '?render=canvas draws on a canvas',
    (await page.locator('.graph-raster canvas').count()) === 1,
  );
  check(
    'canvas mode keeps one proxy per node',
    (await page.locator('.graph-canvas g.node').count()) === svgNodes,
    `${svgNodes}`,
  );
  check(
    'proxies carry no drawing (shapes are on the canvas)',
    (await page.locator('.graph-canvas g.node path.shape').count()) === 0 &&
      (await page.locator('.graph-canvas g.cluster').count()) === 0,
  );
  check(
    'cluster headers stay in the SVG (keyboard toggles)',
    (await page.locator('.graph-canvas g.cluster-header').count()) > 0,
  );
  const centres = await proxyCentres(page);
  const target = centres[0];
  check('a node proxy lies in view', target !== undefined);
  if (!target) return;
  check('the canvas has paint under a node', (await canvasAlphaAt(page, target.x, target.y)) > 0);

  // Hover through the quadtree: the card opens and describes the proxy.
  await page.mouse.move(target.x, target.y);
  await page.waitForSelector('.hover-card', { timeout: 5_000 }).catch(() => {});
  check(
    'hovering a drawn node opens its hover card',
    (await page.locator('.hover-card').count()) === 1,
  );
  check(
    'the hover card describes the node proxy',
    (await page
      .locator(`.graph-canvas g.node[data-node-id="${target.id}"]`)
      .getAttribute('aria-describedby')) === 'hover-card',
  );
  await page.mouse.move(5, 5);
  await settle(400);

  // Click through the quadtree selects; the SVG keeps exactly the selection's edges.
  await page.mouse.click(target.x, target.y);
  await settle(400);
  check(
    'clicking a drawn node selects it',
    (await hash()).includes(`sel=${encodeURIComponent(target.id)}`),
    await hash(),
  );
  check(
    'the selected proxy is marked',
    (await page.locator('.graph-canvas g.node.selected').getAttribute('data-node-id')) ===
      target.id,
  );
  const overlay = await page.evaluate((id) => {
    const edges = [...document.querySelectorAll('.graph-canvas g.edge')];
    return {
      count: edges.length,
      allSelection: edges.every(
        (e) => e.classList.contains('flow') || e.classList.contains('incident'),
      ),
      id,
    };
  }, target.id);
  check(
    'the SVG overlay draws only selection / load-path edges',
    overlay.allSelection,
    `${overlay.count}`,
  );
  // A click on empty canvas does not select anything else.
  const frame = await page.locator('svg.graph-canvas').boundingBox();
  if (frame) await page.mouse.click(frame.x + 6, frame.y + frame.height - 6);
  await settle(300);
  check('a click on empty canvas keeps the selection', (await hash()).includes('sel='));

  // Keyboard: roving focus moves between proxies, Enter selects, P pins / unpins.
  await page.keyboard.press('Shift');
  await page.locator('.graph-canvas g.node').first().focus();
  const firstFocused = await page.evaluate(() =>
    document.activeElement?.getAttribute('data-node-id'),
  );
  await page.keyboard.press('ArrowRight');
  const nextFocused = await page.evaluate(() =>
    document.activeElement?.getAttribute('data-node-id'),
  );
  check(
    'arrow keys move focus between proxies',
    Boolean(nextFocused) && nextFocused !== firstFocused,
  );
  await page.keyboard.press('Enter');
  await settle(300);
  check(
    'Enter on a focused proxy selects it',
    (await hash()).includes(`sel=${encodeURIComponent(nextFocused ?? '')}`),
  );
  await page.keyboard.press('p');
  await settle(300);
  check(
    'P pins the focused proxy',
    (await page.locator('.graph-canvas g.node.pinned').count()) === 1,
  );
  await page.locator('.graph-canvas g.node.pinned').first().focus();
  await page.keyboard.press('p');
  await settle(300);
  check('P again unpins it', (await page.locator('.graph-canvas g.node.pinned').count()) === 0);

  // Drag through the quadtree: a release past the click distance pins the node where it landed.
  await page.getByRole('button', { name: 'Fit graph to view' }).click();
  await settle();
  const [drag] = await proxyCentres(page);
  if (drag) {
    const before = await page
      .locator(`.graph-canvas g.node[data-node-id="${drag.id}"]`)
      .getAttribute('transform');
    await page.mouse.move(drag.x, drag.y);
    await page.mouse.down();
    await page.mouse.move(drag.x + 30, drag.y + 70, { steps: 6 });
    await page.mouse.up();
    await settle(500);
    const proxy = page.locator(`.graph-canvas g.node[data-node-id="${drag.id}"]`);
    check(
      'dragging a drawn node pins it where it was dropped',
      (await proxy.getAttribute('class'))?.includes('pinned') === true &&
        (await proxy.getAttribute('transform')) !== before,
    );
    await page.getByRole('button', { name: 'Reset layout' }).click();
    await settle();
  } else check('a node proxy to drag lies in view', false);

  // A relayout closes the hover card and forgets the hovered node: moving inside the same node
  // opens the card again. Pinning another, keyboard-focused node relayouts without moving it.
  const [hoverA, pinB] = await proxyCentres(page);
  if (hoverA && pinB) {
    await page.keyboard.press('Shift');
    await page.locator(`.graph-canvas g.node[data-node-id="${pinB.id}"]`).focus();
    await page.mouse.move(hoverA.x, hoverA.y);
    await page.waitForSelector('.hover-card', { timeout: 5_000 }).catch(() => {});
    const layoutBefore = await page
      .locator(`.graph-canvas g.node[data-node-id="${hoverA.id}"]`)
      .getAttribute('transform');
    await page.keyboard.press('p');
    await settle(400);
    const still =
      (await page
        .locator(`.graph-canvas g.node[data-node-id="${hoverA.id}"]`)
        .getAttribute('transform')) === layoutBefore;
    await page.mouse.move(hoverA.x + 1, hoverA.y + 1);
    await page.waitForSelector('.hover-card', { timeout: 3_000 }).catch(() => {});
    const card = await page.locator('.hover-card').count();
    check(
      'after a relayout, moving inside the hovered node opens its card again',
      still && card === 1,
      `node kept its place: ${still}, cards: ${card}`,
    );
    await page.locator(`.graph-canvas g.node[data-node-id="${pinB.id}"]`).focus();
    await page.keyboard.press('p');
    await page.mouse.move(5, 5);
    await settle(400);
  } else check('two node proxies lie in view', false);

  // Focus survives a renderer switch: with the threshold at the expanded node count, collapsing
  // a cluster from the keyboard drops below it (canvas -> SVG) and expanding goes back.
  await page.goto('about:blank');
  await page.goto(`${server.url}?render=svg`);
  await page.waitForSelector('.graph-canvas g.node');
  const expanded = await page.locator('.graph-canvas g.node').count();
  await page.goto('about:blank');
  await page.goto(`${server.url}?render=${expanded}`);
  await page.waitForSelector('.graph-canvas[data-renderer=canvas] g.cluster-header');
  await settle();
  const focusedHeader = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      return el?.classList.contains('cluster-header')
        ? (el.querySelector('.cluster-name')?.textContent ?? '')
        : null;
    });
  await page.keyboard.press('Shift');
  await page.locator('.graph-canvas g.cluster-header').first().focus();
  const header = await focusedHeader();
  await page.keyboard.press('Enter');
  await page
    .waitForSelector('.graph-canvas[data-renderer=svg]', { timeout: 5_000 })
    .catch(() => {});
  await settle(300);
  const afterCollapse = await focusedHeader();
  const collapsedMode = await page.locator('svg.graph-canvas').getAttribute('data-renderer');
  await page.keyboard.press('Enter');
  await page
    .waitForSelector('.graph-canvas[data-renderer=canvas]', { timeout: 5_000 })
    .catch(() => {});
  await settle(300);
  const afterExpand = await focusedHeader();
  const expandedMode = await page.locator('svg.graph-canvas').getAttribute('data-renderer');
  check(
    'keyboard focus stays on the cluster header across renderer switches',
    header !== null &&
      collapsedMode === 'svg' &&
      expandedMode === 'canvas' &&
      afterCollapse === header &&
      afterExpand === header,
    `${header} -> ${collapsedMode} ${afterCollapse} -> ${expandedMode} ${afterExpand}`,
  );

  // Filters that hide every item move focus to a labelled stand-in, never to the page body;
  // showing items again moves it back to the graph's tab stop.
  for (const mode of ['svg', 'canvas']) {
    await page.goto('about:blank');
    await page.goto(`${server.url}?render=${mode}`);
    await page.waitForSelector('.graph-canvas g.node');
    await settle();
    await page.keyboard.press('Shift');
    await page.locator('.graph-canvas g.node').first().focus();
    await page.evaluate(() => {
      window.location.hash = 'kind=-';
    });
    await page.waitForFunction(
      () => document.querySelectorAll('.graph-canvas g.node').length === 0,
    );
    await settle(400);
    const emptyFocus = await page.evaluate(() => {
      const el = document.activeElement;
      return {
        stand: el?.classList.contains('empty-focus') ?? false,
        label: el?.getAttribute('aria-label'),
        tab: el?.getAttribute('tabindex'),
      };
    });
    await page.evaluate(() => {
      window.location.hash = '';
    });
    await page.waitForSelector('.graph-canvas g.node');
    await settle(400);
    const back = await page.evaluate(
      () =>
        document.activeElement?.matches('.graph-canvas g.node, .graph-canvas g.cluster-header') ??
        false,
    );
    check(
      `${mode}: hiding every item keeps focus in the graph (labelled stand-in), and it returns`,
      emptyFocus.stand &&
        emptyFocus.label === 'Graph, no visible items' &&
        emptyFocus.tab === '0' &&
        back,
      JSON.stringify({ ...emptyFocus, back }),
    );
  }

  // Touch: a one-finger drag on a drawn node moves and pins it (D3 hands the drag a TouchEvent,
  // resolved by its identifier); touch is emulated through CDP for this part only.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await page.goto('about:blank');
  await page.goto(`${server.url}?render=canvas`);
  await page.waitForFunction(
    () => performance.getEntriesByName('sv-canvas-first-draw').length > 0,
    null,
    { timeout: 30_000 },
  );
  await settle();
  const [touch] = await proxyCentres(page);
  if (touch) {
    const proxy = page.locator(`.graph-canvas g.node[data-node-id="${touch.id}"]`);
    const before = await proxy.getAttribute('transform');
    const at = (x, y) => [{ x, y, id: 1, radiusX: 2, radiusY: 2, force: 1 }];
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: at(touch.x, touch.y),
    });
    for (let i = 1; i <= 6; i++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: at(touch.x + 5 * i, touch.y + 12 * i),
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await settle(500);
    check(
      'a touch drag on a drawn node pins it where it was dropped',
      (await proxy.getAttribute('class'))?.includes('pinned') === true &&
        (await proxy.getAttribute('transform')) !== before,
      `${before} -> ${await proxy.getAttribute('transform')}`,
    );
  } else check('a node proxy to touch lies in view', false);
  // A second finger during a node drag: the drag is cancelled cleanly (node back in place,
  // the selection's overlay edges shown again) and zoom takes the gesture over.
  const linked = await page.evaluate(async () => {
    const g = await (await fetch('/api/graph')).json();
    return [...new Set(g.edges.flatMap((e) => [e.source, e.target]))];
  });
  const pinnedNow = new Set(
    await page
      .locator('.graph-canvas g.node.pinned')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-node-id'))),
  );
  const pick = (await proxyCentres(page)).find(
    (c) => linked.includes(c.id) && !pinnedNow.has(c.id),
  );
  if (pick) {
    await page.evaluate((id) => {
      window.location.hash = `sel=${encodeURIComponent(id)}`;
    }, pick.id);
    await settle(500);
    const [c] = (await proxyCentres(page)).filter((p) => p.id === pick.id);
    const proxy = page.locator(`.graph-canvas g.node[data-node-id="${pick.id}"]`);
    const before = await proxy.getAttribute('transform');
    const cameraBefore = await camera(page);
    const edgesBefore = await page.locator('.graph-canvas g.edge').count();
    const f1 = (x, y) => ({ x, y, id: 1, radiusX: 2, radiusY: 2, force: 1 });
    const f2 = (x, y) => ({ x, y, id: 2, radiusX: 2, radiusY: 2, force: 1 });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [f1(c.x, c.y)] });
    for (let i = 1; i <= 4; i++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [f1(c.x + 6 * i, c.y + 10 * i)],
      });
    }
    const hiddenMid = await page.evaluate(
      () =>
        [...document.querySelectorAll('.graph-canvas g.edge')].filter(
          (e) => e.style.display === 'none',
        ).length,
    );
    // The second finger lands inside the graph frame, away from the first one.
    const box = await page.locator('svg.graph-canvas').boundingBox();
    const x2 = box ? box.x + box.width * 0.75 : c.x + 200;
    const y2 = box ? box.y + box.height * 0.5 : c.y + 40;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [f1(c.x + 24, c.y + 40), f2(x2, y2)],
    });
    for (let i = 1; i <= 5; i++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [f1(c.x + 24 + 8 * i, c.y + 40 + 4 * i), f2(x2 - 8 * i, y2 - 4 * i)],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await settle(500);
    const after = await page.evaluate((id) => {
      const edges = [...document.querySelectorAll('.graph-canvas g.edge')];
      const node = document.querySelector(`.graph-canvas g.node[data-node-id="${CSS.escape(id)}"]`);
      return {
        hidden: edges.filter((e) => e.style.display === 'none').length,
        edges: edges.length,
        transform: node?.getAttribute('transform'),
        pinned: node?.classList.contains('pinned') ?? false,
      };
    }, pick.id);
    const cameraAfter = await camera(page);
    check(
      'a second finger cancels a node drag cleanly and hands the gesture to zoom',
      edgesBefore > 0 &&
        hiddenMid > 0 &&
        after.hidden === 0 &&
        after.edges === edgesBefore &&
        after.transform === before &&
        !after.pinned &&
        cameraBefore !== null &&
        cameraAfter !== null &&
        (cameraAfter.x !== cameraBefore.x ||
          cameraAfter.y !== cameraBefore.y ||
          cameraAfter.k !== cameraBefore.k),
      JSON.stringify({ edgesBefore, hiddenMid, ...after, before, cameraBefore, cameraAfter }),
    );
  } else check('a linked node proxy to drag lies in view', false);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await cdp.detach();
  await page.goto('about:blank');
  await page.goto(`${server.url}?render=canvas`);
  await page.waitForSelector('.graph-canvas g.node');
  if ((await page.locator('.graph-canvas g.node.pinned').count()) > 0) {
    await page.getByRole('button', { name: 'Reset layout' }).click();
    await settle();
  }

  // Annotations and the lens keep working: arcs in the SVG, lens dimming on the proxies.
  await page.goto('about:blank');
  await page.goto(`${server.url}?render=canvas#annotations=on&lens=codex`);
  await page.waitForSelector('.graph-canvas[data-renderer=canvas] g.annotation', {
    timeout: 30_000,
  });
  await settle();
  check(
    'AI annotation arcs are drawn in canvas mode',
    (await page.locator('g.annotation').count()) > 0,
  );
  check(
    'the lens dims proxies in canvas mode',
    (await page.locator('g.node.lens-out').count()) > 0,
  );
}

/** UI5 exports: SVG (text-safe, renderer-independent), PNG (2×), graph JSON. */
async function runExports(page, server) {
  const files = {};
  for (const mode of ['svg', 'canvas']) {
    await page.goto('about:blank');
    await page.goto(`${server.url}?render=${mode}`);
    await page.waitForSelector('.graph-canvas g.node');
    await page.waitForTimeout(SETTLE_MS);
    await captureDownloads(page);
    files[mode] = await exportVia(page, 'export as svg');
  }
  const svg = files.svg?.text ?? '';
  check(
    'SVG export is an SVG document',
    /^<\?xml[^>]*>\s*<svg /.test(svg) && svg.includes('<path'),
  );
  check(
    'SVG export is text-safe (no script, handlers, links or remote urls)',
    !/<script|<foreignObject|\son\w+=|href=|javascript:|url\((?!["']?#|&quot;#)/i.test(
      (svg.match(/<[^>]*>/g) ?? []).join(''),
    ),
  );
  check('SVG export inlines the theme (no class-only styling)', /style="fill:/.test(svg));
  check(
    'SVG export is the same from the SVG and the canvas renderer',
    svg === (files.canvas?.text ?? ''),
    `${svg.length} vs ${files.canvas?.text?.length}`,
  );
  const m = /<svg [^>]*width="(\d+)" height="(\d+)"/.exec(svg);
  const png = await exportVia(page, 'export as png');
  const be32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const isPng =
    png.head
      .slice(1, 4)
      .map((c) => String.fromCharCode(c))
      .join('') === 'PNG';
  check(
    'PNG export is a PNG at twice the SVG size',
    isPng &&
      m !== null &&
      be32(png.head, 16) === Number(m[1]) * 2 &&
      be32(png.head, 20) === Number(m[2]) * 2,
    m ? `${be32(png.head, 16)}x${be32(png.head, 20)} for ${m[1]}x${m[2]}` : 'no size',
  );
  const json = await exportVia(page, 'export graph json');
  const served = await page.evaluate(async () => (await fetch('/api/graph')).json());
  let exported = null;
  try {
    exported = JSON.parse(json.text);
  } catch {
    exported = null;
  }
  const servedEdges = served.edges
    .filter((e) => e.evidence !== 'annotation' && e.relation !== 'annotation')
    .map((e) => e.id);
  const NODE_KEYS = new Set(['id', 'kind', 'name', 'engine', 'path', 'contentHash']);
  check(
    'graph JSON is the served graph structure (annotation edges left out)',
    exported?.format === 'skills-visualizer-graph-export' &&
      exported.nodes.length === served.nodes.length &&
      JSON.stringify(exported.edges.map((e) => e.id)) === JSON.stringify(servedEdges) &&
      exported.findings === undefined,
    exported ? `${exported.nodes.length} nodes, ${exported.edges.length} edges` : 'not JSON',
  );
  check(
    'graph JSON keeps allowlisted fields only (no frontmatter, attributes or messages)',
    exported?.nodes.every((n) => Object.keys(n).every((k) => NODE_KEYS.has(k))) === true &&
      !/"(frontmatter|attributes|message|description|quote)"\s*:/.test(json.text),
  );
  // The dialog: modal, opened from the toolbar, its status names the saved file.
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await page.waitForSelector('dialog.export-dialog[open]');
  await page.getByRole('button', { name: 'Graph JSON', exact: true }).click();
  await page.waitForFunction(() =>
    document.querySelector('.export-status')?.textContent?.startsWith('Saved '),
  );
  check('the export dialog reports the saved file', true);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  check(
    'Escape closes the export dialog',
    (await page.locator('dialog.export-dialog[open]').count()) === 0,
  );

  // The lens greys nodes with a CSS filter; the export bakes that grey into the colours.
  await page.goto('about:blank');
  await page.goto(`${server.url}?render=svg#lens=codex`);
  await page.waitForSelector('.graph-canvas g.node.lens-out');
  await page.waitForTimeout(SETTLE_MS);
  await captureDownloads(page);
  const lensSvg = await exportVia(page, 'export as svg');
  const lens = await page.evaluate((text) => {
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    const rgb = (v) => {
      const m = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(v ?? '');
      if (m) return [Number(m[1]), Number(m[2]), Number(m[3])];
      const c = /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(v ?? '');
      return c ? [Number(c[1]) * 255, Number(c[2]) * 255, Number(c[3]) * 255] : null;
    };
    const colours = (root) =>
      [...root.querySelectorAll('[style]')].flatMap((el) => {
        const style = el.getAttribute('style') ?? '';
        return ['fill', 'stroke'].flatMap((p) => {
          const m = new RegExp(`(?:^|;)${p}:([^;]+)`).exec(style);
          const c = m ? rgb(m[1]) : null;
          return c ? [c] : [];
        });
      });
    const grey = (c) => Math.max(...c) - Math.min(...c) <= 1.5;
    const out = [...doc.querySelectorAll('g.node.lens-out')].flatMap(colours);
    const kept = [...doc.querySelectorAll('g.node:not(.lens-out)')].flatMap(colours);
    return {
      lensOut: doc.querySelectorAll('g.node.lens-out').length,
      outColours: out.length,
      allGrey: out.every(grey),
      keptColour: kept.some((c) => !grey(c)),
    };
  }, lensSvg.text ?? '');
  check(
    'a lens export bakes the grey of lens-out nodes into their colours',
    lens.lensOut > 0 && lens.outColours > 0 && lens.allGrey && lens.keptColour,
    JSON.stringify(lens),
  );

  // With annotations shown, the checkbox adds the shown findings and the edges derived from them.
  await page.goto('about:blank');
  await page.goto(`${server.url}?render=svg#annotations=on`);
  await page.waitForSelector('.findings-panel [role=option]', { timeout: 30_000 });
  await page.waitForTimeout(SETTLE_MS);
  await captureDownloads(page);
  const listed = await page.locator('.findings-panel [role=option]').count();
  // The SVG frame fits everything drawn, AI arcs and their marks included.
  const arcSvg = await exportVia(page, 'export as svg');
  const fit = await page.evaluate((text) => {
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    const svg = document.importNode(doc.documentElement, true);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:0;top:0;opacity:0;pointer-events:none';
    host.append(svg);
    document.body.append(host);
    const frame = svg.getBoundingClientRect();
    const shapes = [...svg.querySelectorAll('path, rect, text, circle, ellipse, polygon')];
    const outside = shapes.filter((el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return false;
      return (
        r.left < frame.left - 0.5 ||
        r.top < frame.top - 0.5 ||
        r.right > frame.right + 0.5 ||
        r.bottom > frame.bottom + 0.5
      );
    });
    const arcs = svg.querySelectorAll('g.annotation').length;
    host.remove();
    return { arcs, shapes: shapes.length, outside: outside.map((el) => el.getAttribute('class')) };
  }, arcSvg.text ?? '');
  check(
    'the SVG export frame contains every drawn shape, AI arcs included',
    fit.arcs > 0 && fit.outside.length === 0,
    `${fit.arcs} arcs, ${fit.shapes} shapes, outside: ${fit.outside.slice(0, 4).join(', ')}`,
  );
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await page.waitForSelector('dialog.export-dialog[open]');
  await page.locator('dialog.export-dialog input[type=checkbox]').check();
  const before = await page.evaluate(() => window.__exports.length);
  await page.getByRole('button', { name: 'Graph JSON', exact: true }).click();
  await page.waitForFunction((n) => window.__exports.length > n, before, { timeout: 60_000 });
  const annotated = await page.evaluate((n) => window.__exports[n], before);
  await page.keyboard.press('Escape');
  let withAi = null;
  try {
    withAi = JSON.parse(annotated.text);
  } catch {
    withAi = null;
  }
  const arcs = (withAi?.edges ?? []).filter((e) => e.relation === 'annotation');
  const findingIds = new Set((withAi?.findings ?? []).map((f) => f.id));
  const citedPair = (e) =>
    (withAi?.findings ?? []).some(
      (f) =>
        e.id.endsWith(`#finding-${f.id}`) &&
        f.citations.some((c) => c.nodeId === e.source) &&
        f.citations.some((c) => c.nodeId === e.target),
    );
  check(
    'graph JSON with annotations has the shown findings and their annotation edges',
    withAi !== null &&
      listed > 0 &&
      findingIds.size === listed &&
      arcs.length > 0 &&
      arcs.every(citedPair) &&
      !/"quote"\s*:/.test(annotated.text),
    `${findingIds.size} findings of ${listed} listed, ${arcs.length} annotation edges`,
  );
}

/** UI5 scale: a synthetic 2,000-node repository switches to canvas and draws within budget. */
async function runScale(context, startStaticServer, steps, origins) {
  const { materializeFiles } = await import('../src/test-support/fixtures.ts');
  const { syntheticRepoFiles } = await import('../src/test-support/synthetic-repo.ts');
  const root = await materializeFiles(syntheticRepoFiles({ files: SCALE_NODES }), 'synthetic');
  steps.push(() => rm(root, { recursive: true, force: true }));
  const stateDir = await mkdtemp(path.join(tmpdir(), 'sv-ui-check-scale-'));
  steps.push(() => rm(stateDir, { recursive: true, force: true }));
  const server = await startStaticServer({ root, port: 0, stateDir });
  steps.push(() => server.close());
  origins.add(new URL(server.url).origin);
  tokens.add(server.token);
  await context.addCookies([
    { name: 'sv_token', value: server.token, url: server.url, httpOnly: true, sameSite: 'Strict' },
  ]);
  const page = await context.newPage();
  steps.push(() => page.close());
  await page.goto(server.url);
  await page.waitForSelector('.graph-canvas g.node', { timeout: 60_000 });
  await page.waitForFunction(
    () => performance.getEntriesByName('sv-canvas-first-draw').length > 0,
    null,
    { timeout: 60_000 },
  );
  const timing = await page.evaluate(() => ({
    firstDraw: performance.getEntriesByName('sv-canvas-first-draw')[0]?.startTime ?? -1,
    nodes: document.querySelectorAll('.graph-canvas g.node').length,
    drawMs: Number(document.querySelector('.graph-raster canvas')?.dataset.drawMs ?? -1),
  }));
  console.log(
    `ui-check: scale ${timing.nodes} nodes: first canvas frame ${Math.round(timing.firstDraw)} ms after navigation, redraw ${timing.drawMs} ms`,
  );
  check(
    `a ${SCALE_NODES}-node repo switches to canvas on its own`,
    (await page.locator('.graph-canvas[data-renderer=canvas]').count()) === 1 &&
      timing.nodes >= SCALE_NODES,
  );
  check(
    `its first canvas frame lands within ${SCALE_FIRST_DRAW_MS} ms of navigation`,
    timing.firstDraw > 0 && timing.firstDraw < SCALE_FIRST_DRAW_MS,
    `${Math.round(timing.firstDraw)} ms`,
  );
  // Far zoom: titles step aside only where a summary pill replaces them.
  await page.waitForTimeout(400);
  const titles = await page.evaluate(() => {
    const heads = [...document.querySelectorAll('.graph-canvas g.cluster-head')];
    const hidden = (h) => {
      const t = h.querySelector('.cluster-title');
      return t ? getComputedStyle(t).opacity === '0' : false;
    };
    return {
      heads: heads.length,
      summarized: heads.filter((h) => h.classList.contains('summarized')).length,
      hiddenWithoutPill: heads.filter((h) => !h.classList.contains('summarized') && hidden(h))
        .length,
      shownWithPill: heads.filter((h) => h.classList.contains('summarized') && !hidden(h)).length,
    };
  });
  check(
    'at far zoom only titles covered by a summary pill step aside',
    titles.summarized > 0 && titles.hiddenWithoutPill === 0 && titles.shownWithPill === 0,
    JSON.stringify(titles),
  );
  // Zoom in and select through the quadtree.
  const frame = await page.locator('svg.graph-canvas').boundingBox();
  if (frame) {
    await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2);
    for (let i = 0; i < 8; i++) {
      await page.mouse.wheel(0, -200);
      await page.waitForTimeout(40);
    }
  }
  await page.waitForTimeout(400);
  const [target] = await proxyCentres(page);
  if (target) {
    await page.mouse.click(target.x, target.y);
    await page.waitForTimeout(400);
  }
  check(
    'a click on the large canvas selects the node under it',
    target !== undefined &&
      (await page.locator('.graph-canvas g.node.selected').getAttribute('data-node-id')) ===
        target.id,
  );
}

async function main() {
  const build = !process.argv.includes('--no-build');
  const requireBrowser = process.argv.includes('--require-browser');
  const executablePath = chromiumPath();
  if (!executablePath) {
    if (requireBrowser) throw new Error('ui-check: no Chromium found and --require-browser given.');
    console.log('ui-check: no Chromium found (set CHROMIUM_PATH to an absolute path); skipping.');
    return;
  }
  if (build && spawnSync('pnpm', ['build'], { cwd: REPO, stdio: 'inherit' }).status !== 0) {
    throw new Error('pnpm build failed');
  }
  const { chromium } = await import('playwright-core');
  const { startStaticServer } = await import('../src/server/node/main.ts');
  const { materializeFixture } = await import('../src/test-support/fixtures.ts');
  const { seedFindings } = await import('../src/test-support/seed-findings.ts');
  // Every resource is registered for teardown as soon as it exists (a failed launch included).
  const steps = [];
  try {
    const root = await materializeFixture('conflicts-basic');
    steps.push(() => rm(root, { recursive: true, force: true }));
    // H4: findings through the real prepare / submit path; one cited file edited afterwards.
    await seedFindings(root, { stale: true });
    const stateDir = await mkdtemp(path.join(tmpdir(), 'sv-ui-check-'));
    steps.push(() => rm(stateDir, { recursive: true, force: true }));
    const server = await startStaticServer({ root, port: 0, stateDir });
    steps.push(() => server.close());
    tokens.add(server.token);
    const browser = await chromium.launch({ executablePath, headless: true });
    steps.push(() => browser.close());
    /** Origins the browser may reach: the check servers only (the scale check adds its own). */
    const origins = new Set([new URL(server.url).origin]);
    const context = await browser.newContext({
      viewport: { width: 1600, height: 1000 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    await context.route('**/*', (route) => {
      let allowed = false;
      try {
        allowed = origins.has(new URL(route.request().url()).origin);
      } catch {
        allowed = false;
      }
      return allowed ? route.continue() : route.abort('blockedbyclient');
    });
    await context.addCookies([
      {
        name: 'sv_token',
        value: server.token,
        url: server.url,
        httpOnly: true,
        sameSite: 'Strict',
      },
    ]);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await run(page, server);
    await runFindings(page, server, root, seedFindings);
    await runCanvas(page, server);
    await runExports(page, server);
    await runScale(context, startStaticServer, steps, origins);
    check('no page errors', errors.length === 0, redact(errors.join('; ')));
  } finally {
    for (const step of steps.reverse()) {
      try {
        await step();
      } catch (error) {
        console.error(`ui-check: teardown failed: ${redact(error?.stack ?? error)}`);
      }
    }
  }
  if (failures.length > 0) {
    console.error(`ui-check: ${failures.length} failed`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(redact(error?.stack ?? error));
  process.exitCode = 1;
});
