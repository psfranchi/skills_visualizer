import { describe, expect, it } from 'vitest';
import type { AcceptedFinding, ContextMatrixRow } from '../analysis/schema';
import type { AgentGraph, AgentNode, NodeKind } from '../core';
import { annotationLanes, annotationViews, arcGeometry } from './annotations';
import {
  citedNodeIds,
  currentMatrixRows,
  defaultFindingFilters,
  lensFilter,
  nextFindingSort,
  nodeBadges,
  sortFindings,
  visibleFindings,
} from './model';

const HASH = 'a'.repeat(64);

function finding(
  id: string,
  over: Partial<AcceptedFinding> & { nodes?: [string, string, 'a' | 'b' | 'context'][] } = {},
): AcceptedFinding {
  const {
    nodes = [
      ['n1', 'A.md', 'a'],
      ['n2', 'B.md', 'b'],
    ],
    ...rest
  } = over;
  return {
    id: id.repeat(64).slice(0, 64),
    kind: 'conflict',
    severity: 'warning',
    title: `finding ${id}`,
    rationale: 'r',
    clients: ['claude'],
    rubricRefs: [],
    confidence: 0.5,
    validatedAt: '2026-12-11T10:00:00.000Z',
    runIds: ['run-1'],
    hosts: ['claude'],
    state: 'current',
    citations: nodes.map(([nodeId, path, role]) => ({
      path,
      contentHash: HASH,
      quote: 'q',
      role,
      nodeId,
      start: { offset: 0, line: 1, column: 1 },
      end: { offset: 1, line: 1, column: 2 },
    })),
    ...rest,
  };
}

describe('visibleFindings', () => {
  const all = [
    finding('1', { severity: 'error', clients: ['claude', 'codex'], hosts: ['claude', 'codex'] }),
    finding('2', { severity: 'info', kind: 'duplicate', clients: ['cursor'] }),
    finding('3', { clients: ['codex'] }),
  ];
  const ids = (list: AcceptedFinding[]) => list.map((f) => f.id[0]);

  it('shows everything by default', () => {
    expect(ids(visibleFindings(all, { filters: defaultFindingFilters(), lens: null }))).toEqual([
      '1',
      '2',
      '3',
    ]);
  });

  it('filters by severity, kind and host agreement', () => {
    const f = defaultFindingFilters();
    expect(
      ids(visibleFindings(all, { filters: { ...f, severities: new Set(['error']) }, lens: null })),
    ).toEqual(['1']);
    expect(
      ids(visibleFindings(all, { filters: { ...f, kinds: new Set(['duplicate']) }, lens: null })),
    ).toEqual(['2']);
    expect(
      ids(visibleFindings(all, { filters: { ...f, agreement: 'agreed' }, lens: null })),
    ).toEqual(['1']);
    expect(
      ids(visibleFindings(all, { filters: { ...f, agreement: 'single' }, lens: null })),
    ).toEqual(['2', '3']);
  });

  it('the lens keeps only findings for that client', () => {
    const filters = defaultFindingFilters();
    expect(ids(visibleFindings(all, { filters, lens: 'codex' }))).toEqual(['1', '3']);
    expect(ids(visibleFindings(all, { filters, lens: 'cursor' }))).toEqual(['2']);
  });

  it('hides dismissed findings unless asked', () => {
    const triage = new Map([[all[0]?.id ?? '', { state: 'dismissed' as const }]]);
    const filters = defaultFindingFilters();
    expect(ids(visibleFindings(all, { filters, lens: null, triage }))).toEqual(['2', '3']);
    expect(
      ids(
        visibleFindings(all, { filters: { ...filters, showDismissed: true }, lens: null, triage }),
      ),
    ).toEqual(['1', '2', '3']);
  });
});

function node(id: string, kind: NodeKind, path?: string, engine?: string): AgentNode {
  return {
    id,
    kind,
    name: id,
    attributes: engine ? { engine } : {},
    ...(path ? { source: { path, contentHash: HASH, adapter: 'x' } } : {}),
    supportedOperations: [],
  } as unknown as AgentNode;
}

