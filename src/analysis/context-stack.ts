// Effective context per client and directory (H2.5, docs/host-ai-plan.md "Improvement B").
// Pure: graph + `FileSource` only, no node:* imports. Every layer says whether its loading fact is
// stated in docs/supported-formats.md (`verified`); anything else is listed but flagged, never
// asserted. Nothing is executed; secret-bearing paths are never read or listed.
import {
  type AgentGraph,
  type AgentNode,
  basename,
  decodeUtf8Strict,
  dirname,
  type FileSource,
  isSecretBearingPath,
  isWithin,
  type RepoPath,
  ROOT_DIR,
  resolveRepoPath,
} from '../core';
import { matchRoot } from '../scanner/classify-util';
import {
  CODEX_OVERRIDE_FILENAME,
  CODEX_PROJECT_DOC_MAX_BYTES,
  SKILL_ROOT_CLIENTS,
} from '../scanner/conflicts';
import { parseMarkdown } from '../scanner/markdown';
import { mentionEdges, referenceContext } from '../scanner/references';
import {
  ANALYSIS_SCHEMA_VERSION,
  CLIENTS,
  type Client,
  type ContextLayer,
  type ContextResponse,
  ContextResponseSchema,
  type ContextStack,
  MAX_LIST_ENTRIES,
  MAX_PARTS,
} from './schema';

const DOC = 'docs/supported-formats.md';
/** Doc anchors the layers cite (GitHub heading slugs of docs/supported-formats.md). */
export const CONTEXT_DOC_REFS = {
  cursor: `${DOC}#cursor`,
  cursorUnverified: `${DOC}#not-verified--diagnostics-only`,
  claude: `${DOC}#claude`,
  claudeRules: `${DOC}#not-given-cursor-semantics`,
  codex: `${DOC}#codex`,
  codexCap: `${DOC}#conflict-checks-h1-deterministic`,
  shared: `${DOC}#shared--elsewhere`,
} as const;

/** `@import` hops followed from a CLAUDE.md (unverified; bounds the walk). */
export const MAX_IMPORT_DEPTH = 5;
/** Directories a packet computes stacks for (per client). */
export const MAX_STACK_DIRS = 1000;

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `.`, `a`, `a/b` for `a/b`. */
function ancestors(dir: RepoPath): RepoPath[] {
  const out: RepoPath[] = [];
  for (let d = dir; ; d = dirname(d)) {
    out.unshift(d);
    if (d === ROOT_DIR) return out;
  }
}

function attr(node: AgentNode, key: string): string | undefined {
  const value = node.attributes[key];
  return typeof value === 'string' ? value : undefined;
}

function pathOf(node: AgentNode): RepoPath | undefined {
  return (node.source?.path ?? attr(node, 'path')) as RepoPath | undefined;
}

function scopeOf(node: AgentNode): RepoPath {
  return (attr(node, 'scope') ?? ROOT_DIR) as RepoPath;
}

/** Shared inputs, built once per graph + source. */
export class ContextInputs {
  readonly files: Set<string>;
  readonly byPath = new Map<string, AgentNode>();
  /** `.claude/rules/**` Markdown files (not graph nodes), sorted. */
  readonly claudeRules: { path: RepoPath; scope: RepoPath }[] = [];
  readonly #bytes = new Map<string, Promise<Uint8Array | null>>();

  constructor(
    readonly graph: AgentGraph,
    readonly source: FileSource,
    files: readonly RepoPath[],
  ) {
    this.files = new Set(files);
    for (const path of [...files].sort(compare)) {
      const match = matchRoot(path, ['.claude']);
      const name = basename(path);
      if (match?.rest[0] !== 'rules' || match.rest.length < 2) continue;
      if (!(name.endsWith('.md') || name.endsWith('.mdc')) || isSecretBearingPath(path)) continue;
      this.claudeRules.push({ path, scope: match.scope });
    }
    for (const node of graph.nodes) {
      const path = pathOf(node);
      if (path && node.kind !== 'directory' && node.kind !== 'mcp-server') {
        const current = this.byPath.get(path);
        if (!current || node.id < current.id) this.byPath.set(path, node);
      }
    }
  }

