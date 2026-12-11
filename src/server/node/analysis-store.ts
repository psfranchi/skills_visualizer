// `.skills-visualizer/` state on disk (docs/host-ai-plan.md §4). Node-only.
//
// Hardening (Node has no openat, so directory handles cannot be bound): every directory is
// created or checked as a plain, non-symlinked directory owned by this user and not writable by
// group/others, its realpath must stay under the repo root, and the check is repeated right
// before each write, rename, and delete. Files are created with O_EXCL (no following a planted
// link). A packet is published as one generation: written to a fresh private directory
// `packet-gen-<uuid>/`, then `packet` (a relative symlink to the live generation) is replaced by
// renaming a new link over it, which is atomic: readers always see a complete old or new
// generation, and a failed publish leaves the old one live. `analyze submit` publishes
// `results` (accepted.json + manifest.json) the same way, so both switch together.
//
// Residual risk: without openat a concurrent local process that can write inside the repo could
// swap a verified directory between the check and the use. Such a process can already edit the
// agent config being analysed, so this is accepted (see docs/host-ai-plan.md, H2).
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { z } from 'zod';
import { analysisGraph } from '../../analysis/analysis-graph';
import { buildManifest, mergeFindings } from '../../analysis/merge';
import { type Baseline, coveredBaseline, type Packet } from '../../analysis/packet';
import { type LoadedRubric, loadRubric } from '../../analysis/rubric';
import {
  type AcceptedFinding,
  AcceptedFindingsSchema,
  ANALYSIS_SCHEMA_VERSION,
  type FindingRejection,
  type Manifest,
  ManifestSchema,
  type PacketIndex,
  PacketIndexSchema,
  type RunRecord,
  RunRecordSchema,
  type RunRejectionReason,
} from '../../analysis/schema';
import { validateFindings } from '../../analysis/validate';
import { type RepoPath, sha256Hex } from '../../core';

