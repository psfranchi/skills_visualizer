import { describe, expect, it } from 'vitest';
import type { AgentEdge, AgentNode, NodeKind } from '../core';
import { instructionLoadPath, isLoadEdge } from './load-path';

function node(id: string, kind: NodeKind): AgentNode {
  return { id, kind, name: id, attributes: {}, diagnostics: [] };
}

function edge(
  id: string,
  source: string,
  target: string,
  extra: Partial<AgentEdge> = {},
): AgentEdge {
  return {
    id,
    source,
    target,
    relation: 'references',
    evidence: 'explicit',
    linkKind: 'markdown-link',
    explanation: id,
    supportedOperations: [],
    ...extra,
  };
}

const nodes = [
  node('agents', 'instruction'),
  node('dir', 'directory'),
  node('skill', 'skill'),
  node('doc', 'file'),
  node('other', 'instruction'),
];

describe('isLoadEdge', () => {
  it('accepts explicit / derived load link kinds only', () => {
    expect(isLoadEdge(edge('a', 'x', 'y'))).toBe(true);
    expect(
      isLoadEdge(edge('a', 'x', 'y', { evidence: 'derived', linkKind: 'applies-scope' })),
    ).toBe(true);
    expect(isLoadEdge(edge('a', 'x', 'y', { evidence: 'inferred' }))).toBe(false);
    expect(isLoadEdge(edge('a', 'x', 'y', { linkKind: 'inferred-backtick' }))).toBe(false);
    expect(
      isLoadEdge(edge('a', 'x', 'y', { evidence: 'annotation', linkKind: 'ai-finding' })),
    ).toBe(false);
  });
});

describe('instructionLoadPath', () => {
  const edges = [
    edge('scope', 'agents', 'dir', {
      relation: 'applies-to',
      evidence: 'derived',
      linkKind: 'applies-scope',
    }),
    edge('contains', 'dir', 'skill', {
      relation: 'contains',
      evidence: 'derived',
      linkKind: 'contains',
    }),
    edge('link', 'skill', 'doc'),
  ];
  const all = new Set(edges.map((e) => e.id));

  it('walks load edges backwards from the selection to the nearest instruction', () => {
    expect(instructionLoadPath({ nodes, edges }, 'doc', all)).toEqual({
      nodeIds: ['doc', 'skill', 'dir', 'agents'],
      edgeIds: ['link', 'contains', 'scope'],
    });
  });

  it('never follows an inferred edge, even when it is the only route', () => {
    const guessed = [
      ...edges,
      edge('guess', 'other', 'doc', { evidence: 'inferred', linkKind: 'inferred-backtick' }),
    ];
    const onlyGuess = new Set(['guess', 'link']);
    expect(instructionLoadPath({ nodes, edges: guessed }, 'doc', onlyGuess)).toBeNull();
  });

  it('does not walk along an edge in its own direction (directed)', () => {
    const outgoing = [edge('out', 'doc', 'other')];
    expect(instructionLoadPath({ nodes, edges: outgoing }, 'doc', new Set(['out']))).toBeNull();
  });

  it('ignores hidden edges and instructions themselves', () => {
    expect(instructionLoadPath({ nodes, edges }, 'doc', new Set(['link', 'contains']))).toBeNull();
    expect(instructionLoadPath({ nodes, edges }, 'agents', all)).toBeNull();
    expect(instructionLoadPath({ nodes, edges }, null, all)).toBeNull();
  });
});