describe('lensFilter', () => {
  const graph = {
    nodes: [
      node('claude-md', 'instruction', 'CLAUDE.md', 'claude'),
      node('agents-md', 'instruction', 'AGENTS.md', 'shared'),
      node('cursor-mcp', 'mcp-config', '.cursor/mcp.json', 'cursor'),
      node('doc', 'file', 'docs/a.md', 'shared'),
      node('dir', 'directory'),
    ],
    edges: [],
    diagnostics: [],
  } as unknown as AgentGraph;
  const cell = (load: 'always' | 'none' | 'excluded', verified = true) => ({
    load,
    verified,
    dirs: 1,
  });
  const rows: ContextMatrixRow[] = [
    {
      path: 'CLAUDE.md',
      nodeId: 'claude-md',
      kind: 'instruction',
      cells: { claude: cell('always'), codex: cell('none'), cursor: cell('none') },
    },
    {
      path: 'AGENTS.md',
      kind: 'instruction',
      cells: { claude: cell('none'), codex: cell('excluded'), cursor: cell('always') },
    },
  ];

  it('is null without a lens', () => {
    expect(lensFilter(graph, rows, null)).toBeNull();
  });

  const out = (r: ContextMatrixRow[] | null, lens: 'claude' | 'codex' | 'cursor') =>
    [...(lensFilter(graph, r, lens)?.out ?? [])].sort();

  it('dims agent files the client does not load (matrix), and other clients’ engine files', () => {
    expect(out(rows, 'claude')).toEqual(['agents-md', 'cursor-mcp']);
    expect(out(rows, 'codex')).toEqual(['agents-md', 'claude-md', 'cursor-mcp']);
    expect(out(rows, 'cursor')).toEqual(['claude-md']);
  });

  it('keeps an unverified exclusion uncertain, not definitely unread', () => {
    const unverified = rows.map((r) =>
      r.path === 'AGENTS.md' ? { ...r, cells: { ...r.cells, codex: cell('excluded', false) } } : r,
    );
    expect(out(unverified, 'codex')).toEqual(['claude-md', 'cursor-mcp']);
    expect([...(lensFilter(graph, unverified, 'codex')?.uncertain ?? [])]).toEqual(['agents-md']);
  });

  it('uses only a matrix computed for the shown graph version', () => {
    const next = { ...graph };
    expect(currentMatrixRows({ rows }, graph, graph)).toBe(rows);
    // After a rescan, until the refreshed matrix arrives (or when it fails): none.
    expect(currentMatrixRows({ rows }, graph, next)).toBeNull();
    expect(lensFilter(next, currentMatrixRows({ rows }, graph, next), 'codex')).toEqual({
      out: new Set(),
      uncertain: new Set(),
    });
  });

  it('dims nothing while the matrix is not loaded (no engine guess)', () => {
    expect(lensFilter(graph, null, 'claude')).toEqual({ out: new Set(), uncertain: new Set() });
  });
});

describe('nodeBadges', () => {
  it('counts findings per cited node with the worst severity and stale count', () => {
    const badges = nodeBadges([
      finding('1', { severity: 'info' }),
      finding('2', { severity: 'error', state: 'stale' }),
      finding('3', {
        nodes: [
          ['n1', 'A.md', 'a'],
          ['n1', 'A.md', 'b'],
        ],
      }),
    ]);
    expect(badges.get('n1')).toMatchObject({ total: 3, worst: 'error', stale: 1 });
    expect(badges.get('n2')).toMatchObject({ total: 2, worst: 'error', stale: 1 });
  });
});

