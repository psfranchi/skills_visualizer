// `.skills-visualizer/` state on disk (docs/host-ai-plan.md §4). Node-only.
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analysisGraph } from '../../analysis/analysis-graph';
import type { Packet } from '../../analysis/packet';
import { type LoadedRubric, loadRubric } from '../../analysis/rubric';
import { ManifestSchema } from '../../analysis/schema';

export const STATE_DIR = '.skills-visualizer';
/** Nested ignore file: everything except the committed config stays out of git. */
export const STATE_GITIGNORE = '*\n!config.json\n!.gitignore\n';

/** Shipped rubrics (`rubrics/*.rubric.md` at the package root). */
export const RUBRICS_DIR = fileURLToPath(new URL('../../../rubrics/', import.meta.url));

const PART_FILE = /^part-\d{3}\.md$/;

export async function loadShippedRubrics(dir: string = RUBRICS_DIR): Promise<LoadedRubric[]> {
  const names = (await readdir(dir)).filter((n) => n.endsWith('.rubric.md')).sort();
  return Promise.all(names.map(async (n) => loadRubric(await readFile(path.join(dir, n)))));
}

/** Atomic replace: temp file in the same directory, then rename. */
async function writeAtomic(file: string, text: string): Promise<void> {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, text, { mode: 0o600 });
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Creates `dir` if missing; refuses a symlink or non-directory so writes cannot leave the repo. */
async function ensureRealDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${dir} is not a plain directory; refusing to write analysis state there`);
  }
}

/** Creates `.skills-visualizer/` with its nested `.gitignore` (never touches the root one). */
export async function ensureStateDir(root: string): Promise<string> {
  const dir = path.join(root, STATE_DIR);
  await ensureRealDir(dir);
  const ignore = path.join(dir, '.gitignore');
  try {
    await writeFile(ignore, STATE_GITIGNORE, { flag: 'wx', mode: 0o644 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return dir;
}

/**
 * Writes `graph.json` (allowlisted, redacted analysis graph), `packet/index.json` and `packet/part-NNN.md`; part files
 * from an earlier, larger packet are removed.
 */
export async function writePacket(root: string, packet: Packet): Promise<void> {
  const dir = await ensureStateDir(root);
  const packetDir = path.join(dir, 'packet');
  await ensureRealDir(packetDir);
  await writeAtomic(
    path.join(dir, 'graph.json'),
    `${JSON.stringify(analysisGraph(packet.graph), null, 2)}\n`,
  );
  const keep = new Set(packet.parts.map((p) => p.file));
  for (const name of await readdir(packetDir)) {
    if (PART_FILE.test(name) && !keep.has(name)) await rm(path.join(packetDir, name));
  }
  for (const part of packet.parts) await writeAtomic(path.join(packetDir, part.file), part.text);
  await writeAtomic(
    path.join(packetDir, 'index.json'),
    `${JSON.stringify(packet.index, null, 2)}\n`,
  );
}

/** Files of the last analysis (`manifest.json`), or null when there is none or it is invalid. */
export async function readManifestFiles(
  root: string,
): Promise<{ path: string; contentHash: string }[] | null> {
  try {
    const raw = JSON.parse(await readFile(path.join(root, STATE_DIR, 'manifest.json'), 'utf8'));
    const parsed = ManifestSchema.safeParse(raw);
    return parsed.success
      ? parsed.data.files.map((f) => ({ path: f.path, contentHash: f.contentHash }))
      : null;
  } catch {
    return null;
  }
}
