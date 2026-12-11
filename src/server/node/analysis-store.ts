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
import {
  buildManifest,
  MAX_RESULTS_BYTES,
  mergeFindings,
  serializeAccepted,
} from '../../analysis/merge';
import { type Baseline, coveredBaseline, type Packet } from '../../analysis/packet';
import {
  applyRubricOverrides,
  type LoadedRubric,
  loadRubric,
  MAX_OVERRIDE_BYTES,
  type OverrideResult,
  overridePathOk,
} from '../../analysis/rubric';
import {
  type AcceptedFinding,
  AcceptedFindingsSchema,
  ANALYSIS_SCHEMA_VERSION,
  AnalysisConfigSchema,
  type FindingRejection,
  type Manifest,
  ManifestSchema,
  type PacketIndex,
  PacketIndexSchema,
  type RunRecord,
  RunRecordSchema,
  type RunRejectionReason,
  SafeIdSchema,
  type Triage,
  type TriageRequest,
  TriageSchema,
} from '../../analysis/schema';
import { applyTriage, emptyTriage } from '../../analysis/triage';
import { validateFindings } from '../../analysis/validate';
import { type FileSource, isSecretBearingPath, type RepoPath, sha256Hex } from '../../core';
import { LocalFileSource } from './local-file-source';

export const STATE_DIR = '.skills-visualizer';
export const PACKET_DIR = 'packet';
/** Live accepted findings + manifest (H3), published together as one generation. */
export const RESULTS_DIR = 'results';
/** Host inbox (`findings/inbox/<runId>.json`) and per-run records (`findings/rejected-<runId>.json`). */
export const FINDINGS_DIR = 'findings';
/** User triage (H4): `.skills-visualizer/triage.json`, replaced atomically per change. */
export const TRIAGE_FILE = 'triage.json';
type GenerationLink = typeof PACKET_DIR | typeof RESULTS_DIR;
/** Generation directories that a live link may point to. */
const GENERATION: Record<GenerationLink, RegExp> = {
  packet: /^packet-gen-[0-9a-f-]{36}$/,
  results: /^results-gen-[0-9a-f-]{36}$/,
};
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

/** Largest `config.json` read (H6; it is a small committed file). */
export const MAX_CONFIG_BYTES = 64 * 1024;

export interface RubricSet {
  /**
   * The rubrics in effect: shipped, with the repo's overrides applied only when the user opted
   * in (`allowOverrides`).
   */
  rubrics: LoadedRubric[];
  /** `absent`: no config.json; `invalid`: unreadable or not `AnalysisConfigSchema` (no overrides). */
  config: 'absent' | 'ok' | 'invalid';
  /** One entry per `config.rubricOverrides` path, in order (empty when not opted in). */
  overrides: OverrideResult[];
  /**
   * `config.rubricOverrides` paths not applied because the user did not opt in (never read).
   * 0 when opted in or none are configured.
   */
  ignored: number;
}

/** Env var that opts in to repo rubric overrides (H6); `1` only. A committed file cannot. */
export const RUBRIC_OVERRIDES_ENV = 'SKILLS_VISUALIZER_ALLOW_RUBRIC_OVERRIDES';
/** `analyze prepare` flag that opts in to repo rubric overrides (H6). */
export const RUBRIC_OVERRIDES_FLAG = '--allow-rubric-overrides';

/** True when the environment opts in to repo rubric overrides (exactly `1`). */
export function rubricOverridesAllowedByEnv(env: Readonly<Record<string, string | undefined>>) {
  return env[RUBRIC_OVERRIDES_ENV] === '1';
}

/** Overrides configured in config.json and whether they are applied (status, list, API). */
export function rubricOverrideState(set: RubricSet): { configured: number; applied: boolean } {
  return set.ignored > 0
    ? { configured: set.ignored, applied: false }
    : { configured: set.overrides.length, applied: true };
}

