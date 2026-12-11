import {
  type AgentNode,
  basename,
  createSpanLocator,
  dirname,
  type GraphDiagnostic,
  isWithin,
  type RepoPath,
  ROOT_DIR,
  type Span,
} from '../core';
import { frontmatterKeyOffset, parseMarkdown } from './markdown';

/**
 * H1 deterministic conflict checks (zero model tokens). Pure: works on decoded file text only.
 * Thresholds and limits are documented in docs/supported-formats.md ("Conflict checks").
 */

/** One parsed config file with its decoded text. */
export interface TextEntry {
  node: AgentNode;
  path: RepoPath;
  /** Decoded text, BOM stripped (offsets index into this). */
  text: string;
  /** Raw file size in bytes. */
  bytes: number;
  contentHash: string;
}

/** A Codex `AGENTS.override.md` (not a graph node; only its size matters). */
export interface CodexOverride {
  path: RepoPath;
  bytes: number;
}

export interface ConflictOptions {
  codexOverrides?: readonly CodexOverride[];
  /**
   * `AGENTS.md` / `AGENTS.override.md` paths that exist but were not read (e.g. the source skipped
   * them as too large). Their size is unknown, so Codex cap results for their chains are incomplete.
   */
  codexUnread?: readonly RepoPath[];
  /** Test hook: called once per pair visited by a pairwise check. */
  onPairVisit?: (check: string) => void;
}

/** Word 5-gram shingles; near-duplicate when Jaccard ≥ this. */
export const SHINGLE_SIZE = 5;
export const NEAR_DUPLICATE_JACCARD = 0.6;
/** Files with fewer shingles than this are too short to compare. */
export const MIN_SHINGLES = 10;

/** Skill descriptions: token-set Jaccard (stopwords removed) ≥ this is ambiguous activation. */
export const SKILL_DESCRIPTION_JACCARD = 0.6;
export const MIN_DESCRIPTION_TOKENS = 3;

/** Always-apply rule vs AGENTS.md: normalized lines of at least this many characters… */
export const MIN_SHARED_LINE_CHARS = 40;
/** …shared at least this many times. */
export const MIN_SHARED_LINES = 2;

/** Codex `project_doc_max_bytes` default (combined AGENTS.md chain, root → cwd). */
export const CODEX_PROJECT_DOC_MAX_BYTES = 32 * 1024;
export const CODEX_OVERRIDE_FILENAME = 'AGENTS.override.md';

/** Work bounds (deterministic: pairs are visited in sorted path order). */
export const MAX_PAIRS_PER_CHECK = 10_000;
export const MAX_DIAGNOSTICS_PER_CODE = 100;
/** Files larger than this are skipped by text comparisons (exact duplicates still use hashes). */
export const MAX_TEXT_COMPARE_BYTES = 32 * 1024;

/** Clients that load skills from each discovery root (per docs/supported-formats.md). */
export const SKILL_ROOT_CLIENTS: Readonly<Record<string, readonly string[]>> = {
  '.cursor': ['cursor'],
  '.agents': ['cursor', 'codex'],
  '.claude': ['claude'],
  '.codex': ['codex'],
};

const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu;

const STOPWORDS = new Set(
  (
    'a an and are as at be by for from in into is it its of on or that the this to use used ' +
    'using when with your you'
  ).split(' '),
);

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function token(word: string): string {
  return word.normalize('NFC').toLowerCase();
}

function isAlwaysApplyRule(node: AgentNode): boolean {
  return node.kind === 'rule' && node.attributes.alwaysApply === true;
}

function isInstructionLike(node: AgentNode): boolean {
  return node.kind === 'instruction' || isAlwaysApplyRule(node);
}

function isAgentsMd(entry: TextEntry): boolean {
  return entry.node.kind === 'instruction' && basename(entry.path) === 'AGENTS.md';
}

/** True when the file is small enough for text comparison; records it on `out` otherwise. */
function comparable(entry: TextEntry, out: Collector): boolean {
  if (entry.bytes <= MAX_TEXT_COMPARE_BYTES) return true;
  out.skipForSize(entry.path);
  return false;
}

/** Frontmatter range from the Markdown parser (same rules as the adapters), if any. */
function frontmatterRange(text: string): { start: number; end: number } | undefined {
  if (!text.startsWith('---')) return undefined;
  const fm = parseMarkdown(text).frontmatter;
  return fm.status === 'none' ? undefined : fm.range;
}