  nodes(kind: AgentNode['kind']): AgentNode[] {
    return this.graph.nodes
      .filter((n) => n.kind === kind)
      .sort((a, b) => compare(pathOf(a) ?? a.id, pathOf(b) ?? b.id));
  }

  /** Raw bytes; never for secret-bearing paths. */
  read(path: RepoPath): Promise<Uint8Array | null> {
    if (isSecretBearingPath(path)) return Promise.resolve(null);
    let pending = this.#bytes.get(path);
    if (!pending) {
      pending = this.source.read(path);
      this.#bytes.set(path, pending);
    }
    return pending;
  }

  async text(path: RepoPath): Promise<string | null> {
    const bytes = await this.read(path);
    if (!bytes) return null;
    const decoded = decodeUtf8Strict(bytes);
    return decoded.ok ? decoded.text : null;
  }
}

interface Stack {
  layers: ContextLayer[];
  notes: string[];
}

/** Notes quote repo paths and `@` text; keep them within the schema's 500 chars. */
function clampNote(note: string): string {
  return note.length <= 500 ? note : `${note.slice(0, 499)}…`;
}

function layer(fields: ContextLayer): ContextLayer {
  return fields;
}

// --- Claude ------------------------------------------------------------------------

/** CLAUDE.md files whose scope contains `dir`, root first; `.claude/CLAUDE.md` after `CLAUDE.md`. */
function claudeInstructions(ctx: ContextInputs, dir: RepoPath): AgentNode[] {
  const chain = new Set(ancestors(dir));
  return ctx
    .nodes('instruction')
    .filter((n) => basename(pathOf(n) ?? ('' as RepoPath)) === 'CLAUDE.md')
    .filter((n) => chain.has(scopeOf(n)))
    .sort(
      (a, b) =>
        ancestors(scopeOf(a)).length - ancestors(scopeOf(b)).length ||
        compare(pathOf(a) ?? '', pathOf(b) ?? ''),
    );
}

/** `@path` imports in reading order (prose only, not code), resolved against the importing file. */
function importTargets(path: RepoPath, text: string): { raw: string; target: RepoPath | null }[] {
  const doc = parseMarkdown(text);
  const ctx = referenceContext({ path, text, bom: false, contentHash: '' }, 'claude', path);
  return mentionEdges(doc, ctx).map((edge) => {
    const raw = edge.target.kind === 'path' ? edge.target.raw : '';
    return { raw, target: resolveRepoPath(dirname(path), raw) };
  });
}

async function claudeImports(
  ctx: ContextInputs,
  from: RepoPath,
  depth: number,
  seen: Set<string>,
  stack: Stack,
): Promise<void> {
  const text = await ctx.text(from);
  if (text === null) return;
  for (const { raw, target } of importTargets(from, text)) {
    if (target === null || !ctx.files.has(target)) {
      stack.notes.push(`${from}: @${raw} does not resolve to a scanned file; not listed.`);
      continue;
    }
    if (isSecretBearingPath(target)) {
      stack.notes.push(
        `${from}: an @import names a secret-bearing file; it is never read or listed.`,
      );
      continue;
    }
    if (seen.has(target)) continue;
    seen.add(target);
    const node = ctx.byPath.get(target);
    const readable = (await ctx.text(target)) !== null;
    stack.layers.push(
      layer({
        path: target,
        ...(node ? { nodeId: node.id } : {}),
        kind: 'import',
        activation: 'import',
        load: 'always',
        verified: false,
        docRef: CONTEXT_DOC_REFS.claude,
        importedFrom: from,
        note: readable
          ? '@import loading (expansion, path base, depth) is not stated in docs/supported-formats.md; resolved relative to the importing file.'
          : '@import target could not be read as text; listed only.',
      }),
    );
    if (!readable) continue;
    if (depth + 1 >= MAX_IMPORT_DEPTH) {
      stack.notes.push(
        `${target}: imports below depth ${MAX_IMPORT_DEPTH} are not followed (depth limit unverified).`,
      );
      continue;
    }
    await claudeImports(ctx, target, depth + 1, seen, stack);
  }
}

