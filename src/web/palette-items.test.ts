import { describe, expect, it } from 'vitest';
import type { AgentNode } from '../core';
import { buildClusterTree } from '../layout';
import { defaultFilters } from './model';
import { rankPalette } from './palette';
import { paletteItems } from './palette-items';

function node(path: string): AgentNode {
  return {
    id: `file:${path}`,
    kind: 'file',
    name: path.split('/').pop() ?? path,
    attributes: { path },
    diagnostics: [],
  };
}

describe('paletteItems', () => {
  const nodes = [node('docs/a.md'), node('docs/b.md'), node('README.md')];
  const tree = buildClusterTree(nodes);
  const base = {
    nodes,
    tree,
    collapsed: new Set<string>(),
    kinds: ['file' as const],
    filters: defaultFilters(),
    themeLabel: 'Theme: system',
    pinnedSelection: null,
  };

  it('lists files hidden by the filters too, marked as such', () => {
    const items = paletteItems({ ...base, visibleIds: new Set(['file:docs/a.md']) });
    const hidden = items.find((i) => i.id === 'node:file:README.md');
    expect(hidden?.detail).toBe('README.md · hidden by filters');
    expect(items.find((i) => i.id === 'node:file:docs/a.md')?.detail).toBe('docs/a.md');
  });

  it('offers the exports (dialog, SVG, PNG, graph JSON), found by "export"', () => {
    const items = paletteItems(base);
    const ids = items.map((i) => i.id);
    for (const id of ['cmd:export', 'cmd:export-svg', 'cmd:export-png', 'cmd:export-json']) {
      expect(ids).toContain(id);
    }
    expect(rankPalette(items, 'export png')[0]?.id).toBe('cmd:export-png');
  });

  it('offers files, directories, commands and filters', () => {
    const ids = paletteItems(base).map((i) => i.id);
    expect(ids).toContain('node:file:docs/a.md');
    expect(ids).toContain('dir:cluster:docs');
    expect(ids).toContain('cmd:theme');
    expect(ids).toContain('kind:file');
    expect(ids).toContain('engine:claude');
    expect(ids).not.toContain('cmd:unpin');
    expect(ids).not.toContain('cmd:clear-search');
  });

  it('labels toggles by their current state', () => {
    const items = paletteItems({
      ...base,
      collapsed: new Set(['cluster:docs']),
      pinnedSelection: 'file:docs/a.md',
      filters: { ...defaultFilters(), showInferred: true, search: 'x' },
    });
    const label = (id: string) => items.find((i) => i.id === id)?.label;
    expect(label('dir:cluster:docs')).toBe('Expand docs/');
    expect(label('cmd:inferred')).toBe('Hide inferred edges');
    expect(label('cmd:unpin')).toBe('Unpin selected node');
    expect(label('cmd:clear-search')).toBe('Clear search');
  });

  it('finds a file by path through the ranking', () => {
    expect(rankPalette(paletteItems(base), 'docs b')[0]?.id).toBe('node:file:docs/b.md');
    expect(rankPalette(paletteItems(base), 'theme')[0]?.id).toBe('cmd:theme');
  });

  it('offers view switches, client lenses and context directories, marking the current one', () => {
    const items = paletteItems({
      ...base,
      view: 'context',
      contextClient: 'codex',
      contextDirs: ['.', 'packages/api'],
    });
    const item = (id: string) => items.find((i) => i.id === id);
    expect(item('view:matrix')?.label).toBe('Switch view: Client matrix');
    expect(item('view:context')?.detail).toBe('current');
    expect(item('lens:codex')?.detail).toBe('current');
    expect(item('lens:claude')?.detail).toBeUndefined();
    expect(item('ctxdir:packages/api')?.label).toBe('Context stack at packages/api/');
    expect(rankPalette(items, 'switch view')[0]?.id.startsWith('view:')).toBe(true);
    expect(rankPalette(items, 'lens cursor')[0]?.id).toBe('lens:cursor');
  });
});