/** Reads one override file with a byte cap; null when unreadable, `too-large` over the cap. */
export type OverrideReader = (
  repoPath: RepoPath,
  maxBytes: number,
) => Promise<Uint8Array | null | 'too-large'>;

/**
 * The override reader for a source: secret-bearing paths are never read; a local source
 * enforces the cap on the opened file, any other source on its listed size and the bytes read.
 */
export function overrideReader(source: FileSource): OverrideReader {
  return async (repoPath, maxBytes) => {
    if (isSecretBearingPath(repoPath)) return null;
    if (source instanceof LocalFileSource) return source.readCapped(repoPath, maxBytes);
    const size = await source.size?.(repoPath);
    if (size != null && size > maxBytes) return 'too-large';
    const bytes = await source.read(repoPath);
    return bytes && bytes.byteLength > maxBytes ? 'too-large' : bytes;
  };
}

/**
 * The rubrics for a repo (H6): the shipped ones plus `config.rubricOverrides` from
 * `.skills-visualizer/config.json`, applied **only** when the user opts in (`allowOverrides`,
 * from the `analyze prepare` flag or the env var; config.json cannot opt in). Without the
 * opt-in no override file is read: the shipped rubrics are returned and `ignored` counts the
 * configured paths. Override files are untrusted repo files: unsafe,
 * credential-shaped or secret-bearing paths are never read (reported as an alias), and each
 * read is capped at `MAX_OVERRIDE_BYTES`. Every problem skips the override and keeps the shipped
 * rules, so a bad config never breaks the analysis.
 */
export async function loadRepoRubrics(
  root: string,
  read: OverrideReader,
  options: { allowOverrides: boolean; dir?: string },
): Promise<RubricSet> {
  const shipped = await loadShippedRubrics(options.dir ?? RUBRICS_DIR);
  const config = await readConfig(root);
  if (config.state !== 'ok') {
    return { rubrics: shipped, config: config.state, overrides: [], ignored: 0 };
  }
  const paths = config.config.rubricOverrides ?? [];
  if (!options.allowOverrides) {
    return { rubrics: shipped, config: 'ok', overrides: [], ignored: paths.length };
  }
  const files = await Promise.all(
    paths.map(async (p) => ({
      path: p,
      bytes: overridePathOk(p)
        ? await read(p as RepoPath, MAX_OVERRIDE_BYTES).catch(() => null)
        : null,
    })),
  );
  const { rubrics, results } = await applyRubricOverrides(shipped, files);
  return { rubrics, config: 'ok', overrides: results, ignored: 0 };
}

async function readConfig(
  root: string,
): Promise<
  | { state: 'absent' }
  | { state: 'invalid' }
  | { state: 'ok'; config: z.infer<typeof AnalysisConfigSchema> }
