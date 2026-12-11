import { constants as fsConstants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { contextInputs, effectiveContext } from '../analysis/context-stack';
import { servedFindings } from '../analysis/merge';
import {
  estimateTokens,
  MIN_BUDGET_TOKENS,
  preparePacket,
  SnapshotSource,
} from '../analysis/packet';
import { type ReportInput, renderReport, reportSummary } from '../analysis/report';
import { type RubricRule, rubricApplies, rubricClients } from '../analysis/rubric';
import {
  CLIENTS,
  type Client,
  MAX_LIST_ENTRIES,
  RUBRIC_ID,
  type StatusResponse,
} from '../analysis/schema';
import { analysisStatus, statusSummary, unpackedNewFiles } from '../analysis/staleness';
import { toDisplayText } from '../analysis/text-safety';
import { MAX_SUBMIT_BYTES } from '../analysis/validate';
import { TOOL_VERSION } from '../analysis/version';
import {
  AgentGraphSchema,
  dirname,
  type FileSource,
  normalizeRepoPath,
  publicGraph,
  type RepoPath,
} from '../core';
import { scan } from '../scanner';
import {
  loadRepoRubrics,
  overrideReader,
  PACKET_DIR,
  RUBRIC_OVERRIDES_ENV,
  RUBRIC_OVERRIDES_FLAG,
  type RubricSet,
  readBaseline,
  readResults,
  readTriage,
  rubricOverrideState,
  rubricOverridesAllowedByEnv,
  STATE_DIR,
  submitFindings,
  writePacket,
  writeReport,
} from '../server/node/analysis-store';
import { LocalFileSource } from '../server/node/local-file-source';

const COMMANDS = [
  'scan',
  'dev',
  'serve',
  'analyze',
  'context',
  'status',
  'report',
  'view',
  'rubrics',
] as const;
type Command = (typeof COMMANDS)[number];

const USAGE = `Usage:
  skills-visualizer scan <dir> [--out <file>]
  skills-visualizer dev [dir] [--port <n>]
  skills-visualizer serve [dir] [--port <n>]
  skills-visualizer analyze prepare [dir] [--budget <tokens>] [--max-pairs <n>] [--changed-only]
                                    [--allow-rubric-overrides]
  skills-visualizer analyze submit <file|-> [dir]
  skills-visualizer context [dir] --client <claude|codex|cursor> [--at <repo-relative path>]
  skills-visualizer status [dir] [--json]   (exit 0 up to date, 3 stale / unanalysed / never)
  skills-visualizer report [dir]   (writes .skills-visualizer/report.md; exit 0 up to date, 3 otherwise)
  skills-visualizer view [dir] [--port <n>] [--annotations on|off]
  skills-visualizer rubrics list [dir] [--json]
  skills-visualizer rubrics show <id> [dir] [--json]`;

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Base for relative paths (pnpm runs scripts from the package root; INIT_CWD is the caller's cwd). */
  cwd: string;
  /** Standard input chunks (`analyze submit -`); absent means no stdin. */
  stdin?: () => AsyncIterable<Uint8Array>;
  /** Environment (H6 rubric-override opt-in); absent means no opt-in. */
  env?: Readonly<Record<string, string | undefined>>;
}

export function parseCommand(argv: readonly string[]): Command | null {
  const [first] = argv;
  return COMMANDS.find((c) => c === first) ?? null;
}

export interface ScanArgs {
  dir: string;
  out?: string;
}

export function parseScanArgs(args: readonly string[]): ScanArgs | null {
  let dir: string | undefined;
  let out: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--out') {
      out = args[++i];
      if (out === undefined) return null;
    } else if (arg?.startsWith('--out=')) {
      out = arg.slice('--out='.length);
    } else if (arg !== undefined && dir === undefined && !arg.startsWith('--')) {
      dir = arg;
    } else {
      return null;
    }
  }
  if (!dir || out === '') return null;
  return out === undefined ? { dir } : { dir, out };
}

export interface ServerArgs {
  dir: string;
  port?: number;
}

function parsePort(value: string | undefined): number | null {
  if (value === undefined || !/^\d{1,5}$/.test(value)) return null;
  const port = Number(value);
  return port >= 1 && port <= 65535 ? port : null;
}

