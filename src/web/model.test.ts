import { describe, expect, it } from 'vitest';
import type { RubricRule } from '../analysis/schema';
import type { AgentEdge, AgentGraph, AgentNode, GraphDiagnostic, NodeKind } from '../core';
import {
  citedRule,
  defaultFilters,
  diagnosticsForNode,
  filtersChangingFit,
  focusNeighborhood,
  incidentEdges,
  inferredOnlyNodeIds,
  listedNodes,
  nodeDiagnosticCounts,
  nodeSeverities,
  revealFilters,
  safeHref,
  searchMatches,
  sourceDisplay,
  splitHighlight,
  stepSelection,
  structureKey,
  visibleGraph,
} from './model';

const HASH = 'a'.repeat(64);

function node(id: string, kind: NodeKind, name: string, path?: string): AgentNode {
  return {
    id,
    kind,
    name,
    attributes: {},
    diagnostics: [],
    ...(path ? { source: { path, contentHash: HASH, adapter: 'cursor' } } : {}),
  };
}

function edge(id: string, source: string, target: string, evidence: AgentEdge['evidence']) {
  return {
    id,
    source,
    target,
    relation: 'references' as const,
    evidence,
    explanation: id,
    supportedOperations: [],
  };
}

const diagnostics: GraphDiagnostic[] = [
  { code: 'i', message: 'info', severity: 'info', nodeId: 'skill:a' },
  { code: 'w', message: 'warn', severity: 'warning', path: '.cursor/rules/r.mdc' },
  { code: 'e', message: 'err', severity: 'error', nodeId: 'skill:a' },
];

const graph: AgentGraph = {
  schemaVersion: 1,
  source: { id: 'memory:test', capabilities: { write: false, watch: false } },
  generatedBy: { adapter: 'cursor', version: '0' },
  nodes: [
    node('skill:a', 'skill', 'alpha', '.cursor/skills/a/SKILL.md'),
    node('rule:r', 'rule', 'Rules', '.cursor/rules/r.mdc'),
    node('file:docs/x.md', 'file', 'x.md', 'docs/x.md'),
    node('directory:docs', 'directory', 'docs'),
  ],
  edges: [
    edge('e1', 'skill:a', 'file:docs/x.md', 'explicit'),
    edge('e2', 'rule:r', 'file:docs/x.md', 'inferred'),
    edge('e3', 'file:docs/x.md', 'directory:docs', 'derived'),
  ],
  diagnostics,
};

