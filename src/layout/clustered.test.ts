import { describe, expect, it } from 'vitest';
import type { NodeKind } from '../core';
import {
  CLUSTER_HEADER,
  createLayoutCache,
  gridColumns,
  layoutClustered,
  structuralKey,
} from './clustered';
import { buildClusterTree, type ClusterNode } from './clusters';
import type { Box } from './dagre';

function node(kind: NodeKind, path: string): ClusterNode & { id: string; name: string } {
  return { id: path, kind, name: path.split('/').pop() ?? path, attributes: { path } };
}

const nodes = [
  node('instruction', 'AGENTS.md'),
  ...Array.from({ length: 12 }, (_, i) => node('agent', `.claude/agents/a${i}.md`)),
  node('file', 'docs/a.md'),
  node('file', 'docs/b.md'),
  node('file', 'docs/c.md'),
];
const edges = [
  { id: 'e1', source: 'docs/a.md', target: 'docs/b.md' },
  { id: 'e2', source: 'AGENTS.md', target: 'docs/c.md' },
  { id: 'loop', source: 'docs/a.md', target: 'docs/a.md' },
];
const graph = { nodes, edges };
const tree = buildClusterTree(nodes);

function inside(inner: Box, outer: Box): boolean {
  return (
    inner.x - inner.w / 2 >= outer.x - outer.w / 2 - 0.5 &&
    inner.x + inner.w / 2 <= outer.x + outer.w / 2 + 0.5 &&
    inner.y - inner.h / 2 >= outer.y - outer.h / 2 - 0.5 &&
    inner.y + inner.h / 2 <= outer.y + outer.h / 2 + 0.5
  );
}

function overlap(a: Box, b: Box): boolean {
  return Math.abs(a.x - b.x) * 2 < a.w + b.w - 0.5 && Math.abs(a.y - b.y) * 2 < a.h + b.h - 0.5;
}

describe('gridColumns', () => {
  it('picks a landscape grid for many equal items', () => {
    const cols = gridColumns(Array.from({ length: 12 }, () => ({ w: 150, h: 50 })));
    expect(cols).toBeGreaterThanOrEqual(3);
    expect(cols).toBeLessThan(12);
  });
});