/** `[dir] [--port <n>]`; dir defaults to `.`. */
export function parseServerArgs(args: readonly string[]): ServerArgs | null {
  let dir: string | undefined;
  let port: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const inline = arg?.startsWith('--port=') ? arg.slice('--port='.length) : undefined;
    if (arg === '--port' || inline !== undefined) {
      const parsed = parsePort(inline ?? args[++i]);
      if (parsed === null) return null;
      port = parsed;
    } else if (arg !== undefined && arg !== '' && dir === undefined && !arg.startsWith('--')) {
      dir = arg;
    } else {
      return null;
    }
  }
  return port === undefined ? { dir: dir ?? '.' } : { dir: dir ?? '.', port };
}

export interface AnalyzePrepareArgs {
  dir: string;
  budget?: number;
  maxPairs?: number;
  changedOnly: boolean;
  /** H6: apply the repo's rubric overrides (`--allow-rubric-overrides`; off by default). */
  allowRubricOverrides?: boolean;
}

function parseCount(value: string | undefined, min: number, max: number): number | null {
  if (value === undefined || !/^\d{1,9}$/.test(value)) return null;
  const n = Number(value);
  return n >= min && n <= max ? n : null;
}

/**
 * `[dir] [--budget <tokens>] [--max-pairs <n>] [--changed-only] [--allow-rubric-overrides]
 * [--json]`; dir defaults to `.`.
 */
export function parseAnalyzePrepareArgs(args: readonly string[]): AnalyzePrepareArgs | null {
  const parsed: AnalyzePrepareArgs = { dir: '.', changedOnly: false };
  let dir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    const [flag, inline] = arg.startsWith('--') ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    if (flag === '--budget' || flag === '--max-pairs') {
      const value = inline ?? args[++i];
      const n =
        flag === '--budget'
          ? parseCount(value, MIN_BUDGET_TOKENS, 10_000_000)
          : parseCount(value, 0, MAX_LIST_ENTRIES);
      if (n === null) return null;
      if (flag === '--budget') parsed.budget = n;
      else parsed.maxPairs = n;
    } else if (
      (flag === '--changed-only' || flag === '--json' || flag === RUBRIC_OVERRIDES_FLAG) &&
      inline === undefined
    ) {
      if (flag === '--changed-only') parsed.changedOnly = true;
      if (flag === RUBRIC_OVERRIDES_FLAG) parsed.allowRubricOverrides = true;
    } else if (arg !== '' && dir === undefined && !arg.startsWith('--')) {
      dir = arg;
    } else {
      return null;
    }
  }
  if (dir !== undefined) parsed.dir = dir;
  return parsed;
}

export interface ContextArgs {
  dir: string;
  client: Client;
  /** Normalized repo-relative path (`.` = root); a file means its directory. */
  at: RepoPath;
}

/** `[dir] --client <claude|codex|cursor> [--at <path>] [--json]`; dir and --at default to `.`. */
export function parseContextArgs(args: readonly string[]): ContextArgs | null {
  let dir: string | undefined;
  let client: Client | undefined;
  let at: RepoPath = '.' as RepoPath;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    const [flag, inline] = arg.startsWith('--') ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    if (flag === '--client' || flag === '--at') {
      const value = inline ?? args[++i];
      if (value === undefined || value === '') return null;
      if (flag === '--client') {
        client = CLIENTS.find((c) => c === value);
        if (!client) return null;
      } else {
        try {
          at = normalizeRepoPath(value);
        } catch {
          return null;
        }
      }
    } else if (flag === '--json' && inline === undefined) {
      // Output is always JSON; accepted for symmetry with other commands.
    } else if (arg !== '' && dir === undefined && !arg.startsWith('--')) {
      dir = arg;
    } else {
      return null;
    }
  }
  return client ? { dir: dir ?? '.', client, at } : null;
}

/** `context`: the ordered effective stack (H2.5) for one client at one path; JSON on stdout. */
async function runContext(args: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseContextArgs(args);
  if (!parsed) {
    io.stderr(USAGE);
    return 2;
  }
  const source = await LocalFileSource.open(path.resolve(io.cwd, parsed.dir));
  const graph = await scan(source);
  const inputs = await contextInputs(graph, source);
  const dir = inputs.files.has(parsed.at) ? dirname(parsed.at) : parsed.at;
  const response = await effectiveContext(inputs, { client: parsed.client, dir });
  io.stdout(`${JSON.stringify(response, null, 2)}\n`);
  const unverified = response.layers.filter((l) => !l.verified).length;
  io.stderr(
    `context: ${parsed.client} at ${dir}: ${response.layers.length} layer(s), ${unverified} unverified` +
      (response.order.verified ? '' : '; order not documented'),
  );
  return 0;
}

export interface AnalyzeSubmitArgs {
  /** Inbox file, or `-` for stdin. */
  file: string;
  dir: string;
}

