import { constants as fsConstants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { contextInputs, effectiveContext } from '../analysis/context-stack';
import {
  estimateTokens,
  MIN_BUDGET_TOKENS,
  preparePacket,
  SnapshotSource,
} from '../analysis/packet';
import { CLIENTS, type Client, MAX_LIST_ENTRIES } from '../analysis/schema';
import { MAX_SUBMIT_BYTES } from '../analysis/validate';
import { TOOL_VERSION } from '../analysis/version';
import { AgentGraphSchema, dirname, normalizeRepoPath, publicGraph, type RepoPath } from '../core';
import { scan } from '../scanner';
import {
  loadShippedRubrics,
  PACKET_DIR,
  readBaseline,
  STATE_DIR,
  submitFindings,
  writePacket,
} from '../server/node/analysis-store';
import { LocalFileSource } from '../server/node/local-file-source';

const COMMANDS = ['scan', 'dev', 'serve', 'analyze', 'context'] as const;
type Command = (typeof COMMANDS)[number];

const USAGE = `Usage:
  skills-visualizer scan <dir> [--out <file>]
  skills-visualizer dev [dir] [--port <n>]
  skills-visualizer serve [dir] [--port <n>]
  skills-visualizer analyze prepare [dir] [--budget <tokens>] [--max-pairs <n>] [--changed-only]
  skills-visualizer analyze submit <file|-> [dir]
  skills-visualizer context [dir] --client <claude|codex|cursor> [--at <repo-relative path>]`;

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Base for relative paths (pnpm runs scripts from the package root; INIT_CWD is the caller's cwd). */
  cwd: string;
  /** Standard input chunks (`analyze submit -`); absent means no stdin. */
  stdin?: () => AsyncIterable<Uint8Array>;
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
}

function parseCount(value: string | undefined, min: number, max: number): number | null {
  if (value === undefined || !/^\d{1,9}$/.test(value)) return null;
  const n = Number(value);
  return n >= min && n <= max ? n : null;
}

/** `[dir] [--budget <tokens>] [--max-pairs <n>] [--changed-only] [--json]`; dir defaults to `.`. */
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
    } else if ((flag === '--changed-only' || flag === '--json') && inline === undefined) {
      if (flag === '--changed-only') parsed.changedOnly = true;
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
  const source = new SnapshotSource(await LocalFileSource.open(root));
  const result = await submitFindings(root, {
    json,
    read: (repoPath) => source.read(repoPath),
    rubrics: await loadShippedRubrics(),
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
  const packet = await preparePacket(source, {
    toolVersion: TOOL_VERSION,
    rubrics: await loadShippedRubrics(),
    ...(parsed.budget === undefined ? {} : { budgetTokens: parsed.budget }),
    ...(parsed.maxPairs === undefined ? {} : { maxPairs: parsed.maxPairs }),
    ...(baseline ? { baseline } : {}),
  });
  await writePacket(root, packet);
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
  });
}
