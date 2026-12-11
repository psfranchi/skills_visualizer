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
  isMcpConfigPath,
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
import { limitPatterns, matchDiscoveredPaths } from '../scanner/glob-match';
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
  MAX_ID_CHARS,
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
/** Per-stack import budgets: distinct files read, bytes parsed, `@` references handled. */
export const MAX_IMPORT_FILES = 64;
export const MAX_IMPORT_BYTES = 1024 * 1024;
export const MAX_IMPORT_REFS = 2000;
/** Per-stack glob work bound for Cursor rules (path tests). */
export const MAX_GLOB_TESTS = 200_000;
/** Import targets expanded for further `@imports` (Markdown only; never MCP configs). */
const EXPANDABLE = /\.(?:md|markdown)$/i;
/** Longest repo path a response carries (`RepoPathStringSchema`). */
const MAX_PATH_CHARS = 4096;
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
  readonly sortedFiles: RepoPath[];
  /** Paths named by scanner/source diagnostics (e.g. skipped as too large, unreadable). */
  readonly diagnosedPaths: Set<string>;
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
    this.sortedFiles = [...files].sort(compare);
    this.diagnosedPaths = new Set(
      graph.diagnostics.flatMap((d) => (d.path === undefined ? [] : [d.path])),
    );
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

  /** On disk per the listing or a diagnostic (an oversized file is not listed but diagnosed). */
  exists(path: RepoPath): boolean {
    return this.files.has(path) || this.diagnosedPaths.has(path);
  }

  /** Listed size without reading (null when the source cannot tell); never for secret paths. */
  async size(path: RepoPath): Promise<number | null> {
    if (isSecretBearingPath(path)) return null;
    return (await this.source.size?.(path)) ?? null;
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

function inScope(scope: RepoPath, child: string): RepoPath {
  return (scope === ROOT_DIR ? child : `${scope}/${child}`) as RepoPath;
}

/** `@path` imports in reading order (prose only, not code), resolved against the importing file. */
function importTargets(
  path: RepoPath,
  text: string,
  limit: number,
): { targets: (RepoPath | null)[]; cut: boolean } {
  const doc = parseMarkdown(text);
  const ctx = referenceContext({ path, text, bom: false, contentHash: '' }, 'claude', path);
  const edges = mentionEdges(doc, ctx);
  // Cap before resolving: only the references the walk may still handle are resolved.
  const kept = edges.slice(0, Math.max(0, limit));
  return {
    targets: kept.map((edge) =>
      edge.target.kind === 'path' ? resolveRepoPath(dirname(path), edge.target.raw) : null,
    ),
    cut: kept.length < edges.length,
  };
}

/** One stack's import walk: listed layers, shallowest expansion per file, and budgets. */
interface ImportWalk {
  /** Paths already shown as layers (instructions of this stack are pre-seeded). */
  listed: Set<string>;
  /** Shallowest depth each file was expanded at. */
  expanded: Map<string, number>;
  files: number;
  bytes: number;
  refs: number;
  exhausted: boolean;
}

const IMPORT_NOTE =
  '@import loading (expansion, path base, depth) is not stated in docs/supported-formats.md; resolved relative to the importing file.';

function budgetHit(walk: ImportWalk, stack: Stack): void {
  if (!walk.exhausted) {
    walk.exhausted = true;
    stack.notes.push(
      `The @import walk hit its work budget (${MAX_IMPORT_FILES} files, ${MAX_IMPORT_BYTES} bytes, ${MAX_IMPORT_REFS} references); further expansion was skipped, so imports named only in unread files are not listed.`,
    );
  }
}

type ImportRead = { text: string } | 'budget' | 'unreadable';

/**
 * Reads `path` for expansion, charging the walk's file and byte budgets **before** reading: the
 * listed size is checked against the remaining byte budget (sources without sizes fall back to
 * checking after the read, bounded by their own per-file limit).
 */
async function readForImport(
  ctx: ContextInputs,
  path: RepoPath,
  walk: ImportWalk,
  stack: Stack,
): Promise<ImportRead> {
  const size = await ctx.size(path);
  if (
    walk.files >= MAX_IMPORT_FILES ||
    walk.bytes >= MAX_IMPORT_BYTES ||
    (size !== null && walk.bytes + size > MAX_IMPORT_BYTES)
  ) {
    budgetHit(walk, stack);
    return 'budget';
  }
  walk.files++;
  const bytes = await ctx.read(path);
  if (!bytes) return 'unreadable';
  walk.bytes += bytes.length;
  if (walk.bytes > MAX_IMPORT_BYTES) {
    budgetHit(walk, stack);
    return 'budget';
  }
  const decoded = decodeUtf8Strict(bytes);
  return decoded.ok ? { text: decoded.text } : 'unreadable';
}

async function claudeImports(
  ctx: ContextInputs,
  from: RepoPath,
  depth: number,
  walk: ImportWalk,
  stack: Stack,
): Promise<void> {
  const previous = walk.expanded.get(from);
  if (previous !== undefined && previous <= depth) return;
  walk.expanded.set(from, depth);
  const read = await readForImport(ctx, from, walk, stack);
  if (read === 'budget') return;
  if (read === 'unreadable') {
    const own = stack.layers.find((l) => l.kind === 'import' && l.path === from);
    if (own) own.note = `${IMPORT_NOTE} Could not be read as UTF-8 text; not expanded.`;
    return;
  }
  let unresolved = 0;
  let secret = 0;
  const { targets, cut } = importTargets(from, read.text, MAX_IMPORT_REFS - walk.refs);
  walk.refs += targets.length;
  if (cut) budgetHit(walk, stack);
  for (const target of targets) {
    if (target === null || !ctx.files.has(target)) {
      unresolved++;
      continue;
    }
    if (isSecretBearingPath(target)) {
      secret++;
      continue;
    }
    const expandable = EXPANDABLE.test(target) && !isMcpConfigPath(target);
    if (!walk.listed.has(target)) {
      walk.listed.add(target);
      const node = ctx.byPath.get(target);
      stack.layers.push(
        layer({
          path: target,
          ...(node && node.id.length <= MAX_ID_CHARS ? { nodeId: node.id } : {}),
          kind: 'import',
          activation: 'import',
          load: 'always',
          verified: false,
          docRef: CONTEXT_DOC_REFS.claude,
          importedFrom: from,
          note: expandable
            ? IMPORT_NOTE
            : `${IMPORT_NOTE} Not Markdown: listed, never read or expanded.`,
        }),
      );
    }
    if (!expandable) continue;
    if (depth + 1 >= MAX_IMPORT_DEPTH) {
      stack.notes.push(
        `Imports more than ${MAX_IMPORT_DEPTH} hops from a CLAUDE.md are not followed (depth limit unverified).`,
      );
      continue;
    }
    await claudeImports(ctx, target, depth + 1, walk, stack);
  }
  if (unresolved > 0) {
    stack.notes.push(
      `${from}: ${unresolved} @reference(s) do not resolve to a scanned file inside the repo; not listed.`,
    );
  }
  if (secret > 0) {
    stack.notes.push(
      `${from}: ${secret} @import(s) name a secret-bearing file; never read or listed.`,
    );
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
  const instructions = claudeInstructions(ctx, dir);
  const walk: ImportWalk = {
    listed: new Set(instructions.map((n) => pathOf(n) as string)),
    expanded: new Map(),
    files: 0,
    bytes: 0,
    refs: 0,
    exhausted: false,
  };
  for (const node of instructions) {
    const path = pathOf(node) as RepoPath;
    const scope = scopeOf(node);
    const plain = inScope(scope, 'CLAUDE.md');
    const dotted = inScope(scope, '.claude/CLAUDE.md');
    // docs/supported-formats.md: "project root CLAUDE.md or .claude/CLAUDE.md (and nested project scopes)".
    const documented = path === plain || path === dotted;
    // Diagnosed (oversized / unreadable) siblings count: they exist even when not listed or parsed.
    const both = ctx.exists(plain) && ctx.exists(dotted);
    const note = !documented
      ? 'Not a documented CLAUDE.md location (only <scope>/CLAUDE.md or <scope>/.claude/CLAUDE.md are); whether it loads is not verified.'
      : both
        ? 'Both CLAUDE.md and .claude/CLAUDE.md exist for this scope; the docs say one or the other, so whether both load is not verified.'
        : scope !== ROOT_DIR
          ? 'Nested project scope: applies to its directory and below.'
          : undefined;
    stack.layers.push(
      layer({
        path,
        ...(node.id.length <= MAX_ID_CHARS ? { nodeId: node.id } : {}),
        kind: 'instruction',
        activation: 'directory',
        load: 'always',
        verified: documented && !both,
        docRef: CONTEXT_DOC_REFS.claude,
        ...(note ? { note } : {}),
      }),
    );
    await claudeImports(ctx, path, 0, walk, stack);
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
  const cap = CODEX_PROJECT_DOC_MAX_BYTES;
  /** Sum of the known sizes added so far; once ≥ cap, nothing more is added (verified). */
  let total = 0;
  /** A chosen file above could not be read, so `total` may be too low. */
  let unknown = false;
  for (const d of ancestors(dir)) {
    const overridePath = inScope(d, CODEX_OVERRIDE_FILENAME);
    const agentsPath = inScope(d, 'AGENTS.md');
    const agentsNode = agents.get(d);
    const candidates: { path: RepoPath; nodeId?: string; kind: 'override' | 'instruction' }[] = [];
    if (ctx.exists(overridePath)) candidates.push({ path: overridePath, kind: 'override' });
    if (agentsNode || ctx.exists(agentsPath)) {
      candidates.push({
        path: agentsPath,
        ...(agentsNode && agentsNode.id.length <= MAX_ID_CHARS ? { nodeId: agentsNode.id } : {}),
        kind: 'instruction',
      });
    }
    /** `known`: a non-empty file was chosen here; `unknown`: an unreadable one was. */
    let chosen: 'none' | 'known' | 'unknown' = 'none';
    for (const c of candidates) {
      const base = {
        path: c.path,
        ...(c.nodeId ? { nodeId: c.nodeId } : {}),
        kind: c.kind,
        activation: 'directory' as const,
        docRef: CONTEXT_DOC_REFS.codexCap,
      };
      if (total >= cap) {
        stack.layers.push(
          layer({
            ...base,
            load: 'excluded',
            verified: true,
            note: `The chain above already reaches the default project_doc_max_bytes (${cap}); Codex stops adding files at the cap.`,
          }),
        );
        continue;
      }
      if (chosen === 'known') {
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
      if (chosen === 'unknown') {
        stack.layers.push(
          layer({
            ...base,
            load: 'excluded',
            verified: false,
            note: 'The file before it in this directory could not be read; if that one is empty, this one is used instead. Unknown.',
          }),
        );
        continue;
      }
      const raw = await ctx.read(c.path);
      // Invalid UTF-8 counts as not read (as in H1): size not counted, cap unknown below.
      const bytes = raw && (raw.length === 0 || decodeUtf8Strict(raw).ok) ? raw : null;
      if (bytes === null) {
        chosen = 'unknown';
        unknown = true;
        stack.layers.push(
          layer({
            ...base,
            load: 'always',
            verified: false,
            note: 'Exists but was not read as UTF-8 text (e.g. over the size limit, unreadable, or invalid UTF-8); its size is not counted, so the cap is not evaluated below it.',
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
      chosen = 'known';
      const before = total;
      total += bytes.length;
      if (unknown) {
        stack.layers.push(
          layer({
            ...base,
            load: 'always',
            verified: false,
            bytes: bytes.length,
            note: 'A file above was not read, so whether this one fits project_doc_max_bytes is unknown.',
          }),
        );
      } else if (total <= cap) {
        stack.layers.push(layer({ ...base, load: 'always', verified: true, bytes: bytes.length }));
      } else {
        stack.layers.push(
          layer({
            ...base,
            load: 'always',
            verified: false,
            bytes: bytes.length,
            note: `Crosses the default project_doc_max_bytes (${cap}) from ${before} to ${total} bytes; whether it is truncated or dropped is not documented.`,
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

type GlobResult = 'match' | 'none' | 'incomplete';

/**
 * Whether a rule's globs match a scanned file at or below `dir`. Matched here against the full
 * listing (not the graph's capped glob edges), within a shared work budget.
 */
function globMatchUnder(
  node: AgentNode,
  under: readonly RepoPath[],
  budget: { tests: number },
): GlobResult {
  const raw = node.attributes.globs;
  const globs = Array.isArray(raw) ? raw.filter((g): g is string => typeof g === 'string') : [];
  const { patterns, skippedTooLong, cappedCount } = limitPatterns(globs);
  for (const pattern of patterns) {
    if (budget.tests + under.length > MAX_GLOB_TESTS) return 'incomplete';
    budget.tests += under.length;
    if (matchDiscoveredPaths(pattern, under, 1).matches.length > 0) return 'match';
  }
  return skippedTooLong > 0 || cappedCount ? 'incomplete' : 'none';
}

/** Activation fields set on a rule; more than one makes the mode ambiguous (precedence undocumented). */
function ruleFields(node: AgentNode): string[] {
  const fields: string[] = [];
  if (node.attributes.alwaysApply === true) fields.push('alwaysApply');
  const globs = node.attributes.globs;
  if (Array.isArray(globs) && globs.length > 0) fields.push('globs');
  if (
    typeof node.attributes.description === 'string' &&
    node.attributes.description.trim() !== ''
  ) {
    fields.push('description');
  }
  return fields;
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
        ...(node.id.length <= MAX_ID_CHARS ? { nodeId: node.id } : {}),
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
  const under = ctx.sortedFiles.filter((p) => isWithin(p, dir));
  const budget = { tests: 0 };
  const globs = new Map<string, GlobResult>();
  const rules = ctx
    .nodes('rule')
    .filter((n) => attr(n, 'root') === '.cursor' && isWithin(dir, scopeOf(n)))
    .filter((n) => {
      if (ruleMode(n) !== 'apply-to-specific-files') return true;
      const result = globMatchUnder(n, under, budget);
      globs.set(n.id, result);
      // An ambiguous rule (globs + description) is kept even without a match: under the other
      // reading (description) it could still apply, so it is listed unverified, not dropped.
      return result !== 'none' || ruleFields(n).length > 1;
    })
    .sort(
      (a, b) =>
        RULE_MODE_ORDER.indexOf(ruleMode(a)) - RULE_MODE_ORDER.indexOf(ruleMode(b)) ||
        compare(pathOf(a) ?? '', pathOf(b) ?? ''),
    );
  for (const node of rules) {
    const mode = ruleMode(node);
    const nested = scopeOf(node) !== ROOT_DIR;
    const fields = ruleFields(node);
    const incomplete = globs.get(node.id) === 'incomplete';
    const problems = [
      ...(nested
        ? ['Nested .cursor/rules support is not verified; scope shown as an attribute only.']
        : []),
      ...(fields.length > 1
        ? [
            `Several activation fields are set (${fields.join(', ')}); their precedence is not documented, shown as ${mode} as the scanner reads it.`,
          ]
        : []),
      ...(incomplete
        ? ['Whether its globs match a file here was not determined (work or pattern limit).']
        : []),
      ...(globs.get(node.id) === 'none' ? ['Its globs match no scanned file here.'] : []),
    ];
    const note = problems.length > 0 ? problems.join(' ') : RULE_NOTES[mode];
    stack.layers.push(
      layer({
        path: pathOf(node) as RepoPath,
        ...(node.id.length <= MAX_ID_CHARS ? { nodeId: node.id } : {}),
        kind: 'rule',
        activation: mode,
        load: mode === 'always-apply' ? 'always' : 'conditional',
        verified: problems.length === 0,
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
    // Discovery is documented per root; nested scoping for `.cursor/skills` only. When and whether
    // a skill's body loads, and precedence among skills, are not documented: `verified` stays false.
    const discoveryVerified = !nested || (client === 'cursor' && root === '.cursor');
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
        ...(node.id.length <= MAX_ID_CHARS ? { nodeId: node.id } : {}),
        kind: 'skill',
        activation: 'on-demand',
        load: 'conditional',
        verified: false,
        discoveryVerified,
        docRef,
        note: discoveryVerified
          ? 'Discovery at this root is documented; when its body loads (activation) and precedence among skills are not.'
          : `Nested ${root}/skills scoping is not verified for ${client}; activation and precedence are not documented either.`,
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
    note: 'Order verified for project docs only: root → directory, at most one per directory (override first), until project_doc_max_bytes. Skills follow; their activation and relative order are not documented.',
  },
  cursor: {
    verified: false,
    docRef: CONTEXT_DOC_REFS.cursor,
    note: 'AGENTS.md root → directory (the more specific file wins, verified); rules by activation mode and path and skills after them — their order relative to AGENTS.md is not documented.',
  },
};

/** Whether the layer order of a client's stack is documented (shown with packet stacks). */
export function stackOrderVerified(client: Client): boolean {
  return ORDER[client].verified;
}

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
    layers: stack.layers.filter((l) => l.path.length <= MAX_PATH_CHARS).slice(0, MAX_LIST_ENTRIES),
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
 * 'always'`) **and verified**, in stack order. Conditional layers (glob / description / manual
 * rules, skills), unverified layers (imports, nested rules, cap-crossing files, ambiguous rules)
 * and non-node files are left out, so `same-stack` only joins what a client is documented to load
 * together.
 */
export async function packetStacks(graph: AgentGraph, source: FileSource): Promise<ContextStack[]> {
  const inputs = await contextInputs(graph, source);
  const out: ContextStack[] = [];
  for (const dir of contextDirs(inputs)) {
    for (const client of CLIENTS) {
      const { layers } = await effectiveContext(inputs, { client, dir });
      const nodeIds = [
        ...new Set(
          layers
            .filter((l) => l.load === 'always' && l.verified && l.nodeId)
            .map((l) => l.nodeId as string),
        ),
      ].slice(0, MAX_PARTS);
      if (nodeIds.length > 0) {
        out.push({ client, dir, orderVerified: stackOrderVerified(client), nodeIds });
      }
    }
  }
  return out;
}