describe('visibleGraph', () => {
  it('hides inferred edges by default and drops edges to hidden kinds', () => {
    const visible = visibleGraph(graph, defaultFilters());
    expect([...visible.nodeIds]).toHaveLength(4);
    expect([...visible.edgeIds].sort()).toEqual(['e1', 'e3']);

    const filters = { ...defaultFilters(), showInferred: true, kinds: new Set<NodeKind>(['rule']) };
    const narrowed = visibleGraph(graph, { ...filters, kinds: new Set(['rule', 'file']) });
    expect([...narrowed.nodeIds].sort()).toEqual(['file:docs/x.md', 'rule:r']);
    expect([...narrowed.edgeIds]).toEqual(['e2']);
  });

  it('filters by engine while keeping shared nodes', () => {
    const tagged: AgentGraph = {
      ...graph,
      nodes: graph.nodes.map((n) => ({
        ...n,
        attributes: {
          ...n.attributes,
          engine: n.kind === 'rule' ? 'cursor' : n.kind === 'skill' ? 'claude' : 'shared',
        },
      })),
    };
    const onlyCursor = visibleGraph(tagged, {
      ...defaultFilters(),
      engines: new Set(['cursor']),
    });
    expect([...onlyCursor.nodeIds].sort()).toEqual(['directory:docs', 'file:docs/x.md', 'rule:r']);
  });

  it('hides file/script nodes reached only by inferred edges unless inferred edges are shown', () => {
    const inferredGraph: AgentGraph = {
      ...graph,
      nodes: [
        ...graph.nodes,
        node('file:docs/y.md', 'file', 'y.md', 'docs/y.md'),
        node('script:run.sh', 'script', 'run.sh', 'run.sh'),
        node('skill:b', 'skill', 'beta', '.cursor/skills/b/SKILL.md'),
        node('file:lonely.md', 'file', 'lonely.md', 'lonely.md'),
      ],
      edges: [
        ...graph.edges,
        edge('i1', 'rule:r', 'file:docs/y.md', 'inferred'),
        edge('i2', 'skill:a', 'script:run.sh', 'inferred'),
        edge('i3', 'skill:b', 'skill:a', 'inferred'),
      ],
    };
    expect([...inferredOnlyNodeIds(inferredGraph)].sort()).toEqual([
      'file:docs/y.md',
      'script:run.sh',
    ]);

    const hidden = visibleGraph(inferredGraph, defaultFilters());
    expect(hidden.nodeIds.has('file:docs/y.md')).toBe(false);
    expect(hidden.nodeIds.has('script:run.sh')).toBe(false);
    expect(hidden.nodeIds.has('file:docs/x.md')).toBe(true);
    expect(hidden.nodeIds.has('skill:b')).toBe(true);
    expect(hidden.nodeIds.has('file:lonely.md')).toBe(true);

    const shown = visibleGraph(inferredGraph, { ...defaultFilters(), showInferred: true });
    expect(shown.nodeIds.size).toBe(inferredGraph.nodes.length);
    expect(shown.edgeIds.has('i1')).toBe(true);
    expect(shown.edgeIds.size).toBeGreaterThan(hidden.edgeIds.size);
  });
});

describe('filtersChangingFit', () => {
  it('is true only when showInferred flips', () => {
    const base = defaultFilters();
    expect(filtersChangingFit(base, { ...base, showInferred: true })).toBe(true);
    expect(filtersChangingFit({ ...base, showInferred: true }, base)).toBe(true);
    expect(filtersChangingFit(base, { ...base, focusSelection: false })).toBe(false);
    expect(filtersChangingFit(base, { ...base, search: 'x' })).toBe(false);
  });
});

describe('search and listing', () => {
  it('matches name, id, or path case-insensitively; blank means no filter', () => {
    expect(searchMatches(graph.nodes, '  ')).toBeNull();
    expect([...(searchMatches(graph.nodes, 'ALPHA') ?? [])]).toEqual(['skill:a']);
    expect([...(searchMatches(graph.nodes, 'docs') ?? [])].sort()).toEqual([
      'directory:docs',
      'file:docs/x.md',
    ]);
  });

  it('lists visible matches in kind order', () => {
    const visible = visibleGraph(graph, defaultFilters());
    expect(listedNodes(graph, visible, null).map((n) => n.id)).toEqual([
      'rule:r',
      'skill:a',
      'file:docs/x.md',
      'directory:docs',
    ]);
    expect(listedNodes(graph, visible, new Set(['skill:a'])).map((n) => n.id)).toEqual(['skill:a']);
  });

  it('steps selection with arrow keys, clamping at the ends', () => {
    const ids = ['a', 'b', 'c'];
    expect(stepSelection(ids, null, 'ArrowDown')).toBe('a');
    expect(stepSelection(ids, null, 'ArrowUp')).toBe('c');
    expect(stepSelection(ids, 'a', 'ArrowDown')).toBe('b');
    expect(stepSelection(ids, 'c', 'ArrowDown')).toBe('c');
    expect(stepSelection(ids, 'a', 'ArrowUp')).toBe('a');
    expect(stepSelection(ids, 'b', 'End')).toBe('c');
    expect(stepSelection(ids, 'b', 'Home')).toBe('a');
    expect(stepSelection([], 'a', 'ArrowDown')).toBeNull();
  });
});