/** Offset where the body starts (after frontmatter, if any). */
export function bodyStart(text: string): number {
  return frontmatterRange(text)?.end ?? 0;
}

type Word = { word: string; offset: number };

function words(text: string, from: number): Word[] {
  const out: Word[] = [];
  for (const match of text.slice(from).matchAll(WORD)) {
    out.push({ word: token(match[0]), offset: from + (match.index ?? 0) });
  }
  return out;
}

/** Shingle → offset of its first occurrence. */
function shingles(text: string): Map<string, number> {
  const list = words(text, bodyStart(text));
  const out = new Map<string, number>();
  for (let i = 0; i + SHINGLE_SIZE <= list.length; i++) {
    const key = list
      .slice(i, i + SHINGLE_SIZE)
      .map((w) => w.word)
      .join(' ');
    if (!out.has(key)) out.set(key, list[i]?.offset ?? 0);
  }
  return out;
}

export function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let shared = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of small) if (large.has(item)) shared++;
  return shared / (a.size + b.size - shared);
}

function keySet(map: ReadonlyMap<string, number>): Set<string> {
  return new Set(map.keys());
}

/** Body word 5-gram shingles (same normalization as the near-duplicate check). */
export function shingleSet(text: string): Set<string> {
  return keySet(shingles(text));
}