/** `<file|-> [dir] [--json]`; dir defaults to `.`. */
export function parseAnalyzeSubmitArgs(args: readonly string[]): AnalyzeSubmitArgs | null {
  const positional: string[] = [];
  for (const arg of args) {
    if (arg === '--json') continue;
    if (arg === '' || (arg.startsWith('-') && arg !== '-')) return null;
    positional.push(arg);
  }
  const [file, dir, extra] = positional;
  if (file === undefined || extra !== undefined || dir === '-') return null;
  return { file, dir: dir ?? '.' };
}

/** Reads at most `max` bytes; null when the input is larger. */
async function readCapped(chunks: AsyncIterable<Uint8Array>, max: number): Promise<Buffer | null> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of chunks) {
    total += chunk.length;
    if (total > max) return null;
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

/** The inbox bytes (regular file or stdin), or a run-level rejection. */
async function readInbox(
  file: string,
  io: CliIo,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; reason: 'too-large'; detail: string }> {
  const tooLarge = {
    ok: false,
    reason: 'too-large',
    detail: `findings file is over ${MAX_SUBMIT_BYTES} bytes`,
  } as const;
  if (file === '-') {
    if (!io.stdin) throw new Error('no standard input');
    const bytes = await readCapped(io.stdin(), MAX_SUBMIT_BYTES);
    return bytes ? { ok: true, bytes } : tooLarge;
  }
  // O_NONBLOCK: a FIFO cannot block the open; the size is checked on the opened file.
  const handle = await open(
    path.resolve(io.cwd, file),
    fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('findings file is not a regular file');
    if (stat.size > MAX_SUBMIT_BYTES) return tooLarge;
    // One byte more than allowed: a file that grew after the stat is still caught.
    const buffer = Buffer.alloc(MAX_SUBMIT_BYTES + 1);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_SUBMIT_BYTES) return tooLarge;
    }
    return { ok: true, bytes: buffer.subarray(0, total) };
  } finally {
    await handle.close();
  }
}

/** `analyze submit`: validate the host's findings, merge accepted ones, print a JSON summary. */
async function runAnalyzeSubmit(args: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseAnalyzeSubmitArgs(args);
  if (!parsed) {
    io.stderr(USAGE);
    return 2;
  }
  const rejectRun = (reason: string, detail: string) => {
    io.stdout(`${JSON.stringify({ rejectedRun: { reason, detail } }, null, 2)}\n`);
    io.stderr(`analyze submit: run rejected (${reason}): ${detail}`);
    return 1;
  };
  const inbox = await readInbox(parsed.file, io);
  if (!inbox.ok) return rejectRun(inbox.reason, inbox.detail);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(inbox.bytes));
  } catch {
    return rejectRun('invalid-json', 'findings file is not UTF-8 JSON');
  }
  const root = path.resolve(io.cwd, parsed.dir);
  // Secret-bearing paths are denied before any read (SnapshotSource).
  const local = await LocalFileSource.open(root);
  const source = new SnapshotSource(local);
  const result = await submitFindings(root, {
    json,
    read: (repoPath) => source.read(repoPath),
    // Loaded under the submit lock (H6), so a rubric edit after prepare is caught. The
    // overrides are read only when the packet was prepared with them (its opt-in).
    rubrics: async () =>
      (await repoRubrics(root, local, io, 'analyze submit', overridesAllowed(io))).rubrics,
    overrideRubrics: async () =>
      (await repoRubrics(root, local, io, 'analyze submit', true)).rubrics,
    toolVersion: TOOL_VERSION,
  });
  if (!result.ok) return rejectRun(result.reason, result.detail);
  const { ok: _ok, ...summary } = result;
  io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
  io.stderr(
    `analyze submit: run ${result.runId} (attempt ${result.attempt}): ${result.accepted} accepted, ` +
      `${result.rejected.length} rejected, ${result.carriedForward} carried forward, ` +
      `${result.stale} stale, ${result.evicted} evicted, ${result.total} stored → ${STATE_DIR}/results/`,
  );
  if (result.rejected.length > 0 && result.attempt === 1) {
    io.stderr(
      'analyze submit: fix only the rejected findings (requote or drop) and resubmit once.',
    );
  }
  return 0;
}

