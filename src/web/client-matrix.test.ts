import { describe, expect, it } from 'vitest';
import type { ContextMatrixCell, ContextMatrixRow } from '../analysis/schema';
import {
  cellRank,
  cellText,
  divergent,
  divergentNames,
  fileIdentity,
  filterMatrix,
  gridStep,
  loadedByText,
  nextSort,
  ringArc,
  ringSegments,
  sortMatrix,
} from './client-matrix';
import { CLIENT_LABELS } from './context-model';

const none: ContextMatrixCell = { load: 'none', verified: false, dirs: 0 };
const always: ContextMatrixCell = { load: 'always', verified: true, dirs: 2 };
const alwaysU: ContextMatrixCell = { load: 'always', verified: false, dirs: 1, note: 'why' };
const onTrigger: ContextMatrixCell = { load: 'conditional', verified: false, dirs: 1 };

function row(
  path: string,
  cells: Partial<ContextMatrixRow['cells']>,
  bytes?: number,
): ContextMatrixRow {
  return {
    path,
    nodeId: `n:${path}`,
    kind: 'instruction',
    ...(bytes === undefined ? {} : { bytes }),
    cells: { claude: none, codex: none, cursor: none, ...cells },
  };
}

const rows = [
  row('b.md', { claude: always, codex: always, cursor: always }, 300),
  row('a.md', { claude: alwaysU }, 100),
  row('c.md', { cursor: onTrigger }),
];

describe('matrix model', () => {
  it('ranks cells: load first, verified above unverified', () => {
    expect([none, onTrigger, alwaysU, always].map(cellRank)).toEqual([0, 4, 6, 7]);
  });

  it('sorts by path, size, client and disagreement; ties by path', () => {
    expect(sortMatrix(rows, { key: 'path', dir: 'asc' }).map((r) => r.path)).toEqual([
      'a.md',
      'b.md',
      'c.md',
    ]);
    expect(sortMatrix(rows, { key: 'path', dir: 'desc' }).map((r) => r.path)).toEqual([
      'c.md',
      'b.md',
      'a.md',
    ]);
    expect(sortMatrix(rows, { key: 'size', dir: 'desc' }).map((r) => r.path)).toEqual([
      'b.md',
      'a.md',
      'c.md',
    ]);
    expect(sortMatrix(rows, { key: 'claude', dir: 'desc' }).map((r) => r.path)).toEqual([
      'b.md',
      'a.md',
      'c.md',
    ]);
    expect(sortMatrix(rows, { key: 'divergence', dir: 'desc' }).map((r) => r.path)).toEqual([
      'a.md',
      'c.md',
      'b.md',
    ]);
  });

  it('flips the direction on the same key; a new key starts descending (text ascending)', () => {
    expect(nextSort({ key: 'path', dir: 'asc' }, 'path')).toEqual({ key: 'path', dir: 'desc' });
    expect(nextSort({ key: 'path', dir: 'asc' }, 'codex')).toEqual({ key: 'codex', dir: 'desc' });
    expect(nextSort({ key: 'codex', dir: 'desc' }, 'kind')).toEqual({ key: 'kind', dir: 'asc' });
  });

  it('filters by search text and disagreement', () => {
    expect(divergent(rows[0] as ContextMatrixRow)).toBe(false);
    expect(divergent(rows[1] as ContextMatrixRow)).toBe(true);
    expect(filterMatrix(rows, ' A.MD ', false).map((r) => r.path)).toEqual(['a.md']);
    expect(filterMatrix(rows, '', true).map((r) => r.path)).toEqual(['a.md', 'c.md']);
  });

  it('describes a cell in words', () => {
    expect(cellText('Claude', none)).toBe('Claude: not loaded');
    expect(cellText('Codex', always)).toBe('Codex: always, in 2 directories');
    expect(cellText('Claude', alwaysU)).toBe('Claude: always, unverified, in 1 directory. why');
  });

  it('moves the grid focus with arrows, Home / End and Page keys, clamped', () => {
    const size = { rows: 30, cols: 6 };
    expect(gridStep({ row: 0, col: 0 }, 'ArrowUp', size)).toEqual({ row: 0, col: 0 });
    expect(gridStep({ row: 0, col: 0 }, 'ArrowDown', size)).toEqual({ row: 1, col: 0 });
    expect(gridStep({ row: 3, col: 5 }, 'ArrowRight', size)).toEqual({ row: 3, col: 5 });
    expect(gridStep({ row: 3, col: 2 }, 'Home', size)).toEqual({ row: 3, col: 0 });
    expect(gridStep({ row: 3, col: 2 }, 'End', size, true)).toEqual({ row: 29, col: 5 });
    expect(gridStep({ row: 25, col: 2 }, 'PageDown', size)).toEqual({ row: 29, col: 2 });
    expect(gridStep({ row: 0, col: 0 }, 'x', size)).toBeNull();
    expect(gridStep({ row: 0, col: 0 }, 'ArrowDown', { rows: 0, cols: 6 })).toBeNull();
  });
});