export const STATE_DIR = '.skills-visualizer';
export const PACKET_DIR = 'packet';
/** Live accepted findings + manifest (H3), published together as one generation. */
export const RESULTS_DIR = 'results';
/** Host inbox (`findings/inbox/<runId>.json`) and per-run records (`findings/rejected-<runId>.json`). */
export const FINDINGS_DIR = 'findings';
type GenerationLink = typeof PACKET_DIR | typeof RESULTS_DIR;
/** Generation directories that a live link may point to. */
const GENERATION: Record<GenerationLink, RegExp> = {
  packet: /^packet-gen-[0-9a-f-]{36}$/,
  results: /^results-gen-[0-9a-f-]{36}$/,
};
/** A submit lock older than this is left over from a crashed run and is taken over. */
const STALE_LOCK_MS = 10 * 60 * 1000;
/** Nested ignore file: everything except the committed config stays out of git. */
export const STATE_GITIGNORE = '*\n!config.json\n!.gitignore\n';
/** Largest manifest / previous index read for `--changed-only`. */
export const MAX_STATE_FILE_BYTES = 16 * 1024 * 1024;
/** Submissions per `runId`: the first plus one resubmit after fixing rejections. */
export const MAX_SUBMIT_ATTEMPTS = 2;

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

  /** The live generation directory (link target, or a legacy plain directory), or null. */
  async liveDir(link: GenerationLink = PACKET_DIR): Promise<string | null> {
    const live = path.join(this.dir, link);
    try {
      const stat = await lstat(live);
      if (stat.isSymbolicLink()) {
        const target = await readlink(live);
        if (!GENERATION[link].test(target)) return null;
        const dir = path.join(this.dir, target);
        await this.verifyDir(dir);
        return dir;
      }
      await this.verifyDir(live);
      return live;
    } catch {
      return null;
    }
  }

  /** Reads a regular file (no symlinks) of at most `MAX_STATE_FILE_BYTES`, or null. */
  async readSmallFile(file: string): Promise<string | null> {
    try {
      await this.verifyDir(path.dirname(file));
      const before = await lstat(file);
      if (!before.isFile() || before.size > MAX_STATE_FILE_BYTES) return null;
      // O_NONBLOCK: a FIFO swapped in after the lstat cannot block the open.
      const handle = await open(
        file,
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
      );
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

/**
 * Creates `.skills-visualizer/` with its nested `.gitignore` (never touches the root one) and the
 * private `findings/inbox/` the host writes to (created here, so a host's umask never makes it
 * group-writable).
 */
export async function ensureStateDir(root: string): Promise<string> {
  const state = await StateDir.open(root, true);
  if (!state) throw new Error('could not open the state directory');
  await state.ensureDir(path.join(state.dir, FINDINGS_DIR));
  await state.ensureDir(path.join(state.dir, FINDINGS_DIR, 'inbox'));
  try {
    await state.createFile(path.join(state.dir, '.gitignore'), STATE_GITIGNORE, 0o644);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return state.dir;
}

/**
 * Publishes one complete generation of `files` and points `link` at it atomically: the files are
 * written to a fresh private `<link>-gen-<uuid>/`, then a new relative symlink is renamed over
 * `link`. The old generation stays live until the switch and is removed after it; a failed
 * publish removes the new directory and keeps the old one. A legacy plain directory at `link` is
 * moved aside first (a link cannot be renamed over a directory).
 */
async function publishGeneration(
  state: StateDir,
  link: GenerationLink,
  files: readonly { name: string; text: string }[],
): Promise<void> {
  const id = randomUUID();
  const name = `${link}-gen-${id}`;
  const generation = path.join(state.dir, name);
  const staged = path.join(state.dir, `.${link}.${id}.link`);
  const live = path.join(state.dir, link);
  await state.ensureDir(generation);
  let previous: string | null = null;
  try {
    for (const file of files) await state.createFile(path.join(generation, file.name), file.text);
    await state.verifyDir(generation);
    previous = await state.liveDir(link);
    await state.verifyDir(state.dir);
    await symlink(name, staged);
    try {
      if (previous === live) {
        const legacy = path.join(state.dir, `${link}-gen-${randomUUID()}`);
        await rename(live, legacy);
        previous = legacy;
      }
      await rename(staged, live);
    } catch (error) {
      await rm(staged, { force: true });
      throw error;
    }
  } catch (error) {
    await rm(generation, { recursive: true, force: true });
    throw error;
  }
  if (previous && previous !== generation) {
    await state.verifyDir(previous);
    await rm(previous, { recursive: true, force: true });
  }
}

/**
 * Publishes one complete packet generation (`graph.json` = allowlisted analysis graph,
 * `index.json`, `part-NNN.md`) and points `packet` at it atomically. A legacy
 * `.skills-visualizer/graph.json` from earlier versions is removed on success.
 */
export async function writePacket(root: string, packet: Packet): Promise<void> {
  await ensureStateDir(root);
  const state = await StateDir.open(root, true);
  if (!state) throw new Error('could not open the state directory');
  await publishGeneration(state, PACKET_DIR, [
    {
      name: 'graph.json',
      text: `${JSON.stringify(analysisGraph(packet.graph, packet.aliases), null, 2)}\n`,
    },
    ...packet.parts.map((part) => ({ name: part.file, text: part.text })),
    { name: 'index.json', text: `${JSON.stringify(packet.index, null, 2)}\n` },
  ]);
  await state.verifyDir(state.dir);
  const legacyGraph = path.join(state.dir, 'graph.json');
  try {
    const stat = await lstat(legacyGraph);
    if (stat.isFile() || stat.isSymbolicLink()) await unlink(legacyGraph);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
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
  const dir = await state.liveDir();
  if (!dir) return null;
  const parsed = PacketIndexSchema.safeParse(await readJson(state, path.join(dir, 'index.json')));
  return parsed.success ? parsed.data : null;
}

/**
 * `--changed-only` baseline from `manifest.json` (regular file, no symlink, size-capped), limited
 * to files the previous analysis covered; null when there is no usable manifest.
 */
export async function readBaseline(root: string): Promise<Baseline | null> {
  const manifest = await readManifest(root);
  if (!manifest) return null;
  return coveredBaseline(manifest, await readPacketIndex(root));
}

async function readResult<T>(root: string, file: string, schema: z.ZodType<T>): Promise<T | null> {
  const state = await StateDir.open(root, false);
  if (!state) return null;
  const dir = await state.liveDir(RESULTS_DIR);
  if (!dir) return null;
  const parsed = schema.safeParse(await readJson(state, path.join(dir, file)));
  return parsed.success ? parsed.data : null;
}

/** `results/manifest.json` (regular file, no symlink, size-capped), or null. */
export function readManifest(root: string): Promise<Manifest | null> {
  return readResult(root, 'manifest.json', ManifestSchema);
}

/** `results/accepted.json`; empty when there is none (or it is unreadable / invalid). */
export async function readAcceptedFindings(root: string): Promise<AcceptedFinding[]> {
  return (await readResult(root, 'accepted.json', AcceptedFindingsSchema))?.findings ?? [];
}

// --- Submit (H3) -------------------------------------------------------------------

export interface SubmitOptions {
  /** Parsed inbox JSON. */
  json: unknown;
  /** Current bytes of a repo file (callers deny secret-bearing paths before reading). */
  read: (repoPath: RepoPath) => Promise<Uint8Array | null>;
  rubrics: readonly LoadedRubric[];
  toolVersion: string;
  /** Defaults to the current time. */
  now?: string;
}

export type SubmitResult =
  | { ok: false; reason: RunRejectionReason; detail: string }
  | {
      ok: true;
      runId: string;
      packetId: string;
      attempt: number;
      accepted: number;
      added: number;
      updated: number;
      rejected: FindingRejection[];
      carriedForward: number;
      stale: number;
      total: number;
      warnings: { index: number; keys: string[] }[];
    };

/** Creates the submit lock (O_EXCL); takes over a lock left by a crashed run. */
async function acquireLock(state: StateDir): Promise<() => Promise<void>> {
  const lock = path.join(state.dir, '.submit.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await state.createFile(lock, `${process.pid}\n`);
      return async () => {
        await rm(lock, { force: true });
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) throw error;
      const stat = await lstat(lock);
      if (!stat.isFile() || Date.now() - stat.mtimeMs < STALE_LOCK_MS) {
        throw new Error('another `analyze submit` is running (.skills-visualizer/.submit.lock)');
      }
      await unlink(lock);
    }
  }
  throw new Error('could not take the submit lock');
}

/** Replaces `file` atomically: a new O_EXCL temp file in the same verified directory, renamed over it. */
async function replaceFile(state: StateDir, file: string, text: string): Promise<void> {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  await state.createFile(temp, text);
  try {
    await state.verifyDir(path.dirname(file));
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function configHash(state: StateDir): Promise<string> {
  const text = (await state.readSmallFile(path.join(state.dir, 'config.json'))) ?? '';
  return sha256Hex(new TextEncoder().encode(text));
}

/**
 * `analyze submit`: validates the inbox against the live packet and current files, merges the
 * accepted findings into `results/accepted.json` (carry-forward by id, `hosts[]` merge), writes
 * the manifest, and publishes both as one generation. Then records the attempt in
 * `findings/rejected-<runId>.json`. A run may be submitted twice (one resubmit after fixes).
 * Serialized by a lock file; run-level rejections write nothing.
 */
export async function submitFindings(root: string, options: SubmitOptions): Promise<SubmitResult> {
  await ensureStateDir(root);
  const state = await StateDir.open(root, true);
  if (!state) throw new Error('could not open the state directory');
  const release = await acquireLock(state);
  try {
    const now = options.now ?? new Date().toISOString();
    const index = await readPacketIndex(root);
    const result = await validateFindings(options.json, {
      index,
      rubrics: options.rubrics,
      read: options.read,
      now,
    });
    if (!result.ok) return result;
    if (!index) return { ok: false, reason: 'no-packet', detail: 'no packet' };
    const { envelope } = result;
    const findingsDir = path.join(state.dir, FINDINGS_DIR);
    await state.ensureDir(findingsDir);
    const recordFile = path.join(findingsDir, `rejected-${envelope.runId}.json`);
    const record = RunRecordSchema.safeParse(await readJson(state, recordFile));
    const attempt = record.success ? record.data.attempt + 1 : 1;
    if (attempt > MAX_SUBMIT_ATTEMPTS) {
      return {
        ok: false,
        reason: 'resubmit-limit',
        detail: `run ${envelope.runId} was already submitted ${MAX_SUBMIT_ATTEMPTS} times; start a new run`,
      };
    }

    const previous = await readAcceptedFindings(root);
    const merged = mergeFindings(previous, result.accepted, index);
    const manifest = buildManifest({
      index,
      previous: await readManifest(root),
      runId: envelope.runId,
      partsRead: envelope.coverage.partsRead,
      toolVersion: options.toolVersion,
      configHash: await configHash(state),
      now,
    });
    const accepted = AcceptedFindingsSchema.parse({
      schemaVersion: ANALYSIS_SCHEMA_VERSION,
      findings: merged.findings,
    });
    await publishGeneration(state, RESULTS_DIR, [
      { name: 'accepted.json', text: `${JSON.stringify(accepted, null, 2)}\n` },
      {
        name: 'manifest.json',
        text: `${JSON.stringify(ManifestSchema.parse(manifest), null, 2)}\n`,
      },
    ]);
    const runRecord: RunRecord = RunRecordSchema.parse({
      schemaVersion: ANALYSIS_SCHEMA_VERSION,
      runId: envelope.runId,
      packetId: envelope.packetId,
      attempt,
      submittedAt: now,
      producedBy: envelope.producedBy,
      accepted: result.accepted.length,
      rejected: result.rejected,
    });
    await replaceFile(state, recordFile, `${JSON.stringify(runRecord, null, 2)}\n`);
    return {
      ok: true,
      runId: envelope.runId,
      packetId: envelope.packetId,
      attempt,
      accepted: result.accepted.length,
      added: merged.added,
      updated: merged.updated,
      rejected: result.rejected,
      carriedForward: merged.carriedForward,
      stale: merged.stale,
      total: merged.findings.length,
      warnings: result.warnings,
    };
  } finally {
    await release();
  }
}