/** `analyze prepare`: scan, build the packet, write it under `.skills-visualizer/`, print a JSON summary. */
async function runAnalyze(args: readonly string[], io: CliIo): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === 'submit') return runAnalyzeSubmit(rest, io);
  const parsed = sub === 'prepare' ? parseAnalyzePrepareArgs(rest) : null;
  if (!parsed) {
    io.stderr(USAGE);
    return 2;
  }
  const root = path.resolve(io.cwd, parsed.dir);
  const source = await LocalFileSource.open(root);
  const baseline = parsed.changedOnly ? await readBaseline(root) : undefined;
  if (baseline === null) {
    io.stderr('analyze prepare: no previous analysis (manifest.json); packing every file.');
  }
  const rubricSet = await repoRubrics(
    root,
    source,
    io,
    'analyze prepare',
    parsed.allowRubricOverrides === true || overridesAllowed(io),
  );
  if (rubricSet.ignored > 0)
    io.stderr(`analyze prepare: ${ignoredOverridesNote(rubricSet.ignored)}`);
  const packet = await preparePacket(source, {
    toolVersion: TOOL_VERSION,
    rubrics: rubricSet.rubrics,
    ...(parsed.budget === undefined ? {} : { budgetTokens: parsed.budget }),
    ...(parsed.maxPairs === undefined ? {} : { maxPairs: parsed.maxPairs }),
    ...(baseline ? { baseline } : {}),
  });
  await writePacket(root, packet);
  if (packet.rubricsFallback) io.stderr(`analyze prepare: ${packet.rubricsFallback}.`);
  if (packet.baselineDiscarded) {
    io.stderr(`analyze prepare: ${packet.baselineDiscarded}; packing every file.`);
  }
  const { index } = packet;
  const indexTokensEst = estimateTokens(`${JSON.stringify(index, null, 2)}\n`);
  const tokensTotal = index.parts.reduce((sum, p) => sum + p.tokensEst, indexTokensEst);
  const summary = {
    packetId: index.packetId,
    dir: `${STATE_DIR}/${PACKET_DIR}`,
    parts: index.parts.map((p) => ({ file: p.file, tokensEst: p.tokensEst })),
    indexTokensEst,
    pairs: index.pairs.length,
    pairsCapped: packet.pairsCapped,
    omitted: index.inventory.filter((e) => e.inclusion === 'omitted').length,
    tokensTotal,
  };
  io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
  if (indexTokensEst > index.budgetTokens) {
    io.stderr(
      `analyze prepare: index.json (~${indexTokensEst} tokens) is over the part budget; read part-000.md, which carries the same inventory and pairs within budget.`,
    );
  }
  if (packet.pairsCapped) {
    io.stderr('analyze prepare: pair comparison hit its cap; some candidate pairs may be missing.');
  }
  io.stderr(
    `analyze prepare: ${index.parts.length} part(s), ~${tokensTotal} tokens to read, ` +
      `${summary.pairs} pair(s), ${summary.omitted} file(s) omitted → ${STATE_DIR}/packet/`,
  );
  return 0;
}

export interface StatusArgs {
  dir: string;
  json: boolean;
}

/** `[dir] [--json]`; dir defaults to `.`. */
export function parseStatusArgs(args: readonly string[]): StatusArgs | null {
  let dir: string | undefined;
  let json = false;
  for (const arg of args) {
    if (arg === '--json') json = true;
    else if (arg !== '' && dir === undefined && !arg.startsWith('-')) dir = arg;
    else return null;
  }
  return { dir: dir ?? '.', json };
}

/** Exit code of `status`: 0 only when the analysis is up to date, else 3 (stale / never / unanalysed). */
export const STATUS_EXIT_STALE = 3;

/** Paths listed per section in the human output; `--json` has the full (capped) lists. */
const STATUS_LIST_LIMIT = 20;

