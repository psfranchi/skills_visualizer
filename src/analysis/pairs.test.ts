import { describe, expect, it } from 'vitest';
import type { AgentEdge, NodeKind, RepoPath } from '../core';
import { directiveLines, MAX_PAIR_VISITS, type PairCandidate, rankPairs } from './pairs';

function candidate(
  nodeId: string,
  text: string,
  extra: Partial<Omit<PairCandidate, 'nodeId' | 'text'>> = {},
): PairCandidate {
  const kind = (extra.kind ?? nodeId.split(':')[0]) as NodeKind;
  return {
    nodeId,
    path: (extra.path ?? nodeId.split(':')[1]) as RepoPath,
    kind,
    name: extra.name ?? nodeId,
    attributes: extra.attributes ?? {},
    text,
    contentHash: extra.contentHash ?? nodeId.padEnd(64, '0').slice(0, 64),
    bytes: text.length,
  };
}

function edge(source: string, target: string, relation: AgentEdge['relation']): AgentEdge {
  return {
    id: `${source}->${target}`,
    source,
    target,
    relation,
    evidence: relation === 'applies-to' ? 'derived' : 'explicit',
    explanation: '',
    supportedOperations: [],
  };
}

const LONG =
  'Run the full check suite before every commit and keep it green at all times please. ' +
  'Keep functions small and name them after what they return in every module here.';

describe('directiveLines', () => {
  it('keeps headings, list items, and polar lines with line numbers after frontmatter', () => {
    const text =
      '---\nname: x\n---\n# Title\n\nplain prose\n- item\nAlways use pnpm.\nNever use npm.\n';
    expect(directiveLines(text)).toEqual([
      { line: 4, text: '# Title' },
      { line: 7, text: '- item' },
      { line: 8, text: 'Always use pnpm.', polarity: 'positive' },
      { line: 9, text: 'Never use npm.', polarity: 'negative' },
    ]);
  });
});

describe('rankPairs', () => {
  it('finds every reason and ranks by score, then node ids', () => {
    const result = rankPairs(
      [
        candidate('instruction:CLAUDE.md', 'Always use npm to install dependencies.\n'),
        candidate('instruction:AGENTS.md', 'Never use npm, use pnpm for every install.\n'),
        candidate('instruction:a/AGENTS.md', LONG),
        candidate('instruction:b/AGENTS.md', `${LONG} Extra.`),
        candidate('skill:.cursor/skills/x', 'body', {
          name: 'review',
          attributes: { description: 'Review pull requests for bugs and style issues' },
        }),
        candidate('skill:.claude/skills/x', 'body two', {
          name: 'review',
          attributes: { description: 'Review pull requests for style problems' },
        }),
        candidate('rule:r1.mdc', 'r1'),
        candidate('rule:r2.mdc', 'r2'),
      ],
      {
        edges: [
          edge('rule:r1.mdc', 'file:src/a.ts', 'applies-to'),
          edge('rule:r2.mdc', 'file:src/a.ts', 'applies-to'),
          edge('instruction:AGENTS.md', 'instruction:CLAUDE.md', 'references'),
          edge('instruction:AGENTS.md', 'file:missing.md', 'references'),
        ],
      },
    );
    expect(result.pairs).toEqual([
      {
        a: 'skill:.claude/skills/x',
        b: 'skill:.cursor/skills/x',
        score: 6,
        reasons: ['shadowed-name', 'similar-skill-descriptions'],
      },
      {
        a: 'instruction:AGENTS.md',
        b: 'instruction:CLAUDE.md',
        score: 5,
        reasons: ['opposing-directives', 'explicit-reference'],
      },
      {
        a: 'instruction:a/AGENTS.md',
        b: 'instruction:b/AGENTS.md',
        score: 4,
        reasons: ['near-duplicate'],
      },
      { a: 'rule:r1.mdc', b: 'rule:r2.mdc', score: 2, reasons: ['overlapping-applies-to'] },
    ]);
    expect(result.total).toBe(4);
    expect(result.visitsCapped).toBe(false);
  });

  it('adds same-stack from stacks and cuts at maxPairs', () => {
    const nodes = ['x:1', 'x:2', 'x:3'].map((id) => candidate(id, id));
    const result = rankPairs(nodes, {
      edges: [],
      stacks: [{ client: 'claude', dir: '.', nodeIds: ['x:1', 'x:2', 'x:3'] }],
      maxPairs: 2,
    });
    expect(result.total).toBe(3);
    expect(result.pairs.map((p) => [p.a, p.b])).toEqual([
      ['x:1', 'x:2'],
      ['x:1', 'x:3'],
    ]);
  });

  it('dedupes repeated stacks and bounds same-stack visits', () => {
    const nodes = ['x:1', 'x:2', 'x:3'].map((id) => candidate(id, id));
    const one = rankPairs(nodes, {
      edges: [],
      stacks: [{ client: 'claude', dir: '.', nodeIds: ['x:1', 'x:2', 'x:3'] }],
    });
    const repeated = rankPairs(nodes, {
      edges: [],
      stacks: [
        { client: 'claude', dir: '.', nodeIds: ['x:1', 'x:2', 'x:3'] },
        { client: 'cursor', dir: 'a', nodeIds: ['x:3', 'x:2', 'x:1', 'x:1'] },
      ],
    });
    expect(repeated).toEqual(one);

    const ids = Array.from({ length: 400 }, (_, i) => `x:${String(i).padStart(3, '0')}`);
    const big = rankPairs(
      ids.map((id) => candidate(id, '')),
      { edges: [], stacks: [{ client: 'codex', dir: '.', nodeIds: ids }], maxPairs: 1 },
    );
    expect(big.total).toBe(MAX_PAIR_VISITS);
    expect(big.visitsCapped).toBe(true);
  });

  it('charges the same-stack budget only for focus-eligible pairs (--changed-only)', () => {
    const ids = Array.from({ length: 400 }, (_, i) => `x:${String(i).padStart(3, '0')}`);
    const all = [...ids, 'z:changed'];
    const result = rankPairs(
      all.map((id) => candidate(id, '')),
      {
        edges: [],
        stacks: [{ client: 'codex', dir: '.', nodeIds: all }],
        focus: new Set(['z:changed']),
      },
    );
    expect(result.total).toBe(400);
    expect(result.pairs.every((p) => p.b === 'z:changed' && p.reasons.includes('same-stack'))).toBe(
      true,
    );
  });

  it('is independent of input order', () => {
    const nodes = [
      candidate('instruction:CLAUDE.md', 'Always use npm.\n'),
      candidate('instruction:AGENTS.md', 'Never use npm.\n'),
    ];
    expect(rankPairs([...nodes].reverse(), { edges: [] })).toEqual(rankPairs(nodes, { edges: [] }));
  });
});