describe('sortFindings', () => {
  const list = [
    finding('1', { severity: 'info', kind: 'duplicate' }),
    finding('2', { severity: 'error', state: 'stale' }),
    finding('3', { severity: 'warning', hosts: ['claude', 'codex'] }),
  ];
  const order = (key: Parameters<typeof nextFindingSort>[1], dir: 'asc' | 'desc') =>
    sortFindings(list, { key, dir }).map((f) => f.id[0]);

  it('sorts by severity, stale, hosts and kind', () => {
    expect(order('severity', 'desc')).toEqual(['2', '3', '1']);
    expect(order('stale', 'desc')[0]).toBe('2');
    expect(order('hosts', 'desc')[0]).toBe('3');
    expect(order('kind', 'asc')[0]).toBe('2'); // conflict < duplicate; ties by severity
  });

  it('flips on the same key and starts worst-first on a new one', () => {
    expect(nextFindingSort({ key: 'severity', dir: 'desc' }, 'severity')).toEqual({
      key: 'severity',
      dir: 'asc',
    });
    expect(nextFindingSort({ key: 'severity', dir: 'desc' }, 'kind').dir).toBe('asc');
  });
});

describe('annotation overlay', () => {
  it('draws each finding as an edge between its cited nodes (role a first); single-node findings get none', () => {
    const conflict = finding('1', {
      nodes: [
        ['n2', 'B.md', 'b'],
        ['n1', 'A.md', 'a'],
        ['n3', 'C.md', 'context'],
      ],
    });
    const single = finding('2', { nodes: [['n1', 'A.md', 'a']] });
    const views = annotationViews([conflict, single], new Set(['n1', 'n2', 'n3']));
    expect(views.map((v) => [v.source, v.target, v.findingId[0]])).toEqual([
      ['n1', 'n2', '1'],
      ['n1', 'n3', '1'],
      ['n2', 'n3', '1'],
    ]);
    expect(citedNodeIds(conflict)).toEqual(['n2', 'n1', 'n3']);
    // Nodes filtered out of the graph drop their arcs.
    expect(annotationViews([conflict], new Set(['n1', 'n2'])).map((v) => v.id)).toHaveLength(1);
  });

  it('marks stale and agreed findings', () => {
    const [view] = annotationViews(
      [finding('1', { state: 'stale', hosts: ['claude', 'codex'] })],
      new Set(['n1', 'n2']),
    );
    expect(view).toMatchObject({ stale: true, agreed: true });
  });

  it('bows arcs to alternate sides per lane and clips them to the boxes', () => {
    const a = { x: 0, y: 0, w: 40, h: 20 };
    const b = { x: 200, y: 0, w: 40, h: 20 };
    const first = arcGeometry(a, b, 0);
    const second = arcGeometry(a, b, 1);
    expect(first?.mid.y).toBeGreaterThan(0);
    expect(second?.mid.y).toBeLessThan(0);
    expect(first?.d.startsWith('M')).toBe(true);
    const start = Number(first?.d.slice(1).split(',')[0]);
    expect(start).toBeGreaterThan(15); // outside the source box
    expect(arcGeometry(a, a)).toBeNull();
    const lanes = annotationLanes(
      [
        { id: 'x', source: 'n1', target: 'n2' },
        { id: 'y', source: 'n2', target: 'n1' },
        { id: 'z', source: 'n1', target: 'n3' },
      ],
      (id) => id,
    );
    expect([...lanes.values()]).toEqual([0, 1, 0]);
  });

  it('puts the mark beside two close stacked boxes, clear of their captions', () => {
    const upper = { x: 100, y: 0, w: 96, h: 48 };
    const lower = { x: 100, y: 68, w: 96, h: 48 };
    const geo = arcGeometry(upper, lower, 0);
    expect(Math.abs((geo?.mid.x ?? 100) - 100)).toBeGreaterThan(48 + 8);
  });

  it('bows two findings on one pair apart whichever end each cites first', () => {
    const a = { x: 0, y: 0, w: 30, h: 20 };
    const b = { x: 200, y: 40, w: 30, h: 20 };
    // Same lane, either orientation: the same curve.
    expect(arcGeometry(b, a, 0)?.mid).toEqual(arcGeometry(a, b, 0)?.mid);
    // Lanes 0 and 1 with reversed roles still sit on opposite sides.
    const forward = arcGeometry(a, b, 0);
    const reversed = arcGeometry(b, a, 1);
    expect(forward?.mid).not.toEqual(reversed?.mid);
    expect(Math.sign((forward?.mid.y ?? 0) - 20)).toBe(-Math.sign((reversed?.mid.y ?? 0) - 20));
  });
});
