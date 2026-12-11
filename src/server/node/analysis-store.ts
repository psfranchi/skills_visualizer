// `.skills-visualizer/` state on disk (docs/host-ai-plan.md §4). Node-only.
//
// Hardening (Node has no openat, so directory handles cannot be bound): every directory is
// created or checked as a plain, non-symlinked directory owned by this user and not writable by
// group/others, its realpath must stay under the repo root, and the check is repeated right
// before each write, rename, and delete. Files are created with O_EXCL (no following a planted
// link). A packet is published as one generation: staged in a fresh private directory, then
// swapped in with renames, so `packet/` is always complete (old or new).
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analysisGraph } from '../../analysis/analysis-graph';
import { type Baseline, coveredBaseline, type Packet } from '../../analysis/packet';
import { type LoadedRubric, loadRubric } from '../../analysis/rubric';
import { ManifestSchema, type PacketIndex, PacketIndexSchema } from '../../analysis/schema';

export const STATE_DIR = '.skills-visualizer';
export const PACKET_DIR = 'packet';
/** Nested ignore file: everything except the committed config stays out of git. */
export const STATE_GITIGNORE = '*\n!config.json\n!.gitignore\n';
/** Largest manifest / previous index read for `--changed-only`. */
export const MAX_STATE_FILE_BYTES = 16 * 1024 * 1024;

/** Shipped rubrics (`rubrics/*.rubric.md` at the package root). */
export const RUBRICS_DIR = fileURLToPath(new URL('../../../rubrics/', import.meta.url));

export async function loadShippedRubrics(dir: string = RUBRICS_DIR): Promise<LoadedRubric[]> {
  const names = (await readdir(dir)).filter((n) => n.endsWith('.rubric.md')).sort();
  return Promise.all(names.map(async (n) => loadRubric(await readFile(path.join(dir, n)))));
}

class StateDir {
  private constructor(
    readonly root: string,
    readonly dir: string,
  ) {}

  /** Opens (creating if needed) `<root>/.skills-visualizer`. */
  static async open(root: string, create: boolean): Promise<StateDir | null> {
    const realRoot = await realpath(root);
    const state = new StateDir(realRoot, path.join(realRoot, STATE_DIR));
    if (create) await state.ensureDir(state.dir);
    else if (!(await state.isPrivateDir(state.dir))) return null;
    return state;
  }

  private async isPrivateDir(dir: string): Promise<boolean> {
    try {
      await this.verifyDir(dir);
      return true;
    } catch {
      return false;
    }
  }

  /** Throws unless `dir` is a plain private directory whose realpath is itself, under the root. */
  async verifyDir(dir: string): Promise<void> {
    const stat = await lstat(dir);
    const uid = process.getuid?.();
    if (
      stat.isSymbolicLink() ||
      !stat.isDirectory() ||
      (uid !== undefined && stat.uid !== uid) ||
      (stat.mode & 0o022) !== 0
    ) {
      throw new Error(`${path.basename(dir)} is not a private plain directory; refusing to use it`);
    }
    const real = await realpath(dir);
    if (real !== dir || !real.startsWith(`${this.root}${path.sep}`)) {
      throw new Error(`${path.basename(dir)} resolves outside the repository; refusing to use it`);
    }
  }

  async ensureDir(dir: string): Promise<void> {
    if (path.dirname(dir) !== this.root) await this.verifyDir(path.dirname(dir));
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    await this.verifyDir(dir);
  }

  /** Creates a new file (never follows or overwrites anything) inside a verified directory. */
  async createFile(file: string, text: string, mode = 0o600): Promise<void> {
    await this.verifyDir(path.dirname(file));
    const handle = await open(
      file,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0),
      mode,
    );
    try {
      await handle.writeFile(text);
    } finally {
      await handle.close();
    }
  }

  /** Reads a regular file (no symlinks) of at most `MAX_STATE_FILE_BYTES`, or null. */
  async readSmallFile(file: string): Promise<string | null> {
    try {
      await this.verifyDir(path.dirname(file));
      const handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_STATE_FILE_BYTES) return null;
        const buffer = Buffer.alloc(stat.size);
        const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
        return buffer.subarray(0, bytesRead).toString('utf8');
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
  }
}

/** Creates `.skills-visualizer/` with its nested `.gitignore` (never touches the root one). */
export async function ensureStateDir(root: string): Promise<string> {
  const state = await StateDir.open(root, true);
  if (!state) throw new Error('could not open the state directory');
  try {
    await state.createFile(path.join(state.dir, '.gitignore'), STATE_GITIGNORE, 0o644);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return state.dir;
}

/**
 * Publishes one complete packet generation as `packet/` (`graph.json` = allowlisted analysis
 * graph, `index.json`, `part-NNN.md`): staged in `packet.<uuid>.staging/`, then swapped in.
 */
export async function writePacket(root: string, packet: Packet): Promise<void> {
  await ensureStateDir(root);
  const state = await StateDir.open(root, true);
  if (!state) throw new Error('could not open the state directory');
  const id = randomUUID();
  const staging = path.join(state.dir, `${PACKET_DIR}.${id}.staging`);
  const retired = path.join(state.dir, `${PACKET_DIR}.${id}.old`);
  const live = path.join(state.dir, PACKET_DIR);
  await state.ensureDir(staging);
  try {
    await state.createFile(
      path.join(staging, 'graph.json'),
      `${JSON.stringify(analysisGraph(packet.graph, packet.aliases), null, 2)}\n`,
    );
    for (const part of packet.parts) {
      await state.createFile(path.join(staging, part.file), part.text);
    }
    await state.createFile(
      path.join(staging, 'index.json'),
      `${JSON.stringify(packet.index, null, 2)}\n`,
    );
    await state.verifyDir(staging);
    let hadLive = false;
    try {
      await state.verifyDir(live);
      await rename(live, retired);
      hadLive = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await state.verifyDir(state.dir);
    await rename(staging, live);
    if (hadLive) await rm(retired, { recursive: true, force: true });
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

async function readJson(state: StateDir, file: string): Promise<unknown> {
  const text = await state.readSmallFile(file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The packet index on disk, or null. */
export async function readPacketIndex(root: string): Promise<PacketIndex | null> {
  const state = await StateDir.open(root, false);
  if (!state) return null;
  const parsed = PacketIndexSchema.safeParse(
    await readJson(state, path.join(state.dir, PACKET_DIR, 'index.json')),
  );
  return parsed.success ? parsed.data : null;
}

/**
 * `--changed-only` baseline from `manifest.json` (regular file, no symlink, size-capped), limited
 * to files the previous analysis covered; null when there is no usable manifest.
 */
export async function readBaseline(root: string): Promise<Baseline | null> {
  const state = await StateDir.open(root, false);
  if (!state) return null;
  const parsed = ManifestSchema.safeParse(
    await readJson(state, path.join(state.dir, 'manifest.json')),
  );
  if (!parsed.success) return null;
  return coveredBaseline(parsed.data, await readPacketIndex(root));
}