async function claudeRules(ctx: ContextInputs, dir: RepoPath, stack: Stack): Promise<void> {
  for (const { path, scope } of ctx.claudeRules) {
    if (!isWithin(dir, scope)) continue;
    const text = await ctx.text(path);
    const fm = text === null ? undefined : parseMarkdown(text).frontmatter;
    const scoped = fm?.status === 'ok' && fm.data.paths !== undefined;
    stack.layers.push(
      layer({
        path,
        kind: 'rule',
        activation: scoped ? 'apply-to-specific-files' : 'always-apply',
        load: scoped ? 'conditional' : 'always',
        verified: false,
        docRef: CONTEXT_DOC_REFS.claudeRules,
        note: scoped
          ? '`.claude/rules` file with `paths`: path-scoped loading is not verified here (diagnostic only).'
          : '`.claude/rules` file: documented by Claude Code but its loading is not verified here (diagnostic only).',
      }),
    );
  }
}

async function claudeStack(ctx: ContextInputs, dir: RepoPath): Promise<Stack> {
  const stack: Stack = { layers: [], notes: [] };
  const seen = new Set<string>();
  for (const node of claudeInstructions(ctx, dir)) {
    const path = pathOf(node) as RepoPath;
    if (seen.has(path)) continue;
    seen.add(path);
    const nested = scopeOf(node) !== ROOT_DIR;
    stack.layers.push(
      layer({
        path,
        nodeId: node.id,
        kind: 'instruction',
        activation: 'directory',
        load: 'always',
        verified: true,
        docRef: CONTEXT_DOC_REFS.claude,
        ...(nested ? { note: 'Nested project scope: applies to its directory and below.' } : {}),
      }),
    );
    await claudeImports(ctx, path, 0, seen, stack);
  }
  await claudeRules(ctx, dir, stack);
  skillLayers(ctx, 'claude', dir, stack);
  stack.notes.push('User-level ~/.claude, CLAUDE.local.md, settings and auto-memory are not read.');
  return stack;
}

// --- Codex -------------------------------------------------------------------------

