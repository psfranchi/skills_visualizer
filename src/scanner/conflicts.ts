import {
  type AgentNode,
  basename,
  createSpanLocator,
  dirname,
  type GraphDiagnostic,
  isWithin,
  type RepoPath,
  type Span,
} from '../core';

/**
 * H1 deterministic conflict checks (zero model tokens). Pure: works on decoded file text only.
 * Thresholds are documented in docs/supported-formats.md ("Conflict checks").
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

const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
const WORD = /[\p{L}\p{N}]+/gu;

const STOPWORDS = new Set(
  (
    'a an and are as at be by for from in into is it its of on or that the this to use used ' +
    'using when with your you'
  ).split(' '),
);

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isAlwaysApplyRule(node: AgentNode): boolean {
  return node.kind === 'rule' && node.attributes.alwaysApply === true;
}

function isInstructionLike(node: AgentNode): boolean {
  return node.kind === 'instruction' || isAlwaysApplyRule(node);
}

/** Offset where the body starts (after frontmatter, if any). */
function bodyStart(text: string): number {
  return FRONTMATTER.exec(text)?.[0].length ?? 0;
}

type Word = { word: string; offset: number };

function words(text: string, from: number): Word[] {
  const out: Word[] = [];
  for (const match of text.slice(from).matchAll(WORD)) {
    out.push({ word: match[0].toLowerCase(), offset: from + (match.index ?? 0) });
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
): GraphDiagnostic {
  return {
    code,
    message,
    severity,
    path: entry.path,
    nodeId: entry.node.id,
    ...(offset === undefined ? {} : { span: at(entry, offset) }),
  };
}

/** Exact (`duplicate-instruction`) and 5-gram near duplicates (`near-duplicate-instruction`). */
function duplicateInstructions(entries: readonly TextEntry[]): {
  diagnostics: GraphDiagnostic[];
  pairs: Set<string>;
} {
  const diagnostics: GraphDiagnostic[] = [];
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
    diagnostics.push(
      diagnostic(
        entry,
        'duplicate-instruction',
        `Byte-identical to ${original.path}; the same instructions are kept twice and can drift.`,
        'warning',
      ),
    );
  }

  const shingled = items
    .filter((e) => !exact.has(e.path))
    .map((entry) => ({ entry, map: shingles(entry.text) }))
    .filter((s) => s.map.size >= MIN_SHINGLES)
    .map((s) => ({ ...s, set: keySet(s.map) }));
  for (let i = 0; i < shingled.length; i++) {
    for (let j = i + 1; j < shingled.length; j++) {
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
      diagnostics.push(
        diagnostic(
          b.entry,
          'near-duplicate-instruction',
          `${percent(score)} similar to ${a.entry.path} (${SHINGLE_SIZE}-word shingle Jaccard ${score.toFixed(2)} ≥ ${NEAR_DUPLICATE_JACCARD}).`,
          'warning',
          first,
        ),
      );
    }
  }
  return { diagnostics, pairs };
}

function descriptionTokens(description: string): Set<string> {
  return new Set((description.toLowerCase().match(WORD) ?? []).filter((w) => !STOPWORDS.has(w)));
}

/** `similar-skill-descriptions`: skills an agent may struggle to choose between. */
function similarSkillDescriptions(entries: readonly TextEntry[]): GraphDiagnostic[] {
  const diagnostics: GraphDiagnostic[] = [];
  const skills = entries
    .filter((e) => e.node.kind === 'skill' && typeof e.node.attributes.description === 'string')
    .map((entry) => ({
      entry,
      tokens: descriptionTokens(String(entry.node.attributes.description)),
    }))
    .filter((s) => s.tokens.size >= MIN_DESCRIPTION_TOKENS);
  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      const a = skills[i];
      const b = skills[j];
      // Same name is already reported as skill-shadowed.
      if (!a || !b || a.entry.node.name === b.entry.node.name) continue;
      const score = jaccard(a.tokens, b.tokens);
      if (score < SKILL_DESCRIPTION_JACCARD) continue;
      const key = /^description[ \t]*:/m.exec(b.entry.text.slice(0, bodyStart(b.entry.text)));
      diagnostics.push(
        diagnostic(
          b.entry,
          'similar-skill-descriptions',
          `Description of skill "${b.entry.node.name}" overlaps skill "${a.entry.node.name}" (${a.entry.path}): token Jaccard ${score.toFixed(2)} ≥ ${SKILL_DESCRIPTION_JACCARD}; activation may be ambiguous.`,
          'warning',
          key?.index,
        ),
      );
    }
  }
  return diagnostics;
}