describe('diagnostics', () => {
  it('filters by severity (info hidden by default) and matches by node id or path', () => {
    const { severities } = defaultFilters();
    const [skill, rule] = graph.nodes;
    if (!skill || !rule) throw new Error('fixture');
    expect(diagnosticsForNode(graph, skill, severities).map((d) => d.code)).toEqual(['e']);
    expect(diagnosticsForNode(graph, rule, severities).map((d) => d.code)).toEqual(['w']);
    expect(diagnosticsForNode(graph, skill, new Set(['info'])).map((d) => d.code)).toEqual(['i']);
  });

  it('computes the worst visible severity per node', () => {
    const worst = nodeSeverities(graph, defaultFilters().severities);
    expect(worst.get('skill:a')).toBe('error');
    expect(worst.get('rule:r')).toBe('warning');
    expect(nodeSeverities(graph, new Set(['info'])).get('skill:a')).toBe('info');
  });

  it('counts diagnostics per node at the shown severities', () => {
    const counts = nodeDiagnosticCounts(graph, defaultFilters().severities);
    expect(counts.get('skill:a')).toBe(1);
    expect(counts.get('rule:r')).toBe(1);
    expect(nodeDiagnosticCounts(graph, new Set(['info', 'warning', 'error'])).get('skill:a')).toBe(
      2,
    );
  });
});

describe('incidentEdges', () => {
  it('splits incoming and outgoing, honoring the visible edge set', () => {
    const all = incidentEdges(graph, 'file:docs/x.md', null);
    expect(all.incoming.map((e) => e.id)).toEqual(['e1', 'e2']);
    expect(all.outgoing.map((e) => e.id)).toEqual(['e3']);
    const visible = incidentEdges(graph, 'file:docs/x.md', new Set(['e1', 'e3']));
    expect(visible.incoming.map((e) => e.id)).toEqual(['e1']);
  });
});

describe('focusNeighborhood', () => {
  it('returns null when focus is off or nothing is selected', () => {
    const edges = new Set(graph.edges.map((e) => e.id));
    expect(focusNeighborhood(graph, null, edges, true)).toBeNull();
    expect(focusNeighborhood(graph, 'skill:a', edges, false)).toBeNull();
  });

  it('includes the selection and its visible neighbors', () => {
    const ids = focusNeighborhood(graph, 'skill:a', new Set(['e1', 'e3']), true);
    expect([...(ids ?? [])].sort()).toEqual(['file:docs/x.md', 'skill:a']);
  });
});

describe('safeHref', () => {
  it.each([
    ['https://example.com/a?b', 'https://example.com/a?b'],
    ['HTTP://example.com', 'http://example.com/'],
  ])('allows %s', (value, expected) => {
    expect(safeHref(value)).toBe(expected);
  });

  it.each([
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    ' javascript:alert(1)',
    'data:text/html,x',
    'vbscript:x',
    'file:///etc/passwd',
    '//evil.example.com',
    'docs/a.md',
    'http://',
  ])('rejects %s', (value) => {
    expect(safeHref(value)).toBeNull();
  });
});

describe('splitHighlight', () => {
  it('splits around a clamped range', () => {
    expect(splitHighlight('abcdef', 1, 3)).toEqual({ before: 'a', match: 'bc', after: 'def' });
    expect(splitHighlight('abc', 2, 99)).toEqual({ before: 'ab', match: 'c', after: '' });
  });

  it('returns null without a usable range', () => {
    expect(splitHighlight('abc', undefined, 2)).toBeNull();
    expect(splitHighlight('abc', 1, 1)).toBeNull();
    expect(splitHighlight('abc', 5, 9)).toBeNull();
  });
});

describe('sourceDisplay', () => {
  const focus = {
    path: 'a.md',
    start: { offset: 1, line: 1, column: 2 },
    end: { offset: 3, line: 1, column: 4 },
    contentHash: HASH,
    adapter: 'cursor',
  };

  it('highlights only when the served bytes match the scanned hash', () => {
    expect(sourceDisplay({ text: 'abcdef', hash: HASH, redacted: false }, focus)).toEqual({
      kind: 'highlight',
      parts: { before: 'a', match: 'bc', after: 'def' },
    });
    expect(
      sourceDisplay({ text: 'xabcdef', hash: 'b'.repeat(64), redacted: false }, focus),
    ).toEqual({ kind: 'stale' });
  });

  it('never highlights redacted text, and reports staleness first', () => {
    expect(sourceDisplay({ text: '{}', hash: HASH, redacted: true }, focus)).toEqual({
      kind: 'redacted',
    });
    expect(sourceDisplay({ text: '{}', hash: 'b'.repeat(64), redacted: true }, focus)).toEqual({
      kind: 'stale',
    });
  });
});

