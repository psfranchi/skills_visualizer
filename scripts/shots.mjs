#!/usr/bin/env node
/**
 * Screenshot the viewer for review: `pnpm shots [--no-build] [--out <dir>] [target...]`.
 *
 * Targets are `fixture:<name>` (materialized with the real agent-config names into a temp dir)
 * or a directory path. Default: `fixture:conflicts-basic` and this repo. For each target it
 * starts the built static server on a free port (127.0.0.1), opens system Chromium through
 * playwright-core, and writes light + dark PNGs of the graph (overview, a node selected to
 * show the path to its nearest instruction, and a close zoom with the legend collapsed) to `shots/`
 * (gitignored).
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

function parseArgs(argv) {
  const options = { build: true, out: path.join(REPO, 'shots'), targets: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--no-build') options.build = false;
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
  const root = await materializeFixture(target.slice('fixture:'.length));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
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

/** Wheel-zoom on the first node matching `selector` until it is drawn at a legible size. */
async function zoomInto(page, selector) {
  const node = page.locator(`.graph-canvas ${selector}`).first();
  if ((await node.count()) === 0) return false;
  for (let i = 0; i < 20; i++) {
    const box = await node.boundingBox();
    if (!box) return false;
    if (box.height >= 60) break;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -180);
    await page.waitForTimeout(60);
  }
  return true;
}

async function shootTarget(browser, target, stateDir, options, written) {
  const steps = [];
  try {
    const { root, cleanup } = await resolveTarget(target);
    if (cleanup) steps.push(cleanup);
    const server = await startServer({ root, port: 0, stateDir });
    secrets.add(server.token);
    steps.push(() => server.close());
    for (const colorScheme of ['light', 'dark']) {
      const context = await isolatedContext(browser, server, colorScheme);
      steps.push(() => context.close());
      const page = await context.newPage();
      await page.goto(server.url);
      await page.waitForSelector('.graph-canvas g.node', { timeout: 30_000 });
      await page.waitForTimeout(SETTLE_MS);
      const base = path.join(options.out, `${slug(target)}-${colorScheme}`);
      await page.screenshot({ path: `${base}.png` });
      written.push(`${base}.png`);
      if (await selectInterestingNode(page)) {
        await page.waitForTimeout(SETTLE_MS);
        await zoomInto(page, 'g.node.selected');
        await page.mouse.move(0, 0); // no hover outline in the shot
        await page.waitForTimeout(SETTLE_MS / 3);
        await page.screenshot({ path: `${base}-selected.png` });
        written.push(`${base}-selected.png`);
      }
      // Fresh page without a selection; collapse the legend (persisted) for the close-up.
      await page.click('.legend summary');
      await page.waitForTimeout(200); // the details `toggle` event (which persists) is async
      await page.reload();
      await page.waitForSelector('.graph-canvas g.node', { timeout: 30_000 });
      await page.waitForTimeout(SETTLE_MS);
      if (await zoomInto(page, 'g.node.kind-agent')) {
        await page.mouse.move(0, 0);
        await page.waitForTimeout(SETTLE_MS);
        await page.screenshot({ path: `${base}-zoom.png` });
        written.push(`${base}-zoom.png`);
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