async function codexStack(ctx: ContextInputs, dir: RepoPath): Promise<Stack> {
  const stack: Stack = { layers: [], notes: [] };
  const agents = new Map<string, AgentNode>();
  for (const node of ctx.nodes('instruction')) {
    const path = pathOf(node);
    if (path && basename(path) === 'AGENTS.md') agents.set(dirname(path), node);
  }
  let total = 0;
  let capKnown = true;
  for (const d of ancestors(dir)) {
    const overridePath = (
      d === ROOT_DIR ? CODEX_OVERRIDE_FILENAME : `${d}/${CODEX_OVERRIDE_FILENAME}`
    ) as RepoPath;
    const agentsNode = agents.get(d);
    const candidates: { path: RepoPath; nodeId?: string; kind: 'override' | 'instruction' }[] = [];
    if (ctx.files.has(overridePath)) candidates.push({ path: overridePath, kind: 'override' });
    if (agentsNode) {
      candidates.push({
        path: pathOf(agentsNode) as RepoPath,
        nodeId: agentsNode.id,
        kind: 'instruction',
      });
    }
    let chosen = false;
    for (const c of candidates) {
      const base = {
        path: c.path,
        ...(c.nodeId ? { nodeId: c.nodeId } : {}),
        kind: c.kind,
        activation: 'directory' as const,
        docRef: CONTEXT_DOC_REFS.codexCap,
      };
      if (chosen) {
        stack.layers.push(
          layer({
            ...base,
            load: 'excluded',
            verified: true,
            note: `${CODEX_OVERRIDE_FILENAME} in this directory is used instead (at most one file per directory).`,
          }),
        );
        continue;
      }
      const bytes = await ctx.read(c.path);
      if (bytes === null) {
        // Exists but unreadable (e.g. over the source's size limit): included, size unknown.
        chosen = true;
        capKnown = false;
        stack.layers.push(
          layer({
            ...base,
            load: 'always',
            verified: false,
            note: 'Not read (size unknown); the project_doc_max_bytes cap is not evaluated from here down.',
          }),
        );
        continue;
      }
      if (bytes.length === 0) {
        stack.layers.push(
          layer({
            ...base,
            load: 'excluded',
            verified: true,
            bytes: 0,
            note: 'Empty; Codex skips empty files.',
          }),
        );
        continue;
      }
      chosen = true;
      const before = total;
      total += bytes.length;
      if (!capKnown) {
        stack.layers.push(
          layer({
            ...base,
            load: 'always',
            verified: false,
            bytes: bytes.length,
            note: 'A file above was not read, so whether this one fits project_doc_max_bytes is unknown.',
          }),
        );
      } else if (total <= CODEX_PROJECT_DOC_MAX_BYTES) {
        stack.layers.push(layer({ ...base, load: 'always', verified: true, bytes: bytes.length }));
      } else if (before <= CODEX_PROJECT_DOC_MAX_BYTES) {
        stack.layers.push(
          layer({
            ...base,
            load: 'always',
            verified: false,
            bytes: bytes.length,
            note: `Crosses the default project_doc_max_bytes (${CODEX_PROJECT_DOC_MAX_BYTES}) at ${total} bytes; whether it is truncated or dropped is not documented.`,
          }),
        );
      } else {
        stack.layers.push(
          layer({
            ...base,
            load: 'excluded',
            verified: true,
            bytes: bytes.length,
            note: `Beyond the default project_doc_max_bytes (${CODEX_PROJECT_DOC_MAX_BYTES}); Codex stops adding files at the cap.`,
          }),
        );
      }
    }
  }
  skillLayers(ctx, 'codex', dir, stack);
  stack.notes.push(
    'Not modelled: a user-configured project_doc_max_bytes, project_doc_fallback_filenames, the global ~/.codex/AGENTS.md (~/.codex is not read).',
  );
  return stack;
}

// --- Cursor ------------------------------------------------------------------------

const RULE_MODE_ORDER = [
  'always-apply',
  'apply-to-specific-files',
  'apply-intelligently',
  'apply-manually',
] as const;
type RuleMode = (typeof RULE_MODE_ORDER)[number];

function ruleMode(node: AgentNode): RuleMode {
  const value = attr(node, 'activation');
  return (RULE_MODE_ORDER as readonly string[]).includes(value ?? '')
    ? (value as RuleMode)
    : 'apply-manually';
}

/** Rules whose glob-apply edges reach a file at or below `dir`. */
function globRulesUnder(ctx: ContextInputs, dir: RepoPath): Set<string> {
  const pathById = new Map<string, string>();
  for (const node of ctx.graph.nodes) {
    const path = pathOf(node);
    if (path) pathById.set(node.id, path);
  }
  const out = new Set<string>();
  for (const edge of ctx.graph.edges) {
    if (edge.relation !== 'applies-to' || edge.linkKind !== 'glob-apply') continue;
    const target = pathById.get(edge.target);
    if (target && isWithin(target as RepoPath, dir)) out.add(edge.source);
  }
  return out;
}

const RULE_NOTES: Record<RuleMode, string | undefined> = {
  'always-apply': undefined,
  'apply-to-specific-files':
    'Attaches when a file matching its globs is in context (matching against scanned paths only).',
  'apply-intelligently': 'The agent decides from the description whether to apply it.',
  'apply-manually': 'Only when mentioned explicitly.',
};