describe('layoutClustered', () => {
  const result = layoutClustered(graph, tree);

  it('places members inside their cluster, below the header, without overlaps', () => {
    const agents = result.clusters['cluster:.claude/agents'];
    expect(agents).toBeDefined();
    for (const n of nodes.filter((n) => n.id.startsWith('.claude'))) {
      const box = result.nodes[n.id] as Box;
      expect(inside(box, agents as Box)).toBe(true);
      expect(box.y - box.h / 2).toBeGreaterThanOrEqual(
        (agents as Box).y - (agents as Box).h / 2 + CLUSTER_HEADER - 0.5,
      );
    }
    const all = Object.values(result.nodes);
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++)
        expect(overlap(all[i] as Box, all[j] as Box)).toBe(false);
    }
    expect(overlap(result.clusters['cluster:docs'] as Box, agents as Box)).toBe(false);
  });

  it('lays unconnected members out as a wide grid, not one tall column', () => {
    const agents = result.clusters['cluster:.claude/agents'] as Box;
    expect(agents.w).toBeGreaterThan(agents.h);
  });

  it('routes every visible edge, including self-loops and cross-cluster edges', () => {
    expect(Object.keys(result.edges).sort()).toEqual(['e1', 'e2', 'loop']);
    expect(result.edges.e2?.points).toHaveLength(2);
  });

  it('collapses a cluster into one box; its edges end there and inner edges hide', () => {
    const collapsed = layoutClustered(graph, tree, { collapsed: new Set(['cluster:docs']) });
    const docs = collapsed.clusters['cluster:docs'] as Box & { collapsed: boolean };
    expect(docs.collapsed).toBe(true);
    expect(collapsed.nodes['docs/a.md']).toBeUndefined();
    expect(collapsed.hiddenIn['docs/a.md']).toBe('cluster:docs');
    expect(collapsed.edges.e1).toBeUndefined();
    expect(collapsed.edges.loop).toBeUndefined();
    const route = collapsed.edges.e2?.points ?? [];
    const end = route[route.length - 1];
    expect(end && Math.abs(end.x - docs.x) <= docs.w / 2 + 0.5).toBe(true);
  });

  it('keeps pins and grows the cluster around a dragged member', () => {
    const pinned = { 'docs/c.md': { x: 5000, y: 4000 } };
    const moved = layoutClustered(graph, tree, { pinned });
    expect(moved.nodes['docs/c.md']).toMatchObject({ x: 5000, y: 4000 });
    expect(inside(moved.nodes['docs/c.md'] as Box, moved.clusters['cluster:docs'] as Box)).toBe(
      true,
    );
    expect(moved.edges.e2?.points).toHaveLength(2);
  });

  it('never lets a cluster grown around a pin overlap its siblings (4-cluster repro)', () => {
    const sizes = { a: 2, b: 6, c: 3, d: 9 };
    const four = Object.entries(sizes).flatMap(([dir, n]) =>
      Array.from({ length: n }, (_, i) => node('file', `${dir}/f${i}.md`)),
    );
    const fourGraph = { nodes: four, edges: [] };
    const fourTree = buildClusterTree(four);
    const before = layoutClustered(fourGraph, fourTree);
    const dirs = Object.keys(sizes);
    for (const pinDir of dirs) {
      // Pin a member where it is now, then collapse an unrelated directory: the others reflow.
      const id = `${pinDir}/f0.md`;
      const at = before.nodes[id] as Box;
      const pinned = { [id]: { x: at.x, y: at.y } };
      for (const other of dirs.filter((d) => d !== pinDir)) {
        const after = layoutClustered(fourGraph, fourTree, {
          pinned,
          collapsed: new Set([`cluster:${other}`]),
        });
        expect(after.nodes[id]).toMatchObject(pinned[id] as object);
        const boxes = Object.values(after.clusters);
        for (const [i, x] of boxes.entries()) {
          for (const y of boxes.slice(i + 1)) expect(overlap(x, y)).toBe(false);
        }
        for (const [nodeId, box] of Object.entries(after.nodes)) {
          if (nodeId === id) continue;
          const own = `cluster:${nodeId.split('/')[0]}`;
          for (const c of boxes) if (c.id !== own) expect(overlap(box, c)).toBe(false);
        }
      }
    }
  });

  it('does not pile up reserved room for a pin left of a lone root cluster', () => {
    const lone = Array.from({ length: 4 }, (_, i) => node('file', `a/f${i}.md`));
    const loneTree = buildClusterTree(lone);
    const base = layoutClustered({ nodes: lone, edges: [] }, loneTree).clusters['cluster:a'] as Box;
    const pinned = { 'a/f0.md': { x: base.x - base.w / 2 - 300, y: base.y } };
    const after = layoutClustered({ nodes: lone, edges: [] }, loneTree, { pinned });
    const box = after.clusters['cluster:a'] as Box;
    expect(inside(after.nodes['a/f0.md'] as Box, box)).toBe(true);
    // Grown by about the pin's distance once, not once per pass.
    const pinW = (after.nodes['a/f0.md'] as Box).w;
    expect(box.w).toBeLessThanOrEqual(base.w + 300 + pinW / 2 + 24);
  });

  it('lays out a 5,000-node cluster without edges quickly (bounded grid search)', () => {
    const many = Array.from({ length: 5000 }, (_, i) => node('file', `big/f${i}.md`));
    const manyTree = buildClusterTree(many);
    const start = performance.now();
    const out = layoutClustered({ nodes: many, edges: [] }, manyTree);
    const ms = performance.now() - start;
    expect(Object.keys(out.nodes)).toHaveLength(5000);
    const box = out.clusters['cluster:big'] as Box;
    expect(box.w / box.h).toBeGreaterThan(0.5);
    expect(ms).toBeLessThan(800);
  });

  it('honours visible ids and is deterministic', () => {
    const visibleIds = new Set(['AGENTS.md', 'docs/a.md', 'docs/b.md']);
    const small = buildClusterTree(nodes.filter((n) => visibleIds.has(n.id)));
    const a = layoutClustered(graph, small, { visibleIds });
    expect(Object.keys(a.nodes).sort()).toEqual([...visibleIds].sort());
    expect(layoutClustered(graph, small, { visibleIds })).toEqual(a);
  });
});