describe('structureKey', () => {
  const small: AgentGraph = {
    schemaVersion: 1,
    nodes: [node('a', 'skill', 'a'), node('b', 'file', 'b')],
    edges: [edge('ab', 'a', 'b', 'explicit'), edge('ba', 'b', 'a', 'inferred')],
    diagnostics: [],
  } as unknown as AgentGraph;

  it('ignores id order', () => {
    expect(structureKey({ nodeIds: new Set(['a', 'b']), edgeIds: new Set(['x', 'y']) })).toBe(
      structureKey({ nodeIds: new Set(['b', 'a']), edgeIds: new Set(['y', 'x']) }),
    );
  });

  it('is unchanged by search, focus and severity filters (no relayout)', () => {
    const base = defaultFilters();
    const key = structureKey(visibleGraph(small, base));
    expect(structureKey(visibleGraph(small, { ...base, search: 'zzz' }))).toBe(key);
    expect(structureKey(visibleGraph(small, { ...base, focusSelection: false }))).toBe(key);
    expect(structureKey(visibleGraph(small, { ...base, severities: new Set() }))).toBe(key);
  });

  it('changes when the visible structure changes', () => {
    const base = defaultFilters();
    const key = structureKey(visibleGraph(small, base));
    expect(structureKey(visibleGraph(small, { ...base, showInferred: true }))).not.toBe(key);
    expect(structureKey(visibleGraph(small, { ...base, kinds: new Set(['skill']) }))).not.toBe(key);
  });
});

describe('revealFilters', () => {
  it('adds the kind and widens the engine filter of a hidden node; keeps visible ones as is', () => {
    const filters = {
      ...defaultFilters(),
      kinds: new Set<NodeKind>(['rule']),
      engines: new Set(['codex' as const]),
    };
    const next = revealFilters(graph, filters, 'skill:a');
    expect(visibleGraph(graph, next).nodeIds.has('skill:a')).toBe(true);
    expect([...next.kinds].sort()).toEqual(['rule', 'skill']);
    const shown = defaultFilters();
    expect(revealFilters(graph, shown, 'skill:a')).toBe(shown);
    expect(revealFilters(graph, shown, 'nope')).toBe(shown);
  });
});

describe('citedRule (H6 R2)', () => {
  const rule: RubricRule = {
    ref: 'cross-client/contradictory-directives@2',
    title: 'Contradictory directives',
    hash: HASH,
    statement: 'Opposite directives.',
    source: 'https://example.com/rule',
  };
  const rules = new Map([[`${rule.ref}#${HASH}`, rule]]);
  const ref = 'cross-client/contradictory-directives@2';

  it('finds the rule text under the hash the finding was validated with', () => {
    const finding = { rubricHashes: [{ id: 'cross-client', version: 2, hash: HASH }] };
    expect(citedRule(finding, ref, rules)).toEqual({ rule });
  });

  it('says changed when the hash is known but no served rule carries it', () => {
    const finding = { rubricHashes: [{ id: 'cross-client', version: 2, hash: 'b'.repeat(64) }] };
    expect(citedRule(finding, ref, rules)).toEqual({ missing: 'changed' });
  });

  it('says unavailable when the finding has no hash for that rubric', () => {
    expect(citedRule({}, ref, rules)).toEqual({ missing: 'unavailable' });
    const other = { rubricHashes: [{ id: 'codex', version: 2, hash: HASH }] };
    expect(citedRule(other, ref, rules)).toEqual({ missing: 'unavailable' });
  });
});