> {
  const present = (p: string) =>
    lstat(p).then(
      () => true,
      () => false,
    );
  const realRoot = await realpath(root);
  const file = path.join(realRoot, STATE_DIR, 'config.json');
  if (!(await present(file))) return { state: 'absent' };
  // A config inside a state directory that fails verification is not trusted.
  const state = await StateDir.open(realRoot, false).catch(() => null);
  if (!state) return { state: 'invalid' };
  // Capped on the opened file; strict UTF-8.
  const bytes = await state.readSmallBytes(file, MAX_CONFIG_BYTES);
  if (bytes === null) return { state: 'invalid' };
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const parsed = AnalysisConfigSchema.safeParse(JSON.parse(text));
    return parsed.success ? { state: 'ok', config: parsed.data } : { state: 'invalid' };
  } catch {
    return { state: 'invalid' };
  }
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

  /**
   * The live generation directory (link target, or a legacy plain `packet` directory), or null.
   * `results` has always been published as a generation link (H3), so a plain `results`
   * directory is not read (H5): a publish could swap it for the link between the check and the
   * open. Readers report it as unreadable ("move it aside and re-run the analysis").
   */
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
      if (link === RESULTS_DIR) return null;
      await this.verifyDir(live);
      return live;
    } catch {
      return null;
    }
  }

  /** Reads a regular file (no symlinks) of at most `MAX_STATE_FILE_BYTES`, or null. */
  async readSmallFile(file: string): Promise<string | null> {
    return (await this.readSmallBytes(file, MAX_STATE_FILE_BYTES))?.toString('utf8') ?? null;
  }

  /** Reads a regular file (no symlinks) of at most `maxBytes` (checked on the open handle). */
  async readSmallBytes(file: string, maxBytes: number): Promise<Buffer | null> {
    try {
      await this.verifyDir(path.dirname(file));
      const before = await lstat(file);
      if (!before.isFile() || before.size > maxBytes) return null;
      // O_NONBLOCK: a FIFO swapped in after the lstat cannot block the open.
      const handle = await open(
        file,
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > maxBytes) return null;
        const buffer = Buffer.alloc(stat.size);
        const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
        return buffer.subarray(0, bytesRead);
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
    // Best effort: the new generation is already live; a leftover old one is harmless.
    try {
      await state.verifyDir(previous);
      await rm(previous, { recursive: true, force: true });
    } catch {
      // ignore
    }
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

/** A results file: `absent` (no analysis yet), `ok`, or `unreadable` (corrupt, oversized, …). */
export type ResultRead<T> =
  | { state: 'absent' }
  | { state: 'ok'; value: T }
  | { state: 'unreadable' };

async function missing(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * Reads one file of the live `results` generation. Tells "no results yet" apart from a file that
 * exists but cannot be used, and retries once when a concurrent publish switched (and removed)
 * the generation between the link read and the file read.
 */
async function readResult<T>(
  root: string,
  file: string,
  schema: z.ZodType<T>,
): Promise<ResultRead<T>> {
  const realRoot = await realpath(root);
  if (await missing(path.join(realRoot, STATE_DIR, RESULTS_DIR))) return { state: 'absent' };
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = await StateDir.open(root, false);
    if (!state) return { state: 'unreadable' };
    const dir = await state.liveDir(RESULTS_DIR);
    const text = dir ? await state.readSmallFile(path.join(dir, file)) : null;
    if (text === null) {
      if (await missing(path.join(state.dir, RESULTS_DIR))) return { state: 'absent' };
      continue;
    }
    try {
      const parsed = schema.safeParse(JSON.parse(text));
      return parsed.success ? { state: 'ok', value: parsed.data } : { state: 'unreadable' };
    } catch {
      return { state: 'unreadable' };
    }
  }
  return { state: 'unreadable' };
}

/** `results/manifest.json` (regular file, no symlink, size-capped), or null when absent / unusable. */
export async function readManifest(root: string): Promise<Manifest | null> {
  const read = await readResult(root, 'manifest.json', ManifestSchema);
  return read.state === 'ok' ? read.value : null;
}

export type AcceptedRead =
  | { state: 'absent' }
  | { state: 'ok'; findings: AcceptedFinding[] }
  | { state: 'unreadable' };

/** `results/accepted.json`: absent (no analysis yet), the findings, or unreadable. */
export async function readAcceptedFindings(root: string): Promise<AcceptedRead> {
  const read = await readResult(root, 'accepted.json', AcceptedFindingsSchema);
  return read.state === 'ok' ? { state: 'ok', findings: read.value.findings } : read;
}

export type ResultsRead =
  | { state: 'absent' }
  | { state: 'ok'; manifest: Manifest; findings: AcceptedFinding[] }
  | { state: 'unreadable' };

/**
 * `manifest.json` and `accepted.json` from **one** live `results` generation (H5), so status and
 * annotations never mix the manifest of one submit with the findings of another. Retries the
 * pair once when a concurrent publish removed the generation between the reads.
 */
export async function readResults(root: string): Promise<ResultsRead> {
  const realRoot = await realpath(root);
  if (await missing(path.join(realRoot, STATE_DIR, RESULTS_DIR))) return { state: 'absent' };
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = await StateDir.open(root, false);
    if (!state) return { state: 'unreadable' };
    const dir = await state.liveDir(RESULTS_DIR);
    const manifestText = dir ? await state.readSmallFile(path.join(dir, 'manifest.json')) : null;
    const acceptedText = dir ? await state.readSmallFile(path.join(dir, 'accepted.json')) : null;
    if (manifestText === null || acceptedText === null) {
      if (await missing(path.join(state.dir, RESULTS_DIR))) return { state: 'absent' };
      continue;
    }
    try {
      const manifest = ManifestSchema.safeParse(JSON.parse(manifestText));
      const accepted = AcceptedFindingsSchema.safeParse(JSON.parse(acceptedText));
      if (!manifest.success || !accepted.success) return { state: 'unreadable' };
      return { state: 'ok', manifest: manifest.data, findings: accepted.data.findings };
    } catch {
      return { state: 'unreadable' };
    }
  }
  return { state: 'unreadable' };
}

// --- Submit (H3) -------------------------------------------------------------------

export interface SubmitOptions {
  /** Parsed inbox JSON. */
  json: unknown;
  /** Current bytes of a repo file (callers deny secret-bearing paths before reading). */
  read: (repoPath: RepoPath) => Promise<Uint8Array | null>;
  /**
   * The repo's rubrics, or a loader called **under the submit lock** (H6), so a rubric or
   * override edit after `prepare` is caught against the live packet before anything is written.
   */
  rubrics: readonly LoadedRubric[] | (() => Promise<readonly LoadedRubric[]>);
  /**
   * H6: the rubrics with the repo's overrides applied, loaded under the lock only when the
   * packet's rubrics differ from `rubrics` (the packet was prepared with the opt-in). The
   * packet must then match these exactly, or the run is rejected as `rubrics-changed`.
   */
  overrideRubrics?: () => Promise<readonly LoadedRubric[]>;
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
      /** Stored findings dropped to stay within the caps (stale and oldest first). */
      evicted: number;
      total: number;
      warnings: { index: number; keys: string[] }[];
    };

const LOCK_NAME = '.submit.lock';
/** Triage read-update-replace lock (H4), shared by every process serving this repo. */
const TRIAGE_LOCK_NAME = '.triage.lock';
/** The state locks: `analyze submit` (H3) and triage writes (H4). */
export const STATE_LOCKS = { submit: LOCK_NAME, triage: TRIAGE_LOCK_NAME } as const;

/** Thrown when another process holds a state lock. */
export class StateBusyError extends Error {}

/** The pid a lock file records (`pid:<n> <token>`), or null. Read for messages only. */
function recordedPid(text: string | null): number | null {
  const pid = Number(/^pid:(\d+) /.exec(text ?? '')?.[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The busy error for `lock`. When the recorded holder process is not running, the message says
 * how to recover by hand; the lock is never removed automatically.
 */
async function busy(state: StateDir, lock: string, name: string): Promise<StateBusyError> {
  const what =
    name === LOCK_NAME
      ? 'another `analyze submit` is running'
      : 'another process is updating .skills-visualizer';
  let hint = '';
  try {
    const pid = recordedPid(await state.readSmallFile(lock));
    if (pid !== null && !processRunning(pid)) {
      hint = `; holder pid ${pid} is not running; delete ${lock} to recover`;
    }
  } catch {
    // message only
  }
  return new StateBusyError(`${what} (${lock})${hint}`);
}

/**
 * Takes a state lock (the submit lock, the triage lock): a file created with O_EXCL holding
 * `pid:<pid> <random token>`, read back to confirm the token. A lock that exists is never
 * removed or taken over here, even when it looks left over by a crashed process: the taker
 * gets `StateBusyError`, whose message names the lock file (and, when the recorded process is
 * gone, says to delete it). Release removes the lock only when it still holds this token.
 * Shared by `analyze submit` (H3) and triage (H4).
 */
async function acquireLock(
  state: StateDir,
  name: string = LOCK_NAME,
): Promise<() => Promise<void>> {
  const lock = path.join(state.dir, name);
  const token = randomUUID();
  const owned = async () => (await state.readSmallFile(lock))?.trim().endsWith(` ${token}`);
  try {
    await state.createFile(lock, `pid:${process.pid} ${token}\n`);
  } catch {
    throw await busy(state, lock, name);
  }
  if (!(await owned())) throw await busy(state, lock, name);
  return async () => {
    if (await owned()) await rm(lock, { force: true });
  };
}

/** Takes a state lock by name and returns its release (exported for tests). */
export async function acquireStateLock(
  root: string,
  name: (typeof STATE_LOCKS)[keyof typeof STATE_LOCKS],
): Promise<() => Promise<void>> {
  await ensureStateDir(root);
  const state = await StateDir.open(root, true);
  if (!state) throw new Error('could not open the state directory');
  return acquireLock(state, name);
}

/** Takes and returns a release for the submit lock (exported for tests). */
export async function acquireSubmitLock(root: string): Promise<() => Promise<void>> {
  return acquireStateLock(root, LOCK_NAME);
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

/** Basename of the Markdown report inside the state directory (H7). */
export const REPORT_FILE = 'report.md';

/** Atomically writes `.skills-visualizer/report.md` (private, never follows links). */
export async function writeReport(root: string, text: string): Promise<void> {
  await ensureStateDir(root);
  const state = await StateDir.open(root, true);
  if (!state) throw new Error('could not open the state directory');
  await replaceFile(state, path.join(state.dir, REPORT_FILE), text);
}

async function configHash(state: StateDir): Promise<string> {
  const text = (await state.readSmallFile(path.join(state.dir, 'config.json'))) ?? '';
  return sha256Hex(new TextEncoder().encode(text));
}

/**
 * `analyze submit`: validates the inbox against the live packet and current files, merges the
 * accepted findings into `results/accepted.json` (carry-forward by id, `hosts[]` merge, capped
 * to `MAX_RESULTS_BYTES`), writes the manifest, and publishes both as one generation. Serialized
 * by a lock file. Refuses (nothing published) when the stored results exist but are unreadable.
 *
 * The attempt is counted in `findings/rejected-<runId>.json` before anything is published. The
 * limit (`MAX_SUBMIT_ATTEMPTS` per `runId`) is advisory: `runId` is chosen by the host, so it
 * bounds retries of one run, not what a host can submit.
 */
export async function submitFindings(root: string, options: SubmitOptions): Promise<SubmitResult> {
  await ensureStateDir(root);
  const state = await StateDir.open(root, true);
  if (!state) throw new Error('could not open the state directory');
  const release = await acquireLock(state);
  try {
    const now = options.now ?? new Date().toISOString();
    const findingsDir = path.join(state.dir, FINDINGS_DIR);
    await state.ensureDir(findingsDir);
    /** This submission's attempt number for `runId`, or the refusal. */
    const attemptFor = async (runId: string): Promise<number | SubmitResult> => {
      const recordFile = path.join(findingsDir, `rejected-${runId}.json`);
      if (await missing(recordFile)) return 1;
      const record = RunRecordSchema.safeParse(await readJson(state, recordFile));
      if (!record.success) {
        return {
          ok: false,
          reason: 'resubmit-limit',
          detail: `the record of run ${runId} is unreadable; start a new run`,
        };
      }
      if (record.data.attempt >= MAX_SUBMIT_ATTEMPTS) {
        return {
          ok: false,
          reason: 'resubmit-limit',
          detail: `run ${runId} was already submitted ${MAX_SUBMIT_ATTEMPTS} times; start a new run`,
        };
      }
      return record.data.attempt + 1;
    };
    // Cheap early check (before reading any repo file) when the runId is well-formed.
    const earlyRunId = SafeIdSchema.safeParse((options.json as { runId?: unknown } | null)?.runId);
    if (earlyRunId.success) {
      const early = await attemptFor(earlyRunId.data);
      if (typeof early !== 'number') return early;
    }

    const previous = await readAcceptedFindings(root);
    const previousManifest = await readResult(root, 'manifest.json', ManifestSchema);
    if (previous.state === 'unreadable' || previousManifest.state === 'unreadable') {
      return {
        ok: false,
        reason: 'results-unreadable',
        detail:
          'stored results (results/accepted.json or manifest.json) are unreadable, oversized or invalid; refusing to overwrite them (move .skills-visualizer/results aside to start over)',
      };
    }

    const index = await readPacketIndex(root);
    // H6: the packet's rubrics (shipped, or with the opted-in overrides) must be the ones in
    // effect now; otherwise the host judged rules that no longer apply. Whole-run refusal,
    // nothing written.
    const drifted = (live: readonly LoadedRubric[]) => {
      const byId = new Map(live.map((r) => [r.ref.id, r.ref]));
      return (
        index?.rubrics.some((used) => {
          const now = byId.get(used.id);
          return !now || now.version !== used.version || now.hash !== used.hash;
        }) ?? false
      );
    };
    let rubrics = typeof options.rubrics === 'function' ? await options.rubrics() : options.rubrics;
    if (drifted(rubrics) && options.overrideRubrics) {
      const withOverrides = await options.overrideRubrics();
      if (!drifted(withOverrides)) rubrics = withOverrides;
    }
    if (index && drifted(rubrics)) {
      return {
        ok: false,
        reason: 'rubrics-changed',
        detail:
          'the rubrics (or rubric overrides) changed since analyze prepare; run analyze prepare again and re-read the packet',
      };
    }
    const result = await validateFindings(options.json, {
      index,
      rubrics,
      read: options.read,
      now,
    });
    if (!result.ok) return result;
    if (!index) return { ok: false, reason: 'no-packet', detail: 'no packet' };
    const { envelope } = result;
    const attempt = await attemptFor(envelope.runId);
    if (typeof attempt !== 'number') return attempt;

    // Count the attempt first: a failed publish still uses it.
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
    await replaceFile(
      state,
      path.join(findingsDir, `rejected-${envelope.runId}.json`),
      `${JSON.stringify(runRecord, null, 2)}\n`,
    );

    const merged = mergeFindings(
      previous.state === 'ok' ? previous.findings : [],
      result.accepted,
      index,
      MAX_RESULTS_BYTES,
      previousManifest.state === 'ok' ? previousManifest.value.rubrics : [],
    );
    const manifest = buildManifest({
      index,
      previous: previousManifest.state === 'ok' ? previousManifest.value : null,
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
      { name: 'accepted.json', text: serializeAccepted(accepted.findings) },
      {
        name: 'manifest.json',
        text: `${JSON.stringify(ManifestSchema.parse(manifest), null, 2)}\n`,
      },
    ]);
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
      evicted: merged.evicted,
      total: merged.findings.length,
      warnings: result.warnings,
    };
  } finally {
    await release();
  }
}

// --- Triage (H4) -------------------------------------------------------------------

export type TriageRead =
  | { state: 'absent'; triage: Triage }
  | { state: 'ok'; triage: Triage }
  | { state: 'unreadable' };

/**
 * Largest `triage.json` a write may produce: half the read cap (`MAX_STATE_FILE_BYTES`), so a
 * successful write can always be read back. A write over it is refused (`TriageTooLargeError`)
 * rather than evicting decisions or notes the user made.
 */
export const MAX_TRIAGE_FILE_BYTES = MAX_STATE_FILE_BYTES / 2;

/** The updated triage would exceed `MAX_TRIAGE_FILE_BYTES`; nothing was written. */
export class TriageTooLargeError extends Error {}

/** The stored triage exists but is unreadable; nothing was written. */
export class TriageUnreadableError extends Error {}

/**
 * `.skills-visualizer/triage.json` (regular file, no symlink, size-capped): `absent` (no file or
 * no state directory yet; reads as empty), `ok`, or `unreadable` (exists but oversized, a
 * symlink, or invalid).
 */
export async function readTriage(root: string): Promise<TriageRead> {
  const realRoot = await realpath(root);
  const file = path.join(realRoot, STATE_DIR, TRIAGE_FILE);
  if (await missing(path.join(realRoot, STATE_DIR))) {
    return { state: 'absent', triage: emptyTriage() };
  }
  const state = await StateDir.open(root, false);
  if (!state) return { state: 'unreadable' };
  if (await missing(file)) return { state: 'absent', triage: emptyTriage() };
  const text = await state.readSmallFile(file);
  if (text === null) return { state: 'unreadable' };
  try {
    const parsed = TriageSchema.safeParse(JSON.parse(text));
    return parsed.success ? { state: 'ok', triage: parsed.data } : { state: 'unreadable' };
  } catch {
    return { state: 'unreadable' };
  }
}

/** How long a triage write waits for another process's triage lock. */
const TRIAGE_LOCK_WAIT_MS = 3000;

async function acquireTriageLock(state: StateDir, waitMs: number): Promise<() => Promise<void>> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      return await acquireLock(state, TRIAGE_LOCK_NAME);
    } catch (error) {
      if (!(error instanceof StateBusyError) || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 + Math.random() * 50));
    }
  }
}

