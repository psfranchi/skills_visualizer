// Ranked candidate pairs for the host model (docs/host-ai-plan.md §4 "PairReason").
// Pure: deterministic, no node:* imports. Pairs are hints for review, never findings.
import type { AgentEdge, NodeKind, RepoPath } from '../core';
import {
  bodyStart,
  descriptionTokens,
  jaccard,
  MAX_TEXT_COMPARE_BYTES,
  MIN_DESCRIPTION_TOKENS,
  MIN_SHINGLES,
  NEAR_DUPLICATE_JACCARD,
  shingleSet,
} from '../scanner/conflicts';
import type { ContextStack, PairReason } from './schema';

/** Fixed weight per reason; a pair's score is the sum over its reasons. */
export const PAIR_WEIGHTS: Readonly<Record<PairReason, number>> = {
  'near-duplicate': 4,
  'opposing-directives': 4,
  'shadowed-name': 3,
  'similar-skill-descriptions': 3,
  'overlapping-applies-to': 2,
  'same-stack': 1,
  'explicit-reference': 1,
};

export const DEFAULT_MAX_PAIRS = 200;
/**
 * Candidate-level description overlap. Lower than the H1 diagnostic threshold (0.6) on purpose:
 * pairs only ask the host model to look, they never assert anything.
 */
export const PAIR_DESCRIPTION_JACCARD = 0.3;
/** Pairwise text comparisons visited at most (sorted node-id order), so work stays bounded. */
export const MAX_PAIR_VISITS = 50_000;

/** One packable file as the pair ranker sees it. */
export interface PairCandidate {
  nodeId: string;
  path: RepoPath;
  kind: NodeKind;
  name: string;
  attributes: Readonly<Record<string, unknown>>;
  /** Decoded text (BOM stripped). */
  text: string;
  contentHash: string;
  bytes: number;
}

export interface RankedPair {
  /** Lower node id. */
  a: string;
  b: string;
  score: number;
  reasons: PairReason[];
}

export interface RankPairsOptions {
  edges: readonly AgentEdge[];
  /** Effective stacks (H2.5, `packetStacks`); nodes sharing a stack get `same-stack`. */
  stacks?: readonly ContextStack[];
  maxPairs?: number;
  /**
   * `--changed-only`: only pairs with at least one side in this set are found, and those are
   * compared first, so the visit cap never spends its budget on unchanged-only pairs.
   */
  focus?: ReadonlySet<string>;
}

export interface RankPairsResult {
  pairs: RankedPair[];
  /** Pairs found before the `maxPairs` cut. */
  total: number;
  /** True when MAX_PAIR_VISITS stopped the text comparison or the same-stack enumeration early. */
  visitsCapped: boolean;
}

// --- Directives ------------------------------------------------------------------

export type Polarity = 'positive' | 'negative';

export interface DirectiveLine {
  /** 1-based line number. */
  line: number;
  text: string;
  polarity?: Polarity;
}

