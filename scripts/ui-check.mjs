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
 * Exits 1 on any failed check. Without Chromium it prints a note and exits 0.
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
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
/** Server token, redacted from anything printed. */
let token = null;
const redact = (text) => (token ? String(text).split(token).join('[redacted]') : String(text));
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
}

async function main() {
  const build = !process.argv.includes('--no-build');
  const executablePath = chromiumPath();
  if (!executablePath) {
    console.log('ui-check: no Chromium found (set CHROMIUM_PATH to an absolute path); skipping.');
    return;
  }
  if (build && spawnSync('pnpm', ['build'], { cwd: REPO, stdio: 'inherit' }).status !== 0) {
    throw new Error('pnpm build failed');
  }
  const { chromium } = await import('playwright-core');
  const { startStaticServer } = await import('../src/server/node/main.ts');
  const { materializeFixture } = await import('../src/test-support/fixtures.ts');
  // Every resource is registered for teardown as soon as it exists (a failed launch included).
  const steps = [];
  try {
    const root = await materializeFixture('conflicts-basic');
    steps.push(() => rm(root, { recursive: true, force: true }));
    const stateDir = await mkdtemp(path.join(tmpdir(), 'sv-ui-check-'));
    steps.push(() => rm(stateDir, { recursive: true, force: true }));
    const server = await startStaticServer({ root, port: 0, stateDir });
    steps.push(() => server.close());
    token = server.token;
    const browser = await chromium.launch({ executablePath, headless: true });
    steps.push(() => browser.close());
    const origin = new URL(server.url).origin;
    const context = await browser.newContext({
      viewport: { width: 1600, height: 1000 },
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
    });
    await context.route('**/*', (route) => {
      let allowed = false;
      try {
        allowed = new URL(route.request().url()).origin === origin;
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