/** Triage writes per real root inside this process, run one after another. */
const triageQueues = new Map<string, Promise<unknown>>();

/**
 * Applies one triage action and replaces `triage.json` atomically (temp file in the verified
 * state directory, renamed over it). The read-update-replace runs under the `.triage.lock` file
 * lock (several processes may serve one repo) and, inside one process, in a queue. Refuses
 * (`TriageUnreadableError`) when the stored file exists but is unreadable, so it is never
 * silently replaced, and (`TriageTooLargeError`) when the result would exceed
 * `MAX_TRIAGE_FILE_BYTES`.
 */
export async function updateTriage(
  root: string,
  request: TriageRequest,
  options: { now?: string; liveIds?: ReadonlySet<string>; lockWaitMs?: number } = {},
): Promise<Triage> {
  const realRoot = await realpath(root);
  const previous = triageQueues.get(realRoot) ?? Promise.resolve();
  const run = previous
    .catch(() => {})
    .then(async () => {
      // A state directory that fails verification (symlink, not private, …) is reported like an
      // unreadable store (409), never as a server error.
      let state: StateDir | null;
      try {
        await ensureStateDir(realRoot);
        state = await StateDir.open(realRoot, true);
      } catch {
        state = null;
      }
      if (!state) {
        throw new TriageUnreadableError('the state directory is unusable; refusing to write');
      }
      const release = await acquireTriageLock(state, options.lockWaitMs ?? TRIAGE_LOCK_WAIT_MS);
      try {
        const read = await readTriage(realRoot);
        if (read.state === 'unreadable') {
          throw new TriageUnreadableError('triage.json is unreadable; refusing to overwrite it');
        }
        const next = TriageSchema.parse(
          applyTriage(
            read.triage,
            request,
            options.now ?? new Date().toISOString(),
            options.liveIds,
          ),
        );
        const text = `${JSON.stringify(next)}\n`;
        const bytes = new TextEncoder().encode(text).byteLength;
        // Over the write cap only when growing: a store already above it (still under the read
        // cap) can always be shrunk by clearing notes or reopening.
        const previousBytes =
          read.state === 'ok'
            ? new TextEncoder().encode(`${JSON.stringify(read.triage)}\n`).byteLength
            : 0;
        if (bytes > MAX_TRIAGE_FILE_BYTES && bytes >= previousBytes) {
          throw new TriageTooLargeError(
            'triage.json would exceed its size limit; shorten or clear notes first',
          );
        }
        await replaceFile(state, path.join(state.dir, TRIAGE_FILE), text);
        return next;
      } finally {
        await release();
      }
    });
  triageQueues.set(realRoot, run);
  try {
    return await run;
  } finally {
    if (triageQueues.get(realRoot) === run) triageQueues.delete(realRoot);
  }
}