const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*/gu;
const NEGATIVE =
  /\b(?:never|don't|do not|must not|mustn't|should not|shouldn't|avoid|forbidden|no longer)\b/i;
const POSITIVE = /\b(?:always|must|should|prefer|required?|make sure|ensure)\b|^use\b/i;
const HEADING = /^#{1,6}\s/;
const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s+/;
/** Words that carry polarity or no topic; never used as a shared topic. */
const NON_TOPIC = new Set(
  (
    'a an and are as at be by for from in into is it its of on or that the this to use used ' +
    'using when with your you always never must not should shouldn don do does avoid prefer ' +
    'required require make sure ensure only every all any each before after keep run file files ' +
    'code instead than then them they will can may just also more most other same new'
  ).split(' '),
);

/** Headings, list items, and lines with directive wording, after frontmatter. */
export function directiveLines(text: string): DirectiveLine[] {
  const out: DirectiveLine[] = [];
  const start = bodyStart(text);
  const firstLine = (text.slice(0, start).match(/\n/g)?.length ?? 0) + 1;
  text
    .slice(start)
    .split('\n')
    .forEach((raw, i) => {
      const line = raw.replace(/\r$/, '');
      const stripped = line.trim().replace(LIST_ITEM, '');
      if (stripped === '') return;
      const polarity: Polarity | undefined = NEGATIVE.test(stripped)
        ? 'negative'
        : POSITIVE.test(stripped)
          ? 'positive'
          : undefined;
      if (polarity || HEADING.test(line.trim()) || LIST_ITEM.test(line.trim())) {
        out.push({
          line: firstLine + i,
          text: line,
          ...(polarity ? { polarity } : {}),
        });
      }
    });
  return out;
}

function topics(line: string): string[] {
  return (line.toLowerCase().match(WORD) ?? []).filter((w) => w.length >= 3 && !NON_TOPIC.has(w));
}

interface PolarTopics {
  positive: Set<string>;
  negative: Set<string>;
}

function polarTopics(text: string): PolarTopics {
  const result: PolarTopics = { positive: new Set(), negative: new Set() };
  for (const d of directiveLines(text)) {
    if (!d.polarity) continue;
    for (const topic of topics(d.text)) result[d.polarity].add(topic);
  }
  return result;
}

function intersects(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) if (b.has(item)) return true;
  return false;
}

// --- Ranking -----------------------------------------------------------------------

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pairKey(x: string, y: string): string {
  return x < y ? `${x}\u0000${y}` : `${y}\u0000${x}`;
}

interface Prepared {
  c: PairCandidate;
  shingles?: Set<string>;
  description?: Set<string>;
  polar: PolarTopics;
}

function prepare(c: PairCandidate): Prepared {
  const comparable = c.bytes <= MAX_TEXT_COMPARE_BYTES;
  const shingles = comparable ? shingleSet(c.text) : undefined;
  const description =
    c.kind === 'skill' && typeof c.attributes.description === 'string'
      ? descriptionTokens(c.attributes.description)
      : undefined;
  return {
    c,
    ...(shingles && shingles.size >= MIN_SHINGLES ? { shingles } : {}),
    ...(description && description.size >= MIN_DESCRIPTION_TOKENS ? { description } : {}),
    polar: comparable ? polarTopics(c.text) : { positive: new Set(), negative: new Set() },
  };
}

/** Reasons that come from text comparison of one pair. */
function textReasons(x: Prepared, y: Prepared): PairReason[] {
  const reasons: PairReason[] = [];
  if (
    x.c.contentHash === y.c.contentHash ||
    (x.shingles && y.shingles && jaccard(x.shingles, y.shingles) >= NEAR_DUPLICATE_JACCARD)
  ) {
    reasons.push('near-duplicate');
  }
  if (
    intersects(x.polar.positive, y.polar.negative) ||
    intersects(x.polar.negative, y.polar.positive)
  ) {
    reasons.push('opposing-directives');
  }
  if (x.c.kind === y.c.kind && (x.c.kind === 'skill' || x.c.kind === 'agent')) {
    if (x.c.name === y.c.name) reasons.push('shadowed-name');
  }
  if (
    x.description &&
    y.description &&
    jaccard(x.description, y.description) >= PAIR_DESCRIPTION_JACCARD
  ) {
    reasons.push('similar-skill-descriptions');
  }
  return reasons;
}

/**
 * All candidate pairs with their reasons, ranked by score (desc), then node ids. Pairs are
 * unordered (`a` < `b`); a node never pairs with itself.
 */
