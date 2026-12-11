#!/usr/bin/env node
/**
 * Screenshot the viewer for review: `pnpm shots [--no-build] [--out <dir>] [target...]`.
 *
 * Targets are `fixture:<name>` (materialized with the real agent-config names into a temp dir)
 * or a directory path. Default: `fixture:conflicts-basic` and this repo. For each target it
 * starts the built static server on a free port (127.0.0.1), opens system Chromium through
 * playwright-core, and writes light + dark PNGs of the graph to `shots/` (gitignored):
 * overview, a node selected (path to its nearest instruction), a hover card, the command palette,
 * the far zoom level, every directory collapsed, and a close zoom (cards) with the legend collapsed;
 * UI3: the context stack for Claude / Codex / Cursor at the root and in a nested directory, the
 * client matrix, and a close zoom on multi-client rings.
 * H4: for `fixture:conflicts-basic`, findings are seeded through the real analyze prepare / submit
 * path (one cited file edited afterwards, so it is stale) and it adds the AI annotation layer,
 * the finding inspector with a highlighted span, a stale finding, the client lens, and the
 * context stack with AI arcs. `--only h4` takes just those.
 *
 * Chromium: absolute `CHROMIUM_PATH`, else `/snap/bin/chromium` (verified executable). When
 * none is found the script prints a note and exits 0, so it never fails a machine without a
 * browser. The browser only reaches the local server (other origins aborted, service workers
 * blocked); the auth token goes in as a cookie, never in a URL, and is redacted from errors.
 *
 * Runs under tsx (`pnpm shots`) so it can import the TypeScript server and fixture helpers.
 */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_TARGETS = ['fixture:conflicts-basic', '.'];
const VIEWPORT = { width: 1600, height: 1000 };
const SETTLE_MS = 900;
/** Nested directory shown in the context stack shots, per target slug (default: none). */
const NESTED_DIRS = { 'conflicts-basic': 'packages/api', repo: 'src/web' };
const CLIENTS = ['claude', 'codex', 'cursor'];

function parseArgs(argv) {
  const options = { build: true, out: path.join(REPO, 'shots'), targets: [], only: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-build') options.build = false;
    else if (arg === '--only') options.only = argv[++i] ?? null;
    else if (arg === '--out') options.out = path.resolve(argv[++i] ?? 'shots');
    else options.targets.push(arg);
  }
  if (options.targets.length === 0) options.targets = DEFAULT_TARGETS;
  return options;
}

/**
 * Absolute, existing, executable Chromium path (never a bare name that `PATH` could resolve to
 * something else at spawn time), or null.
 */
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

/** Secrets that must never reach the console (server tokens). */
const secrets = new Set();

function redact(text) {
  let out = String(text);
  for (const secret of secrets) out = out.split(secret).join('[redacted]');
  return out;
}

/** Runs every teardown step in reverse order; one failure never skips the others. */
async function teardown(steps) {
  for (const step of steps.reverse()) {
    try {
      await step();
    } catch (error) {
      console.error(`shots: teardown failed: ${redact(error?.stack ?? error)}`);
    }
  }
}

/**
 * Browser context that only talks to the screenshot server: every other origin is aborted
 * (repository Markdown can reference remote images), service workers are blocked, and the
 * auth cookie is installed up front so no URL ever carries the token.
 */
async function isolatedContext(browser, server, colorScheme) {
  const origin = new URL(server.url).origin;
  const context = await browser.newContext({
    viewport: VIEWPORT,
    colorScheme,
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
    { name: 'sv_token', value: server.token, url: server.url, httpOnly: true, sameSite: 'Strict' },
  ]);
  return context;
}

function slug(target) {
  if (target.startsWith('fixture:')) return target.slice('fixture:'.length);
  const base = path.basename(path.resolve(REPO, target));
  return target === '.' ? 'repo' : base.replace(/[^\w.-]+/g, '-');
}

