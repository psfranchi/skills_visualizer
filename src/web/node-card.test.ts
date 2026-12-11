import { describe, expect, it } from 'vitest';
import type { AgentGraph, AgentNode, NodeKind } from '../core';
import { buildClusterTree } from '../layout';
import {
  clusterSummary,
  formatSize,
  hoverActionsPosition,
  hoverCardModel,
  hoverCardPosition,
  issueCountText,
  kindSummaryText,
  nodeCardLines,
  nodePatterns,
  wrapText,
} from './node-card';

const HASH = 'b'.repeat(64);

function node(id: string, kind: NodeKind, attributes: Record<string, unknown> = {}): AgentNode {
  return {
    id,
    kind,
    name: id,
    attributes: { path: id, ...attributes },
    diagnostics: [],
    source: { path: id, contentHash: HASH, adapter: 'cursor' },
  };
}

describe('wrapText', () => {
  it('wraps on words and ellipses what does not fit', () => {
    expect(wrapText('one two three', 20, 2)).toEqual(['one two three']);
    expect(wrapText('alpha beta gamma delta', 11, 2)).toEqual(['alpha beta', 'gamma delta']);
    const cut = wrapText('alpha beta gamma delta epsilon', 11, 2);
    expect(cut).toHaveLength(2);
    expect(cut[1]?.endsWith('…')).toBe(true);
    expect(wrapText('supercalifragilistic', 8, 1)).toEqual(['superca…']);
  });
});

describe('card and hover models', () => {
  const rule = node('.cursor/rules/a.mdc', 'rule', {
    description: 'Use   strict\nmode everywhere',
    globs: ['src/**/*.ts', 'test/**'],
    activation: 'apply-to-specific-files',
    engine: 'cursor',
  });

  it('reads globs for rules and paths (or legacy globs) for skills', () => {
    expect(nodePatterns(rule)).toEqual(['src/**/*.ts', 'test/**']);
    expect(nodePatterns(node('s', 'skill', { paths: ['a/**'], globs: ['b'] }))).toEqual(['a/**']);
    expect(nodePatterns(node('s', 'skill', { globs: 'x, y' }))).toEqual(['x', 'y']);
    expect(nodePatterns(node('f', 'file', { globs: ['z'] }))).toEqual([]);
  });

  it('builds close-zoom card lines', () => {
    const card = nodeCardLines(rule, 2, 40);
    expect(card.description).toEqual(['Use strict mode everywhere']);
    expect(card.globs).toBe('globs: src/**/*.ts, test/**');
    expect(card.badges).toBe('Cursor · rule · glob · 2 diagnostics');
  });

  it('puts the worst diagnostics first in the hover card', () => {
    const graph: AgentGraph = {
      schemaVersion: 1,
      source: { id: 's', capabilities: { write: false, watch: false } },
      generatedBy: { adapter: 'a', version: '1' },
      nodes: [rule],
      edges: [],
      diagnostics: [
        { code: 'w1', message: 'w1', severity: 'warning', nodeId: rule.id },
        { code: 'e1', message: 'e1', severity: 'error', nodeId: rule.id },
        { code: 'i1', message: 'i1', severity: 'info', nodeId: rule.id },
        { code: 'w2', message: 'w2', severity: 'warning', nodeId: rule.id },
        { code: 'w3', message: 'w3', severity: 'warning', nodeId: rule.id },
      ],
    } as AgentGraph;
    const model = hoverCardModel(graph, rule, new Set(['warning', 'error']), true);
    expect(model.diagnostics.map((d) => d.code)).toEqual(['e1', 'w1', 'w2']);
    expect(model.diagnosticCount).toBe(4);
    expect(model).toMatchObject({
      activation: 'Specific Files',
      engine: 'Cursor',
      path: '.cursor/rules/a.mdc',
      description: 'Use strict mode everywhere',
      pinned: true,
      contentHash: HASH,
    });
  });

  it('formats sizes with a token estimate', () => {
    expect(formatSize(400)).toBe('400 B · ~100 tokens');
    expect(formatSize(4096)).toBe('4.0 kB · ~1,024 tokens');
  });
});

describe('clusterSummary', () => {
  const nodes = [
    node('.claude/skills/a/SKILL.md', 'skill', { dir: '.claude/skills/a' }),
    node('.claude/skills/b/SKILL.md', 'skill', { dir: '.claude/skills/b' }),
    node('.claude/agents/x.md', 'agent'),
    node('.claude/agents/y.md', 'agent'),
    node('.claude/settings.json', 'file'),
  ];
  const tree = buildClusterTree(nodes);
  const kinds = new Map(nodes.map((n) => [n.id, n.kind]));

  it('counts kinds and the worst severity over all depths', () => {
    const severities = new Map([
      ['.claude/skills/a/SKILL.md', 'warning' as const],
      ['.claude/agents/x.md', 'error' as const],
    ]);
    const summary = clusterSummary(tree, 'cluster:.claude', kinds, severities);
    expect(summary).toEqual({
      size: 5,
      kinds: [
        ['agent', 2],
        ['skill', 2],
        ['file', 1],
      ],
      worst: 'error',
      directWorst: null,
      issues: 2,
      counts: { warning: 1, error: 1 },
    });
    // One warning node and one error node read as both, not as "2 errors".
    expect(issueCountText(summary.counts)).toBe('1 error, 1 warning');
    expect(issueCountText({ warning: 3, info: 2 })).toBe('3 warnings');
    expect(issueCountText({})).toBe('');
    expect(clusterSummary(tree, 'cluster:.claude/agents', kinds, severities).directWorst).toBe(
      'error',
    );
    expect(kindSummaryText(summary.kinds)).toBe('2 subagents · 2 skills · 1 other');
    expect(clusterSummary(tree, 'cluster:.claude/skills', kinds, new Map()).worst).toBeNull();
  });
});

describe('hoverCardPosition', () => {
  const frame = { width: 1000, height: 600 };
  const card = { width: 300, height: 200 };

  it('prefers the right side, flips left near the edge, and stays inside the frame', () => {
    expect(hoverCardPosition({ left: 100, top: 50, right: 200, bottom: 90 }, frame, card)).toEqual({
      left: 210,
      top: 50,
    });
    expect(hoverCardPosition({ left: 800, top: 50, right: 900, bottom: 90 }, frame, card)).toEqual({
      left: 490,
      top: 50,
    });
    expect(
      hoverCardPosition({ left: 100, top: 550, right: 200, bottom: 590 }, frame, card).top,
    ).toBe(392);
    expect(
      hoverCardPosition({ left: 20, top: 0, right: 980, bottom: 40 }, frame, card).left,
    ).toBeGreaterThanOrEqual(8);
  });
});

describe('hoverActionsPosition', () => {
  it('sits just above the node, or below it at the top edge', () => {
    const frame = { width: 1000, height: 600 };
    expect(hoverActionsPosition({ left: 100, top: 100, right: 200, bottom: 140 }, frame)).toEqual({
      left: 100,
      top: 72,
    });
    expect(hoverActionsPosition({ left: 100, top: 10, right: 200, bottom: 50 }, frame).top).toBe(
      52,
    );
    expect(
      hoverActionsPosition({ left: 990, top: 100, right: 1100, bottom: 140 }, frame).left,
    ).toBe(760);
  });
});