/** Human-readable `status` (stdout). Repo paths go through `toDisplayText` (no control chars). */
export function formatStatus(status: StatusResponse): string {
  const lines: string[] = [];
  const head =
    status.state === 'never'
      ? 'never analysed'
      : status.state === 'unreadable'
        ? 'stored analysis unreadable'
        : `${status.upToDate ? 'up to date' : status.state} (analysed ${status.analyzedAt}, ${status.runs} run${status.runs === 1 ? '' : 's'})`;
  lines.push(`skills-visualizer status: ${head}`);
  lines.push(statusSummary(status));
  const section = (label: string, paths: readonly string[], total: number) => {
    for (const p of paths.slice(0, STATUS_LIST_LIMIT)) lines.push(`  ${label} ${toDisplayText(p)}`);
    if (total > Math.min(paths.length, STATUS_LIST_LIMIT)) {
      lines.push(`  ${label} … and ${total - Math.min(paths.length, STATUS_LIST_LIMIT)} more`);
    }
  };
  section('added:     ', status.added, status.counts.added);
  section('changed:   ', status.changed, status.counts.changed);
  section('removed:   ', status.removed, status.counts.removed);
  section('unanalysed:', status.unanalyzed ?? [], status.counts.unanalyzed ?? 0);
  for (const r of status.rubricChanged ?? []) {
    const what =
      r.change === 'added'
        ? `now applies (v${r.shipped})`
        : r.change === 'removed'
          ? `no longer shipped (was v${r.analysed})`
          : r.change === 'version'
            ? `v${r.analysed} → v${r.shipped}`
            : `v${r.analysed} text changed`;
    lines.push(`  rubric:     ${r.id} ${what}`);
  }
  const rubricsListed = status.rubricChanged?.length ?? 0;
  const rubricsTotal = status.counts.rubricChanged ?? rubricsListed;
  if (rubricsTotal > rubricsListed) {
    lines.push(`  rubric:     … and ${rubricsTotal - rubricsListed} more`);
  }
  if (status.rubricOverrides) {
    const { configured, applied } = status.rubricOverrides;
    lines.push(
      `  overrides:  ${configured} rubric override${configured === 1 ? '' : 's'} ` +
        (applied ? 'applied (repo-authored)' : `not applied (opt-in: ${RUBRIC_OVERRIDES_ENV}=1)`),
    );
  }
  if (status.findings.total > 0) {
    lines.push(
      `  findings:   ${status.findings.total} stored, ${status.findings.stale} stale` +
        ` (${status.findings.staleRubric ?? 0} by rubric), ${status.findings.dismissed} dismissed`,
    );
  }
  if (!status.upToDate) {
    lines.push('Re-run (then ask your AI client to analyse the new packet):');
    for (const command of status.rerun) lines.push(`  ${command}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * `status`: compares the current files and shipped rubrics with the last analysis. No network,
 * no model, no writes. Exit 0 up to date, 3 stale / never analysed / files left unanalysed.
 */
/**
 * JSON for a terminal or CI log: C1 controls, bidi controls and line/paragraph separators are
 * `\\u` escaped (JSON.stringify leaves them literal; they can only occur inside strings).
 */
export function terminalJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    /[\u0080-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    (c) => `\\u${(c.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * A status failure without the raw exception text: file-system errors carry absolute paths
 * and repo-controlled names, so only an errno-style code is shown.
 */
export function statusErrorMessage(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const safe = typeof code === 'string' && /^E[A-Z0-9]{1,20}$/.test(code) ? ` (${code})` : '';
  return `status: could not read the repository or its analysis state${safe}`;
}

/** Everything `status` and `report` derive from the repo and its stored analysis. */
interface Analysis extends ReportInput {
  status: StatusResponse;
}

/**
 * Scans the repo and reads the stored analysis (one results generation): the status plus the
 * findings as served. Null after printing why (`results` unreadable: exit 1, not "never analysed",
 * so a hook or CI step that only warns on exit 3 still fails).
 */
async function readAnalysis(root: string, io: CliIo, command: string): Promise<Analysis | null> {
  const source = await LocalFileSource.open(root);
  const graph = await scan(source);
  const results = await readResults(root);
  if (results.state === 'unreadable') {
    io.stderr(
      `${command}: ${STATE_DIR}/results is unreadable (corrupt, oversized or not a regular file); move it aside and re-run the analysis.`,
    );
    return null;
  }
  const manifest = results.state === 'ok' ? results.manifest : null;
  const triage = await readTriage(root);
  if (triage.state === 'unreadable') {
    io.stderr(
      `${command}: ${STATE_DIR}/triage.json is unreadable; dismissed findings not counted.`,
    );
  }
  const rubricSet = await repoRubrics(root, source, io, command, overridesAllowed(io));
  const rubrics = rubricSet.rubrics.map((r) => r.ref);
  const findings = servedFindings(
    results.state === 'ok' ? results.findings : [],
    graph,
    rubrics,
    manifest?.rubrics,
  );
  const entries = triage.state === 'unreadable' ? [] : triage.triage.entries;
  const status = analysisStatus({
    manifest,
    graph,
    findings,
    triage: entries,
    rubrics,
    unpacked: await unpackedNewFiles(graph, manifest, (p) => source.read(p as RepoPath)),
    paths: await source.list(),
  });
  // H6: configured overrides and whether they apply (only with the user's opt-in).
  const overrides = rubricOverrideState(rubricSet);
  if (overrides.configured > 0) status.rubricOverrides = overrides;
  return { status, findings, triage: entries, manifest };
}

async function runStatus(args: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseStatusArgs(args);
  if (!parsed) {
    io.stderr(USAGE);
    return 2;
  }
  try {
    const analysis = await readAnalysis(path.resolve(io.cwd, parsed.dir), io, 'status');
    if (!analysis) return 1;
    const { status } = analysis;
    io.stdout(parsed.json ? `${terminalJson(status)}\n` : formatStatus(status));
    return status.upToDate ? 0 : STATUS_EXIT_STALE;
  } catch (error) {
    io.stderr(statusErrorMessage(error));
    return 1;
  }
}

/** `report`: write `.skills-visualizer/report.md`; JSON summary on stdout, exit 3 unless up to date. */
async function runReport(args: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseStatusArgs(args);
  if (!parsed) {
    io.stderr(USAGE);
    return 2;
  }
  try {
    const root = path.resolve(io.cwd, parsed.dir);
    const analysis = await readAnalysis(root, io, 'report');
    if (!analysis) return 1;
    await writeReport(root, renderReport(analysis));
    const summary = reportSummary(analysis);
    io.stdout(`${terminalJson({ path: `${STATE_DIR}/report.md`, ...summary })}\n`);
    io.stderr(`report: ${statusSummary(analysis.status)}`);
    return analysis.status.upToDate ? 0 : STATUS_EXIT_STALE;
  } catch (error) {
    io.stderr(statusErrorMessage(error).replace(/^status:/, 'report:'));
    return 1;
  }
}

/** Warnings about the repo's rubric config (fixed text; paths shown via `toDisplayText`). */
export function rubricSetWarnings(set: RubricSet): string[] {
  const warnings: string[] = [];
  if (set.config === 'invalid') {
    warnings.push(
      `${STATE_DIR}/config.json is unreadable or invalid; rubric overrides ignored (shipped rubrics used).`,
    );
  }
  for (const o of set.overrides) {
    if (!o.applied) {
      warnings.push(
        `rubric override ${JSON.stringify(toDisplayText(o.path))} skipped (${o.problem ?? 'invalid'}); shipped rules kept.`,
      );
    }
  }
  return warnings;
}

/** True when the environment opts in to repo rubric overrides (H6; config.json cannot). */
function overridesAllowed(io: CliIo): boolean {
  return rubricOverridesAllowedByEnv(io.env ?? {});
}

/** The one line telling the user that configured overrides were not applied and how to opt in. */
export function ignoredOverridesNote(count: number): string {
  return (
    `${count} rubric override${count === 1 ? '' : 's'} in ${STATE_DIR}/config.json not applied (opt-in); ` +
    `shipped rules used. Enable with \`analyze prepare ${RUBRIC_OVERRIDES_FLAG}\` or ${RUBRIC_OVERRIDES_ENV}=1.`
  );
}

/**
 * Shipped rubrics plus, only with the user's opt-in, the repo's overrides (H6). Override files
 * are read through a source that denies secret-bearing paths; problems are printed on stderr
 * and never stop the command.
 */
async function repoRubrics(
  root: string,
  source: FileSource,
  io: CliIo,
  command: string,
  allowOverrides: boolean,
): Promise<RubricSet> {
  const set = await loadRepoRubrics(root, overrideReader(source), { allowOverrides });
  for (const warning of rubricSetWarnings(set)) io.stderr(`${command}: ${warning}`);
  return set;
}

export interface RubricsArgs {
  sub: 'list' | 'show';
  id?: string;
  dir: string;
  json: boolean;
}

/** `list [dir] [--json]` / `show <id> [dir] [--json]`; dir defaults to `.`. */
export function parseRubricsArgs(args: readonly string[]): RubricsArgs | null {
  const [sub, ...rest] = args;
  if (sub !== 'list' && sub !== 'show') return null;
  let json = false;
  const positional: string[] = [];
  for (const arg of rest) {
    if (arg === '--json') json = true;
    else if (arg === '' || arg.startsWith('-')) return null;
    else positional.push(arg);
  }
  if (sub === 'list') {
    if (positional.length > 1) return null;
    return { sub, dir: positional[0] ?? '.', json };
  }
  const [id, dir, extra] = positional;
  if (id === undefined || extra !== undefined || !RUBRIC_ID.test(id)) return null;
  return { sub, id, dir: dir ?? '.', json };
}

function ruleSummary(rule: RubricRule) {
  return {
    id: rule.id,
    appliesTo: rule.appliesTo,
    statement: rule.statement,
    source: rule.source,
    check: rule.check,
    severityHint: rule.severityHint,
    verifiedAt: rule.verifiedAt,
    ...(rule.overriddenBy ? { overridden: true, overriddenBy: rule.overriddenBy } : {}),
  };
}

/** `rubrics list` / `rubrics show <id>`: shipped rubrics with the repo's overrides marked. */
async function runRubrics(args: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseRubricsArgs(args);
  if (!parsed) {
    io.stderr(USAGE);
    return 2;
  }
  const root = path.resolve(io.cwd, parsed.dir);
  const local = await LocalFileSource.open(root);
  const source = new SnapshotSource(local);
  const set = await loadRepoRubrics(root, overrideReader(local), {
    allowOverrides: overridesAllowed(io),
  });
  for (const warning of rubricSetWarnings(set)) io.stderr(`rubrics: ${warning}`);
  const overrideState = rubricOverrideState(set);
  // Every string may come from a repo override: display form for text, escaped JSON otherwise.
  const text = (value: string) => toDisplayText(value).replace(/[\r\n]+/g, ' ');

  if (parsed.sub === 'list') {
    const graph = await scan(source);
    const engines = rubricClients(
      graph.nodes.map((n) => ({ engine: n.attributes.engine, path: n.source?.path })),
      await source.list(),
    );
    const rubrics = set.rubrics.map((r) => ({
      id: r.ref.id,
      client: r.ref.client,
      version: r.ref.version,
      hash: r.ref.hash,
      verifiedAt: r.frontmatter.verifiedAt,
      appliesHere: rubricApplies(r.ref.client, engines),
      rules: r.rules.length,
      unverified: r.rules.filter((rule) => rule.verifiedAt === 'unverified').length,
      overridden: r.rules.filter((rule) => rule.overriddenBy).length,
    }));
    if (parsed.json) {
      io.stdout(
        `${terminalJson({ config: set.config, rubrics, overrides: set.overrides, overrideState })}\n`,
      );
      return 0;
    }
    const lines = rubrics.map(
      (r) =>
        `${r.id}@${r.version}  client=${r.client}  rules=${r.rules}  unverified=${r.unverified}  ` +
        `overridden=${r.overridden}  verifiedAt=${r.verifiedAt}  applies=${r.appliesHere ? 'yes' : 'no'}  ` +
        `hash=${r.hash.slice(0, 12)}`,
    );
    if (!overrideState.applied) lines.push(ignoredOverridesNote(overrideState.configured));
    for (const o of set.overrides) {
      lines.push(
        `override ${JSON.stringify(text(o.path))}: ${o.applied ? `applied (${o.rules.join(', ')})` : `skipped (${o.problem ?? 'invalid'})`}`,
      );
    }
    io.stdout(`${lines.join('\n')}\n`);
    return 0;
  }

  const rubric = set.rubrics.find((r) => r.ref.id === parsed.id);
  if (!rubric) {
    io.stderr(
      `rubrics show: no rubric with id ${JSON.stringify(parsed.id)} (see \`rubrics list\`).`,
    );
    return 1;
  }
  if (parsed.json) {
    io.stdout(
      `${terminalJson({ ref: rubric.ref, frontmatter: rubric.frontmatter, rules: rubric.rules.map(ruleSummary) })}\n`,
    );
    return 0;
  }
  const fm = rubric.frontmatter;
  const lines = [
    `${rubric.ref.id}@${rubric.ref.version}  client=${rubric.ref.client}  verifiedAt=${fm.verifiedAt}  hash=${rubric.ref.hash}`,
    ...fm.sources.map((s) => `source: ${text(s.title)} <${text(s.url)}>`),
  ];
  for (const rule of rubric.rules) {
    lines.push(
      '',
      `## ${rubric.ref.id}/${rule.id}@${rubric.ref.version}` +
        (rule.overriddenBy
          ? `  [OVERRIDDEN by ${JSON.stringify(text(rule.overriddenBy))}: repo-authored, not shipped]`
          : ''),
      `  Applies to:    ${text(rule.appliesTo)}`,
      `  Statement:     ${text(rule.statement)}`,
      `  Source:        ${text(rule.source)}`,
      `  Check:         ${text(rule.check)}`,
      `  Severity hint: ${text(rule.severityHint)}`,
      `  Verified at:   ${text(rule.verifiedAt)}`,
    );
  }
  io.stdout(`${lines.join('\n')}\n`);
  return 0;
}

async function runServer(
  command: 'dev' | 'serve',
  args: readonly string[],
  io: CliIo,
): Promise<number> {
  const parsed = parseServerArgs(args);
  if (!parsed) {
    io.stderr(USAGE);
    return 2;
  }
  const { startDevServer, startStaticServer } = await import('../server/node/main');
  const root = path.resolve(io.cwd, parsed.dir);
  const start = command === 'dev' ? startDevServer : startStaticServer;
  const server = await start({ root, ...(parsed.port === undefined ? {} : { port: parsed.port }) });
  // Token only appears in this terminal line; never in API responses or the graph.
  io.stderr(
    `skills-visualizer ${command}: ${server.url}?token=${server.token} (root: ${path.basename(root)})`,
  );
  return 0;
}

export interface ViewArgs extends ServerArgs {
  annotations?: 'on' | 'off';
}

/** `[dir] [--port <n>] [--annotations on|off]`; dir defaults to `.`. */
export function parseViewArgs(args: readonly string[]): ViewArgs | null {
  const rest: string[] = [];
  let annotations: 'on' | 'off' | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    const [flag, inline] = arg.startsWith('--') ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    if (flag === '--annotations') {
      const value = inline ?? args[++i];
      if (value !== 'on' && value !== 'off') return null;
      annotations = value;
    } else {
      rest.push(arg);
    }
  }
  const server = parseServerArgs(rest);
  if (!server) return null;
  return annotations === undefined ? server : { ...server, annotations };
}

/** The URL `view` prints: token exchange plus the optional annotation switch. */
export function viewUrl(
  server: { url: string; token: string },
  annotations?: 'on' | 'off',
): string {
  return `${server.url}?token=${server.token}${annotations ? `&annotations=${annotations}` : ''}`;
}

/** `view`: serve the built UI for one repo in the foreground; prints the token URL on stderr. */
async function runView(args: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseViewArgs(args);
  if (!parsed) {
    io.stderr(USAGE);
    return 2;
  }
  const { startStaticServer } = await import('../server/node/main');
  const root = path.resolve(io.cwd, parsed.dir);
  const server = await startStaticServer({
    root,
    ...(parsed.port === undefined ? {} : { port: parsed.port }),
  });
  // The token only appears in this terminal line; the exchange redirect keeps `annotations`.
  io.stderr(
    `skills-visualizer view: ${viewUrl(server, parsed.annotations)} (root: ${path.basename(root)})`,
  );
  return 0;
}

function summarize(counts: Iterable<string>): string {
  const tally = new Map<string, number>();
  for (const key of counts) tally.set(key, (tally.get(key) ?? 0) + 1);
  return [...tally]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, count]) => `${key}=${count}`)
    .join(' ');
}

async function runScan(args: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseScanArgs(args);
  if (!parsed) {
    io.stderr(USAGE);
    return 2;
  }
  const source = await LocalFileSource.open(path.resolve(io.cwd, parsed.dir));
  const graph = publicGraph(AgentGraphSchema.parse(await scan(source)));
  const json = `${JSON.stringify(graph, null, 2)}\n`;
  if (parsed.out) {
    await writeFile(path.resolve(io.cwd, parsed.out), json);
  } else {
    io.stdout(json);
  }
  io.stderr(
    [
      `nodes: ${graph.nodes.length} (${summarize(graph.nodes.map((n) => n.kind))})`,
      `edges: ${graph.edges.length} (${summarize(graph.edges.map((e) => `${e.relation}/${e.evidence}`))})`,
      `diagnostics: ${graph.diagnostics.length} (${summarize(graph.diagnostics.map((d) => d.severity))})`,
    ].join('\n'),
  );
  return 0;
}

export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  const command = parseCommand(argv);
  if (command === null) {
    io.stderr(USAGE);
    return 2;
  }
  try {
    if (command === 'scan') return await runScan(argv.slice(1), io);
    if (command === 'analyze') return await runAnalyze(argv.slice(1), io);
    if (command === 'context') return await runContext(argv.slice(1), io);
    if (command === 'status') return await runStatus(argv.slice(1), io);
    if (command === 'report') return await runReport(argv.slice(1), io);
    if (command === 'view') return await runView(argv.slice(1), io);
    if (command === 'rubrics') return await runRubrics(argv.slice(1), io);
    return await runServer(command, argv.slice(1), io);
  } catch (error) {
    io.stderr(
      `skills-visualizer ${command}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await run(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(`${text}\n`),
    cwd: process.env.INIT_CWD ?? process.cwd(),
    stdin: () => process.stdin,
    env: process.env,
  });
}
