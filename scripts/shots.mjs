#!/usr/bin/env node
/**
 * Screenshot the viewer for review: `pnpm shots [--no-build] [--out <dir>] [target...]`.
 *
 * Targets are `fixture:<name>` (materialized with the real agent-config names into a temp dir)
 * or a directory path. Default: `fixture:conflicts-basic` and this repo. For each target it
 * starts the built static server on a free port (127.0.0.1), opens system Chromium through
 * playwright-core, and writes light + dark PNGs of the graph (overview, a node selected to
 * show the load-path flow, and a close zoom with the legend collapsed) to `shots/`
 * (gitignored).
 *
 * Chromium: `CHROMIUM_PATH`, else `/snap/bin/chromium`. When none is found the script prints a
 * note and exits 0, so it never fails a machine without a browser.
 *
 * Runs under tsx (`pnpm shots`) so it can import the TypeScript server and fixture helpers.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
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

function chromiumPath() {
  const candidates = [process.env.CHROMIUM_PATH, '/snap/bin/chromium'].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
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

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const executablePath = chromiumPath();
  if (!executablePath) {
    console.log('shots: no Chromium found (set CHROMIUM_PATH); skipping screenshots.');
    return;
  }
  if (options.build) {
    const build = spawnSync('pnpm', ['build'], { cwd: REPO, stdio: 'inherit' });
    if (build.status !== 0) throw new Error('pnpm build failed');
  }
  const { chromium } = await import('playwright-core');
  const { startStaticServer } = await import('../src/server/node/main.ts');
  await mkdir(options.out, { recursive: true });
  const stateDir = await mkdtemp(path.join(tmpdir(), 'sv-shots-state-'));
  const browser = await chromium.launch({ executablePath, headless: true });
  const written = [];
  try {
    for (const target of options.targets) {
      const { root, cleanup } = await resolveTarget(target);
      const server = await startStaticServer({ root, port: 0, stateDir });
      try {
        for (const colorScheme of ['light', 'dark']) {
          const context = await browser.newContext({
            viewport: VIEWPORT,
            colorScheme,
            reducedMotion: 'reduce',
          });
          const page = await context.newPage();
          await page.goto(`${server.url}?token=${server.token}`);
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
          await context.close();
        }
      } finally {
        await server.close();
        await cleanup?.();
      }
    }
  } finally {
    await browser.close();
    await rm(stateDir, { recursive: true, force: true });
  }
  for (const file of written) console.log(`shots: ${path.relative(REPO, file)}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