export function rankPairs(
  candidates: readonly PairCandidate[],
  options: RankPairsOptions,
): RankPairsResult {
  const nodes = [...candidates].sort((x, y) => compare(x.nodeId, y.nodeId));
  const ids = new Set(nodes.map((n) => n.nodeId));
  const reasons = new Map<string, Set<PairReason>>();
  const focus = options.focus;
  const add = (x: string, y: string, reason: PairReason) => {
    if (x === y || !ids.has(x) || !ids.has(y)) return;
    if (focus && !focus.has(x) && !focus.has(y)) return;
    const key = pairKey(x, y);
    const set = reasons.get(key) ?? new Set<PairReason>();
    set.add(reason);
    reasons.set(key, set);
  };

  for (const edge of options.edges) {
    if (edge.relation === 'references' && edge.evidence === 'explicit') {
      add(edge.source, edge.target, 'explicit-reference');
    }
  }
  const appliesTo = new Map<string, string[]>();
  for (const edge of options.edges) {
    if (edge.relation !== 'applies-to' || !ids.has(edge.source)) continue;
    appliesTo.set(edge.target, [...(appliesTo.get(edge.target) ?? []), edge.source]);
  }
  for (const sources of appliesTo.values()) {
    const unique = [...new Set(sources)].sort(compare);
    for (let i = 0; i < unique.length; i++) {
      for (let j = i + 1; j < unique.length; j++) {
        add(unique[i] ?? '', unique[j] ?? '', 'overlapping-applies-to');
      }
    }
  }
  // Same-stack: one pass per distinct membership set (inherited stacks repeat a lot), with its own
  // deterministic visit bound so large stacks cannot grow without limit.
  let structuralVisits = 0;
  let structuralCapped = false;
  const memberSets = new Map<string, string[]>();
  for (const stack of options.stacks ?? []) {
    const members = [...new Set(stack.nodeIds)].filter((id) => ids.has(id)).sort(compare);
    if (members.length > 1) memberSets.set(members.join('\u0000'), members);
  }
  stacks: for (const key of [...memberSets.keys()].sort(compare)) {
    const members = memberSets.get(key) ?? [];
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const x = members[i] ?? '';
        const y = members[j] ?? '';
        // Only focus-eligible pairs (--changed-only) are charged to the budget.
        if (focus && !focus.has(x) && !focus.has(y)) continue;
        if (structuralVisits >= MAX_PAIR_VISITS) {
          structuralCapped = true;
          break stacks;
        }
        structuralVisits++;
        add(x, y, 'same-stack');
      }
    }
  }

  const prepared = nodes.map(prepare);
  let visits = 0;
  let visitsCapped = false;
  const visit = (i: number, j: number): boolean => {
    if (visits >= MAX_PAIR_VISITS) {
      visitsCapped = true;
      return false;
    }
    visits++;
    const x = prepared[i];
    const y = prepared[j];
    if (x && y) for (const reason of textReasons(x, y)) add(x.c.nodeId, y.c.nodeId, reason);
    return true;
  };
  if (focus) {
    // Focus nodes against everything else; a pair of two focus nodes is visited once.
    const inFocus = prepared.map((p) => focus.has(p.c.nodeId));
    outer: for (let i = 0; i < prepared.length; i++) {
      if (!inFocus[i]) continue;
      for (let j = 0; j < prepared.length; j++) {
        if (j === i || (inFocus[j] && j < i)) continue;
        if (!visit(Math.min(i, j), Math.max(i, j))) break outer;
      }
    }
  } else {
    outer: for (let i = 0; i < prepared.length; i++) {
      for (let j = i + 1; j < prepared.length; j++) {
        if (!visit(i, j)) break outer;
      }
    }
  }

  const all = [...reasons].map(([key, set]): RankedPair => {
    const [a = '', b = ''] = key.split('\u0000');
    const list = [...set].sort((r, s) => PAIR_WEIGHTS[s] - PAIR_WEIGHTS[r] || compare(r, s));
    return { a, b, score: list.reduce((sum, r) => sum + PAIR_WEIGHTS[r], 0), reasons: list };
  });
  all.sort((p, q) => q.score - p.score || compare(p.a, q.a) || compare(p.b, q.b));
  const maxPairs = options.maxPairs ?? DEFAULT_MAX_PAIRS;
  return {
    pairs: all.slice(0, maxPairs),
    total: all.length,
    visitsCapped: visitsCapped || structuralCapped,
  };
}