function cursorStack(ctx: ContextInputs, dir: RepoPath): Stack {
  const stack: Stack = { layers: [], notes: [] };
  const chain = new Set(ancestors(dir));
  const agents = ctx
    .nodes('instruction')
    .filter((n) => basename(pathOf(n) ?? ('' as RepoPath)) === 'AGENTS.md')
    .filter((n) => chain.has(dirname(pathOf(n) as RepoPath)))
    .sort((a, b) => ancestors(scopeOf(a)).length - ancestors(scopeOf(b)).length);
  for (const node of agents) {
    stack.layers.push(
      layer({
        path: pathOf(node) as RepoPath,
        nodeId: node.id,
        kind: 'instruction',
        activation: 'directory',
        load: 'always',
        verified: true,
        docRef: CONTEXT_DOC_REFS.cursor,
        ...(scopeOf(node) !== ROOT_DIR
          ? { note: 'Nested AGENTS.md combines with its parents; the more specific file wins.' }
          : {}),
      }),
    );
  }
  const globbed = globRulesUnder(ctx, dir);
  const rules = ctx
    .nodes('rule')
    .filter((n) => attr(n, 'root') === '.cursor' && isWithin(dir, scopeOf(n)))
    .filter((n) => ruleMode(n) !== 'apply-to-specific-files' || globbed.has(n.id))
    .sort(
      (a, b) =>
        RULE_MODE_ORDER.indexOf(ruleMode(a)) - RULE_MODE_ORDER.indexOf(ruleMode(b)) ||
        compare(pathOf(a) ?? '', pathOf(b) ?? ''),
    );
  for (const node of rules) {
    const mode = ruleMode(node);
    const nested = scopeOf(node) !== ROOT_DIR;
    const note = nested
      ? 'Nested .cursor/rules support is not verified; scope shown as an attribute only.'
      : RULE_NOTES[mode];
    stack.layers.push(
      layer({
        path: pathOf(node) as RepoPath,
        nodeId: node.id,
        kind: 'rule',
        activation: mode,
        load: mode === 'always-apply' ? 'always' : 'conditional',
        verified: !nested,
        docRef: nested ? CONTEXT_DOC_REFS.cursorUnverified : CONTEXT_DOC_REFS.cursor,
        ...(note ? { note } : {}),
      }),
    );
  }
  skillLayers(ctx, 'cursor', dir, stack);
  stack.notes.push(
    'User-level ~/.cursor and Cursor runtime attach beyond scanned glob matches are not modelled.',
  );
  return stack;
}

// --- Skills (all clients) ------------------------------------------------------------

/** Skills a client discovers for `dir`, as on-demand layers (loaded by description). */
function skillLayers(ctx: ContextInputs, client: Client, dir: RepoPath, stack: Stack): void {
  for (const node of ctx.nodes('skill')) {
    const root = attr(node, 'root') ?? '';
    if (!(SKILL_ROOT_CLIENTS[root] ?? []).includes(client)) continue;
    const scope = scopeOf(node);
    if (!isWithin(dir, scope)) continue;
    const nested = scope !== ROOT_DIR;
    // Nested scoping is documented for `.cursor/skills` only.
    const verified = !nested || (client === 'cursor' && root === '.cursor');
    const docRef =
      root === '.agents'
        ? CONTEXT_DOC_REFS.shared
        : client === 'cursor'
          ? CONTEXT_DOC_REFS.cursor
          : client === 'claude'
            ? CONTEXT_DOC_REFS.claude
            : CONTEXT_DOC_REFS.codex;
    stack.layers.push(
      layer({
        path: pathOf(node) as RepoPath,
        nodeId: node.id,
        kind: 'skill',
        activation: 'on-demand',
        load: 'conditional',
        verified,
        docRef,
        note: verified
          ? 'Discovered skill; its body loads on demand (activation by description is not modelled).'
          : `Nested ${root}/skills scoping is not verified for ${client}.`,
      }),
    );
  }
}