function percent(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function at(entry: TextEntry, offset: number): Span {
  return createSpanLocator(entry.text)(offset);
}

function diagnostic(
  entry: TextEntry,
  code: string,
  message: string,
  severity: GraphDiagnostic['severity'],
  offset?: number,
  relatedPath?: string,
): GraphDiagnostic {
  return {
    code,
    message,
    severity,
    path: entry.path,
    nodeId: entry.node.id,
    ...(offset === undefined ? {} : { span: at(entry, offset) }),
    ...(relatedPath === undefined ? {} : { relatedPath }),
  };
}

/**
 * Collects diagnostics under the per-code cap and the per-check pair budget, and reports what was
 * cut in `conflict-checks-capped` summaries.
 */
class Collector {
  readonly diagnostics: GraphDiagnostic[] = [];
  private readonly emitted = new Map<string, number>();
  private readonly suppressed = new Map<string, number>();
  private readonly pairCaps: { check: string; total: number }[] = [];
  private readonly oversized = new Set<string>();

  constructor(private readonly onPairVisit?: (check: string) => void) {}

  skipForSize(path: string): void {
    this.oversized.add(path);
  }

  add(d: GraphDiagnostic): void {
    const count = this.emitted.get(d.code) ?? 0;
    if (count >= MAX_DIAGNOSTICS_PER_CODE) {
      this.suppressed.set(d.code, (this.suppressed.get(d.code) ?? 0) + 1);
      return;
    }
    this.emitted.set(d.code, count + 1);
    this.diagnostics.push(d);
  }

  /**
   * Pair budget for one check. Call `next()` for every pair visited (before any skip test); it is
   * false once MAX_PAIRS_PER_CHECK pairs were visited, so enumeration stays bounded.
   */
  pairs(check: string, total: number): { next(): boolean } {
    let visited = 0;
    let recorded = false;
    return {
      next: () => {
        if (visited < MAX_PAIRS_PER_CHECK) {
          visited++;
          this.onPairVisit?.(check);
          return true;
        }
        if (!recorded) {
          recorded = true;
          this.pairCaps.push({ check, total });
        }
        return false;
      },
    };
  }

  finish(): GraphDiagnostic[] {
    const out = this.diagnostics;
    for (const { check, total } of this.pairCaps) {
      out.push({
        code: 'conflict-checks-capped',
        message: `${check}: visited the first ${MAX_PAIRS_PER_CHECK} of ${total} candidate pairs (sorted by path); later pairs were not checked.`,
        severity: 'info',
      });
    }
    if (this.oversized.size > 0) {
      out.push({
        code: 'conflict-checks-capped',
        message: `Text comparison skipped ${this.oversized.size} file(s) over ${MAX_TEXT_COMPARE_BYTES} bytes (near duplicates, rule lines); byte-identical copies are still found by hash.`,
        severity: 'info',
      });
    }
    for (const [code, count] of [...this.suppressed].sort(([a], [b]) => compare(a, b))) {
      out.push({
        code: 'conflict-checks-capped',
        message: `${code}: showing the first ${MAX_DIAGNOSTICS_PER_CODE} diagnostics; ${count} more were suppressed.`,
        severity: 'info',
      });
    }
    return out;
  }
}

function pairCount(n: number): number {
  return (n * (n - 1)) / 2;
}

/** Exact (`duplicate-instruction`) and 5-gram near duplicates (`near-duplicate-instruction`). */
function duplicateInstructions(entries: readonly TextEntry[], out: Collector): Set<string> {
  const pairs = new Set<string>();
  const items = entries.filter((e) => isInstructionLike(e.node));
  const firstByHash = new Map<string, TextEntry>();
  const exact = new Set<string>();
  for (const entry of items) {
    const original = firstByHash.get(entry.contentHash);
    if (!original) {
      firstByHash.set(entry.contentHash, entry);
      continue;
    }
    exact.add(entry.path);
    pairs.add(`${original.path}\u0000${entry.path}`);
    out.add(
      diagnostic(
        entry,
        'duplicate-instruction',
        `Byte-identical to ${original.path}; the same instructions are kept twice and can drift.`,
        'warning',
        undefined,
        original.path,
      ),
    );
  }

  const shingled = items
    .filter((e) => !exact.has(e.path) && comparable(e, out))
    .map((entry) => ({ entry, map: shingles(entry.text) }))
    .filter((s) => s.map.size >= MIN_SHINGLES)
    .map((s) => ({ ...s, set: keySet(s.map) }));
  const budget = out.pairs('near-duplicate-instruction', pairCount(shingled.length));
  for (let i = 0; i < shingled.length; i++) {
    for (let j = i + 1; j < shingled.length; j++) {
      if (!budget.next()) return pairs;
      const a = shingled[i];
      const b = shingled[j];
      if (!a || !b || a.entry.contentHash === b.entry.contentHash) continue;
      const score = jaccard(a.set, b.set);
      if (score < NEAR_DUPLICATE_JACCARD) continue;
      pairs.add(`${a.entry.path}\u0000${b.entry.path}`);
      let first: number | undefined;
      for (const [key, offset] of b.map) {
        if (a.set.has(key) && (first === undefined || offset < first)) first = offset;
      }
      out.add(
        diagnostic(
          b.entry,
          'near-duplicate-instruction',
          `${percent(score)} similar to ${a.entry.path} (${SHINGLE_SIZE}-word shingle Jaccard ${score.toFixed(2)} ≥ ${NEAR_DUPLICATE_JACCARD}).`,
          'warning',
          first,
          a.entry.path,
        ),
      );
    }
  }
  return pairs;
}

/** Description words, lowercased, stopwords removed (same as the skill-description check). */
export function descriptionTokens(description: string): Set<string> {
  return new Set((description.match(WORD) ?? []).map(token).filter((w) => !STOPWORDS.has(w)));
}

function skillClients(node: AgentNode): readonly string[] {
  return SKILL_ROOT_CLIENTS[String(node.attributes.root ?? '')] ?? [];
}

function skillScope(node: AgentNode): RepoPath {
  return String(node.attributes.scope ?? ROOT_DIR) as RepoPath;
}

function scopesOverlap(a: RepoPath, b: RepoPath): boolean {
  return isWithin(a, b) || isWithin(b, a);
}

function descriptionOffset(entry: TextEntry): number | undefined {
  const range = frontmatterRange(entry.text);
  return range ? frontmatterKeyOffset(entry.text, range, 'description') : undefined;
}

/**
 * `similar-skill-descriptions` (warning): skills one client loads together (shared client and
 * overlapping scopes) and may struggle to choose between. `similar-skill-descriptions-cross-client`
 * (info): same textual overlap, but no client loads both, so activation is not ambiguous.
 */
function similarSkillDescriptions(entries: readonly TextEntry[], out: Collector): void {
  const skills = entries
    .filter((e) => e.node.kind === 'skill' && typeof e.node.attributes.description === 'string')
    .map((entry) => ({
      entry,
      clients: skillClients(entry.node),
      scope: skillScope(entry.node),
      tokens: descriptionTokens(String(entry.node.attributes.description)),
    }))
    .filter((s) => s.tokens.size >= MIN_DESCRIPTION_TOKENS);
  const budget = out.pairs('similar-skill-descriptions', pairCount(skills.length));
  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      if (!budget.next()) return;
      const a = skills[i];
      const b = skills[j];
      // Same name is already reported as skill-shadowed.
      if (!a || !b || a.entry.node.name === b.entry.node.name) continue;
      const score = jaccard(a.tokens, b.tokens);
      if (score < SKILL_DESCRIPTION_JACCARD) continue;
      const shared = scopesOverlap(a.scope, b.scope)
        ? a.clients.filter((c) => b.clients.includes(c))
        : [];
      const why =
        a.clients.some((c) => b.clients.includes(c)) && shared.length === 0
          ? `their scopes do not overlap (${a.scope} vs ${b.scope})`
          : `${a.clients.join(', ') || 'unknown'} vs ${b.clients.join(', ') || 'unknown'}`;
      const overlap = `Description of skill "${b.entry.node.name}" overlaps skill "${a.entry.node.name}" (${a.entry.path}): token Jaccard ${score.toFixed(2)} ≥ ${SKILL_DESCRIPTION_JACCARD}`;
      out.add(
        shared.length > 0
          ? diagnostic(
              b.entry,
              'similar-skill-descriptions',
              `${overlap}; both load in ${shared.join(', ')}, so activation may be ambiguous.`,
              'warning',
              descriptionOffset(b.entry),
              a.entry.path,
            )
          : diagnostic(
              b.entry,
              'similar-skill-descriptions-cross-client',
              `${overlap}; textual overlap only — no client loads both (${why}).`,
              'info',
              descriptionOffset(b.entry),
              a.entry.path,
            ),
      );
    }
  }
}