function normalizeLine(line: string): string {
  return line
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

/** `rule-duplicates-agents-md`: always-apply rule repeating lines of an AGENTS.md that also applies. */
function rulesDuplicatingAgentsMd(
  entries: readonly TextEntry[],
  skipPairs: ReadonlySet<string>,
): GraphDiagnostic[] {
  const diagnostics: GraphDiagnostic[] = [];
  const agents = entries
    .filter((e) => e.node.kind === 'instruction' && basename(e.path) === 'AGENTS.md')
    .map((entry) => ({ entry, lines: longLines(entry.text) }));
  for (const rule of entries.filter((e) => isAlwaysApplyRule(e.node))) {
    const ruleLines = longLines(rule.text);
    const scope = String(rule.node.attributes.scope ?? '.') as RepoPath;
    for (const agent of agents) {
      if (!isWithin(scope, dirname(agent.entry.path))) continue;
      const [x, y] = [agent.entry.path, rule.path].sort(compare);
      if (skipPairs.has(`${x}\u0000${y}`)) continue;
      const shared = [...ruleLines].filter(([line]) => agent.lines.has(line));
      if (shared.length < MIN_SHARED_LINES) continue;
      const first = Math.min(...shared.map(([, offset]) => offset));
      diagnostics.push(
        diagnostic(
          rule,
          'rule-duplicates-agents-md',
          `Always-apply rule repeats ${shared.length} line(s) of ${agent.entry.path} (lines ≥ ${MIN_SHARED_LINE_CHARS} chars after normalizing); both are always in context.`,
          'warning',
          first,
        ),
      );
    }
  }
  return diagnostics;
}

/**
 * `codex-project-doc-cap`: Codex concatenates AGENTS.md from the project root down to the working
 * directory and stops adding files once the combined size reaches `project_doc_max_bytes`
 * (32 KiB by default). Flags the AGENTS.md whose chain first crosses the default cap.
 */
function codexProjectDocCap(entries: readonly TextEntry[]): GraphDiagnostic[] {
  const docs = entries
    .filter((e) => e.node.kind === 'instruction' && basename(e.path) === 'AGENTS.md')
    .sort((a, b) => compare(a.path, b.path));
  const diagnostics: GraphDiagnostic[] = [];
  for (const doc of docs) {
    const dir = dirname(doc.path);
    const ancestors = docs.filter((d) => d !== doc && isWithin(dir, dirname(d.path)));
    const before = ancestors.reduce((sum, d) => sum + d.bytes, 0);
    const total = before + doc.bytes;
    if (total <= CODEX_PROJECT_DOC_MAX_BYTES || before > CODEX_PROJECT_DOC_MAX_BYTES) continue;
    const chain = ancestors.length > 0 ? ` (with ${ancestors.map((d) => d.path).join(', ')})` : '';
    diagnostics.push(
      diagnostic(
        doc,
        'codex-project-doc-cap',
        `Codex project docs reach ${total} bytes here${chain}, over the default project_doc_max_bytes of ${CODEX_PROJECT_DOC_MAX_BYTES}; Codex stops adding instructions at the cap.`,
        'warning',
      ),
    );
  }
  return diagnostics;
}

/** All H1 checks. Input order does not matter; output is sorted later by `buildGraph`. */
export function conflictDiagnostics(input: readonly TextEntry[]): GraphDiagnostic[] {
  const entries = [...input].sort((a, b) => compare(a.path, b.path));
  const duplicates = duplicateInstructions(entries);
  return [
    ...duplicates.diagnostics,
    ...similarSkillDescriptions(entries),
    ...rulesDuplicatingAgentsMd(entries, duplicates.pairs),
    ...codexProjectDocCap(entries),
  ];
}
