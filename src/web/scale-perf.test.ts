import { describe, expect, it } from 'vitest';
import { MemoryFileSource } from '../core';
import { buildClusterTree, createLayoutCache, layoutClustered } from '../layout';
import { scan } from '../scanner';
import { syntheticRepoFiles } from '../test-support/synthetic-repo';
import { drawScene, readTokens } from './canvas-draw';
import { buildScene, chooseRenderer } from './canvas-scene';
import { fitTransform } from './graph-nav';
import { layoutBounds } from './graph-render';

/**
 * Scale budget (UI5): layout + first canvas render of a ~2,000-node synthetic repository.
 * Locally this takes well under a second; the bound is generous so a slow shared CI runner
 * never flakes, while an accidental quadratic step (tens of seconds) still fails.
 */
const SCALE_BUDGET_MS = 8000;
const NODES = 2000;
/**
 * Vitest's own deadline per test, well above the budget: a slow run fails on the budget
 * assertion with its timing, never on the 5 s default timeout first.
 */
const TEST_TIMEOUT_MS = SCALE_BUDGET_MS * 4;

/** Context stub: every drawing call is a no-op (measures the scene walk, not a rasterizer). */
function nullContext(): CanvasRenderingContext2D {
  const state: Record<string, unknown> = {};
  return new Proxy(state, {
    get: (t, prop: string) =>
      prop in t
        ? t[prop]
        : prop === 'measureText'
          ? (s: string) => ({ width: s.length * 7 })
          : () => {},
    set: (t, prop: string, value) => {
      t[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

describe(`scale: ${NODES} nodes`, async () => {
  const graph = await scan(
    new MemoryFileSource(syntheticRepoFiles({ files: NODES }), { id: 'memory:synthetic' }),
  );

  it(
    `lays out and draws the first canvas frame within ${SCALE_BUDGET_MS} ms`,
    () => {
      expect(graph.nodes.length).toBeGreaterThanOrEqual(NODES);
      const started = performance.now();
      const tree = buildClusterTree(graph.nodes);
      const layout = layoutClustered(graph, tree, { cache: createLayoutCache() });
      const laidOut = performance.now();
      expect(chooseRenderer(Object.keys(layout.nodes).length)).toBe('canvas');
      const scene = buildScene({
        nodes: graph.nodes,
        edges: graph.edges,
        layout,
        clusterOf: tree.clusterOf,
        matches: null,
        focusIds: null,
        selectedId: null,
        severities: new Map(),
        flowEdgeIds: new Set(),
      });
      const bounds = layoutBounds(layout);
      if (!bounds) throw new Error('empty layout');
      const fit = fitTransform(bounds, 1600, 1000);
      const tokens = readTokens(() => '#888888');
      const stats = drawScene(
        nullContext(),
        scene,
        { ...fit, width: 1600, height: 1000, dpr: 2 },
        { tokens, hatch: null, path: (d) => d as unknown as Path2D, labelCache: new Map() },
      );
      const total = performance.now() - started;
      console.log(
        `scale: ${graph.nodes.length} nodes, ${graph.edges.length} edges; layout ${Math.round(laidOut - started)} ms, ` +
          `scene + first draw ${Math.round(total - (laidOut - started))} ms, total ${Math.round(total)} ms`,
      );
      expect(stats.nodes).toBe(scene.nodes.length);
      expect(total).toBeLessThan(SCALE_BUDGET_MS);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    're-lays out only what a filter change touched',
    () => {
      const cache = createLayoutCache();
      const all = buildClusterTree(graph.nodes);
      const cold0 = performance.now();
      layoutClustered(graph, all, { cache });
      const cold = performance.now() - cold0;
      // Hide one package's subagent: one small cluster (and its ancestors) changes.
      const hidden = graph.nodes.find((n) => n.kind === 'agent');
      const visibleIds = new Set(graph.nodes.filter((n) => n !== hidden).map((n) => n.id));
      const before = { ...cache.stats };
      const warm0 = performance.now();
      layoutClustered(graph, buildClusterTree(graph.nodes.filter((n) => visibleIds.has(n.id))), {
        visibleIds,
        cache,
      });
      const warm = performance.now() - warm0;
      const hits = cache.stats.hits - before.hits;
      const misses = cache.stats.misses - before.misses;
      console.log(
        `scale: relayout after a filter change ${Math.round(warm)} ms (cold ${Math.round(cold)} ms), ` +
          `${hits} cached groups reused, ${misses} recomputed`,
      );
      expect(hits).toBeGreaterThan(misses * 10);
    },
    TEST_TIMEOUT_MS,
  );
});