// --- Entry points --------------------------------------------------------------------

const ORDER: Record<Client, { verified: boolean; docRef: string; note: string }> = {
  claude: {
    verified: false,
    docRef: CONTEXT_DOC_REFS.claude,
    note: 'CLAUDE.md files listed root → directory, each followed by its @imports, then .claude/rules and skills; the relative precedence is not stated in docs/supported-formats.md.',
  },
  codex: {
    verified: true,
    docRef: CONTEXT_DOC_REFS.codexCap,
    note: 'Project docs root → directory, at most one per directory (override first), until project_doc_max_bytes; skills are on demand.',
  },
  cursor: {
    verified: false,
    docRef: CONTEXT_DOC_REFS.cursor,
    note: 'AGENTS.md root → directory (the more specific file wins, verified); rules by activation mode and path and skills after them — their order relative to AGENTS.md is not documented.',
  },
};

export interface ContextStackOptions {
  client: Client;
  /** Repo-relative directory (`.` = root). */
  dir: RepoPath;
}

/** Shared per-scan inputs; reuse across many `effectiveContext` calls on one graph. */
export async function contextInputs(graph: AgentGraph, source: FileSource): Promise<ContextInputs> {
  return new ContextInputs(graph, source, await source.list());
}

/** The ordered effective stack for one client in one directory. */
export async function effectiveContext(
  inputs: ContextInputs,
  options: ContextStackOptions,
): Promise<ContextResponse> {
  const { client, dir } = options;
  const stack =
    client === 'claude'
      ? await claudeStack(inputs, dir)
      : client === 'codex'
        ? await codexStack(inputs, dir)
        : cursorStack(inputs, dir);
  return ContextResponseSchema.parse({
    schemaVersion: ANALYSIS_SCHEMA_VERSION,
    client,
    dir,
    layers: stack.layers.slice(0, MAX_LIST_ENTRIES),
    order: ORDER[client],
    notes: [...new Set(stack.notes.map(clampNote))].slice(0, 100),
  } satisfies ContextResponse);
}

/**
 * Directories whose stacks can differ: the root plus every instruction, rule or skill scope and
 * every Codex override directory. Sorted, capped at MAX_STACK_DIRS.
 */
export function contextDirs(inputs: ContextInputs): RepoPath[] {
  const dirs = new Set<RepoPath>([ROOT_DIR]);
  for (const node of inputs.graph.nodes) {
    if (node.kind === 'instruction') {
      const path = pathOf(node);
      if (path) dirs.add(basename(path) === 'AGENTS.md' ? dirname(path) : scopeOf(node));
    } else if (node.kind === 'rule' || node.kind === 'skill') {
      dirs.add(scopeOf(node));
    }
  }
  for (const path of inputs.files) {
    if (basename(path as RepoPath) === CODEX_OVERRIDE_FILENAME) dirs.add(dirname(path as RepoPath));
  }
  return [...dirs].sort(compare).slice(0, MAX_STACK_DIRS);
}

/**
 * Packet stacks: per client and directory, the graph nodes loaded unconditionally (`load:
 * 'always'`), in stack order. Conditional layers (glob / description / manual rules, skills) and
 * non-node files are left out, so `same-stack` pairs only join what a client sees together.
 */
export async function packetStacks(graph: AgentGraph, source: FileSource): Promise<ContextStack[]> {
  const inputs = await contextInputs(graph, source);
  const out: ContextStack[] = [];
  for (const dir of contextDirs(inputs)) {
    for (const client of CLIENTS) {
      const { layers } = await effectiveContext(inputs, { client, dir });
      const nodeIds = [
        ...new Set(
          layers.filter((l) => l.load === 'always' && l.nodeId).map((l) => l.nodeId as string),
        ),
      ].slice(0, MAX_PARTS);
      if (nodeIds.length > 0) out.push({ client, dir, nodeIds });
    }
  }
  return out;
}
