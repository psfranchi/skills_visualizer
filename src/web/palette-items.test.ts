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
});