describe('multi-client rings', () => {
  it('one fixed slot per client, only for nodes some client loads or excludes', () => {
    const segments = ringSegments([...rows, row('d.md', {})]);
    expect(segments.has('n:d.md')).toBe(false);
    expect(segments.get('n:a.md')?.map((s) => [s.client, s.state])).toEqual([
      ['claude', 'unverified'],
      ['codex', 'none'],
      ['cursor', 'none'],
    ]);
    expect(segments.get('n:b.md')?.every((s) => s.state === 'verified')).toBe(true);
    // Excluded is its own state (on disk, not loaded), distinct from not present.
    const excluded = ringSegments([
      row('e.md', { codex: { load: 'excluded', verified: true, dirs: 1 } }),
    ]).get('n:e.md');
    expect(excluded?.map((s) => s.state)).toEqual(['none', 'excluded', 'none']);
    expect(loadedByText(excluded, CLIENT_LABELS)).toBe('Codex (excluded)');
  });

  it('draws slot arcs clockwise from 12 o’clock with gaps', () => {
    expect(ringArc(0, 0, 10, 0, 3)).toBe('M0.8,-9.97 A10,10 0 0 1 9.03,4.29');
    expect(ringArc(0, 0, 10, 0, 1).includes(' 0 1 1 ')).toBe(true);
  });

  it('says who loads a node', () => {
    const segments = ringSegments(rows).get('n:a.md');
    expect(loadedByText(segments, CLIENT_LABELS)).toBe('Claude (always, unverified)');
    expect(loadedByText(undefined, CLIENT_LABELS)).toBeNull();
  });
});

describe('divergence by name', () => {
  const always: ContextMatrixCell = { load: 'always', verified: true, dirs: 1 };
  const skillRow = (path: string, cells: Partial<ContextMatrixRow['cells']>) => ({
    ...row(path, cells),
    kind: 'skill' as const,
  });

  it('groups a skill’s per-client copies by folder name', () => {
    expect(fileIdentity(skillRow('.claude/skills/add-test/SKILL.md', {}))).toBe('skill:add-test');
    expect(fileIdentity(row('AGENTS.md', {}))).toBe('AGENTS.md');
    const all = [
      skillRow('.claude/skills/add-test/SKILL.md', { claude: always }),
      skillRow('.agents/skills/add-test/SKILL.md', { codex: always, cursor: always }),
      skillRow('.claude/skills/solo/SKILL.md', { claude: always }),
      row('AGENTS.md', { claude: always, codex: always, cursor: always }),
    ];
    expect(all.filter(divergent)).toHaveLength(3);
    // add-test is loaded by all three once its copies are merged; solo is not.
    expect(divergentNames(all)).toBe(1);
  });
});