async function resolveTarget(target) {
  if (!target.startsWith('fixture:')) return { root: path.resolve(REPO, target), cleanup: null };
  const { materializeFixture } = await import('../src/test-support/fixtures.ts');
  const name = target.slice('fixture:'.length);
  const root = await materializeFixture(name);
  let seeded = false;
  if (name === 'conflicts-basic') {
    const { seedFindings } = await import('../src/test-support/seed-findings.ts');
    await seedFindings(root, { stale: true });
    seeded = true;
  }
  return { root, seeded, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** H4 shots: annotations on, finding inspector (highlighted span), stale, lens, context arcs. */
async function shootFindings(page, server, shot) {
  await openHash(page, server, 'annotations=on', '.graph-canvas g.annotation');
  await page.waitForTimeout(SETTLE_MS);
  await shot('-h4-annotations');
  // Selecting in the panel fits the cited nodes; the inspector shows the highlighted span.
  await page.locator('.findings-panel [role=option]', { hasText: 'always use npm' }).click();
  await page.waitForSelector('.finding-inspector .source mark');
  await page.waitForTimeout(SETTLE_MS);
  // Focused views: fold the minimap away (it would cover the lower-right corner).
  const hideMap = page.locator('.minimap-box .minimap-toggle');
  if (await hideMap.count()) await hideMap.click();
  await page
    .locator('.finding-inspector h3', { hasText: 'Citations' })
    .evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await page.mouse.move(0, 0);
  await shot('-h4-finding');
  await page.locator('.findings-panel [role=option]', { hasText: 'packages/api' }).click();
  await page.waitForSelector('.finding-inspector .finding-stale');
  await page.waitForTimeout(SETTLE_MS);
  await page
    .locator('.finding-inspector .source')
    .evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await shot('-h4-stale');
  await openHash(page, server, 'annotations=on&lens=codex', '.graph-canvas g.node.lens-out');
  await page.waitForTimeout(SETTLE_MS);
  await shot('-h4-lens');
  await openHash(
    page,
    server,
    'annotations=on&view=context&cl=cursor',
    '.context-view .stack .finding-arc',
  );
  await shot('-h4-context');
}

/**
 * Click nodes (rules first, then skills, …) until one has an animated load path, so the
 * selected shot shows the flow. Falls back to the last clicked node.
 */
async function selectInterestingNode(page) {
  let clicked = false;
  for (const kind of ['rule', 'skill', 'agent', 'mcp-server', 'file', 'directory']) {
    const nodes = page.locator(`.graph-canvas g.node.kind-${kind}`);
    const count = Math.min(await nodes.count(), 6);
    for (let i = 0; i < count; i++) {
      await nodes.nth(i).click();
      clicked = true;
      if ((await page.locator('.graph-canvas g.edge.flow').count()) > 0) return true;
    }
  }
  return clicked;
}

/** Wheel-zoom on the first node matching `selector` until it is drawn `minHeight` px tall. */
async function zoomInto(page, selector, minHeight = 60) {
  const node = page.locator(`.graph-canvas ${selector}`).first();
  if ((await node.count()) === 0) return false;
  for (let i = 0; i < 30; i++) {
    const box = await node.boundingBox();
    if (!box) return false;
    if (box.height >= minHeight) break;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -180);
    await page.waitForTimeout(60);
  }
  return true;
}

/** Fresh page at the server root (no URL view state), graph drawn and settled. */
async function freshPage(page, server) {
  await page.goto(server.url);
  await page.waitForSelector('.graph-canvas g.node', { timeout: 30_000 });
  await page.waitForTimeout(SETTLE_MS);
}

/** Fresh page opened on a view-state fragment (a new document, so the app decodes it at start). */
async function openHash(page, server, hash, ready) {
  await page.goto('about:blank');
  await page.goto(`${server.url}#${hash}`);
  await page.waitForSelector(ready, { timeout: 30_000 });
  await page.mouse.move(0, 0);
  await page.waitForTimeout(SETTLE_MS / 2);
}

async function shootTarget(browser, target, stateDir, options, written) {
  const steps = [];
  try {
    const { root, seeded, cleanup } = await resolveTarget(target);
    if (cleanup) steps.push(cleanup);
    const server = await startServer({ root, port: 0, stateDir });
    secrets.add(server.token);
    steps.push(() => server.close());
    for (const colorScheme of ['light', 'dark']) {
      const context = await isolatedContext(browser, server, colorScheme);
      steps.push(() => context.close());
      const page = await context.newPage();
      const base = path.join(options.out, `${slug(target)}-${colorScheme}`);
      const shot = async (suffix) => {
        const file = `${base}${suffix}.png`;
        await page.screenshot({ path: file });
        written.push(file);
      };
      if (seeded) await shootFindings(page, server, shot);
      if (options.only === 'h4') continue;
      await freshPage(page, server);
      await shot('');

      if (await selectInterestingNode(page)) {
        await page.waitForTimeout(SETTLE_MS);
        await zoomInto(page, 'g.node.selected');
        await page.mouse.move(0, 0); // no hover outline in the shot
        await page.waitForTimeout(SETTLE_MS / 3);
        await shot('-selected');
      }

      // Hover card on a node with a description, at a readable zoom.
      await freshPage(page, server);
      const hoverTarget = ['g.node.kind-rule', 'g.node.kind-skill', 'g.node.kind-agent', 'g.node'];
      for (const selector of hoverTarget) {
        if ((await page.locator(`.graph-canvas ${selector}`).count()) === 0) continue;
        await zoomInto(page, selector, 42);
        const box = await page.locator(`.graph-canvas ${selector}`).first().boundingBox();
        if (!box) break;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.waitForSelector('.hover-card', { timeout: 5_000 });
        await page.waitForTimeout(500); // size line resolves
        await shot('-hover');
        break;
      }

      // Command palette with a query.
      await freshPage(page, server);
      await page.mouse.move(0, 0);
      await page.keyboard.press('Control+k');
      await page.waitForSelector('.palette-input');
      await page.keyboard.type('re');
      await page.waitForTimeout(200);
      await shot('-palette');
      await page.keyboard.press('Escape');

      // Far semantic zoom: clusters with counts and severity halos.
      await page.keyboard.press('Control+k');
      await page.keyboard.type('zoom clusters');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(SETTLE_MS);
      await shot('-far');

      // Every directory collapsed (palette command), fitted.
      await page.keyboard.press('Control+k');
      await page.keyboard.type('collapse all');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(SETTLE_MS);
      if ((await page.locator('.graph-canvas g.cluster.collapsed').count()) > 0) {
        await shot('-collapsed');
      }

      // Close zoom (cards) on a fresh page with the legend collapsed (persisted).
      await freshPage(page, server);
      await page.click('.legend summary');
      await page.waitForTimeout(200); // the details `toggle` event (which persists) is async
      await freshPage(page, server);
      for (const selector of ['g.node.kind-rule', 'g.node.kind-agent', 'g.node']) {
        if (await zoomInto(page, `${selector}`, 78)) {
          await page.mouse.move(0, 0);
          await page.waitForTimeout(SETTLE_MS);
          await shot('-zoom');
          break;
        }
      }

      // UI3: context stacks (root and a nested directory), the client matrix, rings close up.
      const nested = NESTED_DIRS[slug(target)];
      for (const dir of nested ? ['.', nested] : ['.']) {
        for (const client of CLIENTS) {
          const dirParam = dir === '.' ? '' : `&dir=${encodeURIComponent(dir)}`;
          await openHash(
            page,
            server,
            `view=context&cl=${client}${dirParam}`,
            '.context-view .stack, .context-view .view-empty:not(:has-text("Loading"))',
          );
          await shot(`-context-${client}${dir === '.' ? '' : '-nested'}`);
        }
      }
      await openHash(page, server, 'view=matrix', '.matrix tbody tr');
      await shot('-matrix');
      // Rings: skills several clients load (hatched = unverified), legend open with the key.
      await freshPage(page, server);
      await page.click('.legend summary');
      await page.waitForTimeout(200);
      for (const selector of ['g.node.multi-client.kind-skill', 'g.node.multi-client']) {
        if (await zoomInto(page, selector, 84)) {
          await page.mouse.move(0, 0);
          await page.waitForTimeout(SETTLE_MS);
          await shot('-rings');
          break;
        }
      }
    }
  } finally {
    await teardown(steps);
  }
}

let startServer;

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const executablePath = chromiumPath();
  if (!executablePath) {
    console.log('shots: no Chromium found (set CHROMIUM_PATH to an absolute path); skipping.');
    return;
  }
  if (options.build) {
    const build = spawnSync('pnpm', ['build'], { cwd: REPO, stdio: 'inherit' });
    if (build.status !== 0) throw new Error('pnpm build failed');
  }
  const { chromium } = await import('playwright-core');
  ({ startStaticServer: startServer } = await import('../src/server/node/main.ts'));
  await mkdir(options.out, { recursive: true });
  const steps = [];
  const written = [];
  try {
    const stateDir = await mkdtemp(path.join(tmpdir(), 'sv-shots-state-'));
    steps.push(() => rm(stateDir, { recursive: true, force: true }));
    const browser = await chromium.launch({ executablePath, headless: true });
    steps.push(() => browser.close());
    for (const target of options.targets) {
      await shootTarget(browser, target, stateDir, options, written);
    }
  } finally {
    await teardown(steps);
  }
  for (const file of written) console.log(`shots: ${path.relative(REPO, file)}`);
}

main().catch((error) => {
  console.error(redact(error?.stack ?? error));
  process.exitCode = 1;
});