function normalizeLine(line: string): string {
  return line
    .normalize('NFC')
    .trim()
    .replace(/^(?:[-*+>]|#{1,6}|\d+[.)])\s+/, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** Normalized long body lines → offset of the first occurrence. */
function longLines(text: string): Map<string, number> {
  const out = new Map<string, number>();
  let offset = bodyStart(text);
  for (const raw of text.slice(offset).split('\n')) {
    const line = normalizeLine(raw);
    if (line.length >= MIN_SHARED_LINE_CHARS && !out.has(line)) {
      out.set(line, offset + raw.length - raw.trimStart().length);
    }
    offset += raw.length + 1;
  }
  return out;
}

/**
 * `rule-duplicates-agents-md`: always-apply rule sharing lines with an AGENTS.md whose directory
 * overlaps the rule's scope (either contains the other). Reports textual overlap only.
 */
function rulesDuplicatingAgentsMd(
  entries: readonly TextEntry[],
  skipPairs: ReadonlySet<string>,
  out: Collector,
): void {
  const agents = entries
    .filter((e) => isAgentsMd(e) && comparable(e, out))
    .map((entry) => ({ entry, dir: dirname(entry.path), lines: longLines(entry.text) }));
  const rules = entries.filter((e) => isAlwaysApplyRule(e.node) && comparable(e, out));
  const budget = out.pairs('rule-duplicates-agents-md', rules.length * agents.length);
  for (const rule of rules) {
    const ruleLines = longLines(rule.text);
    const scope = String(rule.node.attributes.scope ?? ROOT_DIR) as RepoPath;
    for (const agent of agents) {
      if (!budget.next()) return;
      if (!scopesOverlap(scope, agent.dir)) continue;
      const [x, y] = [agent.entry.path, rule.path].sort(compare);
      if (skipPairs.has(`${x}\u0000${y}`)) continue;
      let shared = 0;
      let first: number | undefined;
      for (const [line, offset] of ruleLines) {
        if (!agent.lines.has(line)) continue;
        shared++;
        if (first === undefined || offset < first) first = offset;
      }
      if (shared < MIN_SHARED_LINES) continue;
      out.add(
        diagnostic(
          rule,
          'rule-duplicates-agents-md',
          `Always-apply rule shares ${shared} line(s) with ${agent.entry.path} (lines ≥ ${MIN_SHARED_LINE_CHARS} chars after normalizing); their scopes overlap, so the same text is kept twice and can drift.`,
          'warning',
          first,
          agent.entry.path,
        ),
      );
    }
  }
}

/**
 * `codex-project-doc-cap`: in each directory from the project root down to the working directory
 * Codex uses the first non-empty of `AGENTS.override.md`, `AGENTS.md` (at most one file per
 * directory) and stops adding files once the combined size reaches `project_doc_max_bytes`
 * (32 KiB by default). Flags the file whose chain first crosses the default cap.
 */
function codexProjectDocCap(
  entries: readonly TextEntry[],
  overrides: readonly CodexOverride[],
  unread: readonly RepoPath[],
  out: Collector,
): void {
  /** `unknown`: the file exists but was not read, so its size is not known. */
  type Doc = { path: RepoPath; bytes: number; entry?: TextEntry; unknown?: boolean };
  const byDir = new Map<RepoPath, Doc>();
  for (const entry of entries) {
    if (isAgentsMd(entry) && entry.bytes > 0) {
      byDir.set(dirname(entry.path), { path: entry.path, bytes: entry.bytes, entry });
    }
  }
  for (const override of [...overrides].sort((a, b) => compare(a.path, b.path))) {
    if (basename(override.path) !== CODEX_OVERRIDE_FILENAME || override.bytes === 0) continue;
    byDir.set(dirname(override.path), { path: override.path, bytes: override.bytes });
  }
  for (const path of [...unread].sort(compare)) {
    const name = basename(path);
    const current = byDir.get(dirname(path));
    const outranked = current && basename(current.path) === CODEX_OVERRIDE_FILENAME;
    if (name === CODEX_OVERRIDE_FILENAME || (name === 'AGENTS.md' && !outranked)) {
      byDir.set(dirname(path), { path, bytes: 0, unknown: true });
    }
  }
  for (const dir of [...byDir.keys()].sort(compare)) {
    const doc = byDir.get(dir);
    if (!doc) continue;
    const ancestors: Doc[] = [];
    for (let d = dir; d !== ROOT_DIR; ) {
      d = dirname(d);
      const ancestor = byDir.get(d);
      if (ancestor) ancestors.unshift(ancestor);
    }
    let before = 0;
    for (const a of ancestors) before += a.bytes;
    if (ancestors.some((a) => a.unknown)) continue; // reported once, on the unread ancestor
    if (doc.unknown) {
      if (before <= CODEX_PROJECT_DOC_MAX_BYTES) {
        out.add({
          code: 'codex-project-doc-cap-incomplete',
          message: `Codex project docs include ${doc.path}, which was not read (e.g. over the scanner's file size limit); its size is unknown, so the project_doc_max_bytes check for this directory and below is incomplete.`,
          severity: 'info',
          path: doc.path,
        });
      }
      continue;
    }
    const total = before + doc.bytes;
    if (total <= CODEX_PROJECT_DOC_MAX_BYTES || before > CODEX_PROJECT_DOC_MAX_BYTES) continue;
    const chain = ancestors.length > 0 ? ` (with ${ancestors.map((d) => d.path).join(', ')})` : '';
    const hasOverride = [...ancestors, doc].some(
      (d) => basename(d.path) === CODEX_OVERRIDE_FILENAME,
    );
    const note = hasOverride
      ? ` ${CODEX_OVERRIDE_FILENAME} replaces AGENTS.md in its directory.`
      : '';
    const message = `Codex project docs reach ${total} bytes here${chain}, over the default project_doc_max_bytes of ${CODEX_PROJECT_DOC_MAX_BYTES}; Codex stops adding instructions at the cap.${note}`;
    out.add(
      doc.entry
        ? diagnostic(doc.entry, 'codex-project-doc-cap', message, 'warning')
        : { code: 'codex-project-doc-cap', message, severity: 'warning', path: doc.path },
    );
  }
}

/** All H1 checks. Input order does not matter; output is sorted later by `buildGraph`. */
export function conflictDiagnostics(
  input: readonly TextEntry[],
  options: ConflictOptions = {},
): GraphDiagnostic[] {
  const entries = [...input].sort((a, b) => compare(a.path, b.path));
  const out = new Collector(options.onPairVisit);
  const duplicatePairs = duplicateInstructions(entries, out);
  similarSkillDescriptions(entries, out);
  rulesDuplicatingAgentsMd(entries, duplicatePairs, out);
  codexProjectDocCap(entries, options.codexOverrides ?? [], options.codexUnread ?? [], out);
  return out.finish();
}