describe('incremental layout (cache)', () => {
  /** Ten directories of five unconnected files each plus a chain in one of them. */
  const many = Array.from({ length: 10 }, (_, d) =>
    Array.from({ length: 5 }, (_, i) => node('file', `dir${d}/f${i}.md`)),
  ).flat();
  const chain = [
    { id: 'c1', source: 'dir0/f0.md', target: 'dir0/f1.md' },
    { id: 'c2', source: 'dir0/f1.md', target: 'dir0/f2.md' },
  ];

  it('gives the same layout as an uncached run', () => {
    const t = buildClusterTree(many);
    const cache = createLayoutCache();
    const first = layoutClustered({ nodes: many, edges: chain }, t, { cache });
    const again = layoutClustered({ nodes: many, edges: chain }, t, { cache });
    expect(again).toEqual(first);
    expect(again).toEqual(layoutClustered({ nodes: many, edges: chain }, t));
  });

  it('re-lays out only the changed cluster and its ancestors', () => {
    const t = buildClusterTree(many);
    const cache = createLayoutCache();
    layoutClustered({ nodes: many, edges: chain }, t, { cache });
    const before = { ...cache.stats };
    // One file added to dir7: only dir7 and the top level are new structures.
    const grown = [...many, node('file', 'dir7/f5.md')];
    const changed = layoutClustered({ nodes: grown, edges: chain }, buildClusterTree(grown), {
      cache,
    });
    const misses = cache.stats.misses - before.misses;
    const hits = cache.stats.hits - before.hits;
    // Per tried grid aspect: dir7 + top level miss; the 9 other clusters hit.
    expect(misses).toBeLessThanOrEqual(2 * 5);
    expect(hits).toBeGreaterThanOrEqual(9 * 5);
    expect(changed).toEqual(
      layoutClustered({ nodes: grown, edges: chain }, buildClusterTree(grown)),
    );
  });

  it('misses when only the edges inside a cluster change', () => {
    const t = buildClusterTree(many);
    const cache = createLayoutCache();
    layoutClustered({ nodes: many, edges: chain }, t, { cache });
    const before = cache.stats.misses;
    const rewired = [{ id: 'c3', source: 'dir0/f3.md', target: 'dir0/f4.md' }];
    const next = layoutClustered({ nodes: many, edges: rewired }, t, { cache });
    expect(cache.stats.misses).toBeGreaterThan(before);
    expect(next).toEqual(layoutClustered({ nodes: many, edges: rewired }, t));
  });

  it('keeps at most `limit` entries', () => {
    const cache = createLayoutCache(3);
    layoutClustered({ nodes: many, edges: chain }, buildClusterTree(many), { cache });
    expect(cache.entries.size).toBeLessThanOrEqual(3);
  });

  it('keys structure unambiguously', () => {
    expect(structuralKey('g', 1, [['a', 'b']])).toBe(structuralKey('g', 1, [['a', 'b']]));
    expect(structuralKey('g', 1, [['a', 'b']])).not.toBe(structuralKey('g', 1, [['b', 'a']]));
    // Separators inside ids cannot fake another structure.
    expect(structuralKey('g', 1, [['a\u0000b']])).not.toBe(structuralKey('g', 1, [['a', 'b']]));
    expect(structuralKey('g', 1, [['a,b']])).not.toBe(structuralKey('g', 1, [['a', 'b']]));
  });

  it('promotes Dagre blocks on hits too (shared LRU)', () => {
    const cache = createLayoutCache();
    layoutClustered({ nodes: many, edges: chain }, buildClusterTree(many), { cache });
    const keys = () => [...cache.entries.keys()];
    const dagre = keys().find((k) => k.startsWith('["d"'));
    if (!dagre) throw new Error('no Dagre block cached');
    const firstGroup = keys().find((k) => k.startsWith('["g"'));
    // dir0 gains a lone file: its group misses, its Dagre chain is reused and promoted.
    const grown = [...many, node('file', 'dir0/f9.md')];
    layoutClustered({ nodes: grown, edges: chain }, buildClusterTree(grown), { cache });
    const order = keys();
    expect(order.indexOf(dagre)).toBeGreaterThan(order.indexOf(firstGroup ?? ''));
    expect(order.filter((k) => k.startsWith('["d"'))).toEqual([dagre]);
  });
});
