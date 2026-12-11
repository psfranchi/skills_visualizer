import { describe, expect, it } from 'vitest';
import type { AgentEdge, AgentNode } from '../core';
import type { LayoutResult } from '../layout';
import {
  CANVAS_TOKENS,
  coveredClusters,
  type DrawEnv,
  drawScene,
  edgeAlpha,
  nodeAlpha,
  readTokens,
  summaryClusters,
  type Tokens,
  visibleRect,
} from './canvas-draw';
import { buildScene, type SceneEdge, type SceneNode } from './canvas-scene';
import type { RenderInput } from './graph-render';
import { SUMMARY_BELOW } from './semantic-zoom';

/** Context stub that records style assignments and text draws. */
function recorder() {
  const styles: unknown[] = [];
  const texts: string[] = [];
  const calls: string[] = [];
  const target: Record<string, unknown> = {};
  const ctx = new Proxy(target, {
    get(_t, prop: string) {
      if (prop in target) return target[prop];
      if (prop === 'measureText') return (text: string) => ({ width: text.length * 7 });
      return (...args: unknown[]) => {
        calls.push(prop);
        if (prop === 'fillText' || prop === 'strokeText') texts.push(String(args[0]));
      };
    },
    set(_t, prop: string, value) {
      if (prop === 'fillStyle' || prop === 'strokeStyle') styles.push(value);
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, styles, texts, calls };
}

const tokens = readTokens((name) => `tok(${name})`) as Tokens;
const env = (): DrawEnv => ({
  tokens,
  path: (d) => ({ d }) as unknown as Path2D,
  hatch: 'hatch-pattern',
  labelCache: new Map(),
});

function node(id: string, kind: AgentNode['kind']): AgentNode {
  return {
    id,
    kind,
    name: `${id}-name`,
    source: { path: `${id}.md` },
    attributes: { description: 'A description long enough to wrap onto the card.' },
  } as unknown as AgentNode;
}

const nodes = [node('a', 'skill'), node('b', 'rule'), node('c', 'file'), node('far', 'agent')];
const edges = [
  { id: 'ab', source: 'a', target: 'b', relation: 'references', evidence: 'derived' },
  { id: 'bc', source: 'b', target: 'c', relation: 'references', evidence: 'explicit' },
] as AgentEdge[];
const layout: LayoutResult = {
  nodes: {
    a: { x: 0, y: 0, w: 120, h: 50 },
    b: { x: 300, y: 0, w: 120, h: 50 },
    c: { x: 600, y: 0, w: 120, h: 50 },
    far: { x: 50_000, y: 50_000, w: 120, h: 50 },
  },
  edges: {
    ab: {
      points: [
        { x: 60, y: 0 },
        { x: 240, y: 0 },
      ],
    },
    bc: {
      points: [
        { x: 360, y: 0 },
        { x: 540, y: 0 },
      ],
    },
  },
};
const input: RenderInput = {
  nodes,
  edges,
  layout,
  matches: null,
  focusIds: null,
  selectedId: 'a',
  severities: new Map([['b', 'error']]),
  flowEdgeIds: new Set(),
  staleNodeIds: new Set(['c']),
  pinnedIds: new Set(['b']),
  findingBadges: new Map([['b', { total: 2, worst: 'warning', stale: 1, findingIds: ['x', 'y'] }]]),
  clusters: [
    {
      box: {
        id: 'cluster:x',
        label: 'x',
        depth: 1,
        collapsed: false,
        size: 3,
        x: 300,
        y: 0,
        w: 800,
        h: 200,
      },
      summary: {
        size: 3,
        issues: 1,
        counts: { error: 1 },
        kinds: [],
        worst: 'error',
        directWorst: 'error',
      },
      parent: null,
      path: 'x',
    },
  ],
};
const view = { k: 1, x: 100, y: 300, width: 1200, height: 800, dpr: 2 };

describe('drawScene', () => {
  it('paints only with theme tokens (and the stale hatch), never colour literals', () => {
    const { ctx, styles } = recorder();
    drawScene(ctx, buildScene(input), view, env());
    const allowed = new Set<unknown>([...Object.values(tokens), 'hatch-pattern']);
    expect(styles.length).toBeGreaterThan(10);
    expect(styles.filter((s) => !allowed.has(s))).toEqual([]);
  });

  it('culls what lies outside the view', () => {
    const { ctx } = recorder();
    const stats = drawScene(ctx, buildScene(input), view, env());
    expect(stats.nodes).toBe(3);
    expect(stats.clusters).toBe(1);
  });

  it('leaves the selection edges to the SVG overlay', () => {
    const { ctx } = recorder();
    // `ab` touches the selection (`a`): only `bc` is drawn on the canvas.
    expect(drawScene(ctx, buildScene(input), view, env()).edges).toBe(1);
  });

  it('draws names at mid zoom, none far away, cards and edge labels close up', () => {
    const mid = recorder();
    drawScene(mid.ctx, buildScene(input), view, env());
    expect(mid.texts).toContain('a-name');
    const far = recorder();
    const farStats = drawScene(far.ctx, buildScene(input), { ...view, k: 0.2 }, env());
    expect(farStats.level).toBe('far');
    expect(far.texts.some((t) => t.endsWith('-name'))).toBe(false);
    const close = recorder();
    drawScene(close.ctx, buildScene(input), { ...view, k: 2 }, env());
    expect(close.texts.some((t) => t.includes('description'))).toBe(true);
  });

  it('draws the finding badge and severity glyph', () => {
    const { ctx, texts } = recorder();
    drawScene(ctx, buildScene(input), view, env());
    expect(texts).toContain('AI ! 2');
    expect(texts).toContain('×');
  });
});

describe('alphas', () => {
  const base = buildScene(input).byId.get('a') as SceneNode;
  it('fades nodes like the SVG classes', () => {
    expect(nodeAlpha({ ...base, selected: false }, 'mid')).toBe(1);
    expect(nodeAlpha({ ...base, selected: false, dimmed: true }, 'mid')).toBe(0.2);
    expect(nodeAlpha({ ...base, selected: false }, 'far')).toBe(0.6);
    expect(nodeAlpha({ ...base, lensOut: true }, 'mid')).toBe(0.28);
    expect(nodeAlpha({ ...base, lensOut: true, dimmed: true }, 'mid')).toBe(0.12);
    expect(nodeAlpha({ ...base, lensUncertain: true }, 'mid')).toBe(0.6);
  });

  it('fades edges like the SVG classes', () => {
    const e = buildScene(input).edges[1] as SceneEdge;
    expect(edgeAlpha(e, 'close')).toBe(e.style.opacity);
    expect(edgeAlpha({ ...e, dimmed: true }, 'close')).toBe(0.1);
    expect(edgeAlpha(e, 'far')).toBe(0.25);
    expect(edgeAlpha({ ...e, crossCluster: true }, 'mid')).toBeCloseTo(e.style.opacity * 0.55);
  });
});

describe('tokens and view', () => {
  it('reads every token, with a neutral fallback for a missing one', () => {
    const t = readTokens((name) => (name === '--edge' ? '' : ' #123456 '));
    expect(Object.keys(t)).toHaveLength(CANVAS_TOKENS.length);
    expect(t.accent).toBe('#123456');
    expect(t.edge).toBe('gray');
  });

  it('maps the camera to the visible graph rectangle', () => {
    expect(visibleRect({ k: 2, x: -100, y: 0, width: 400, height: 200, dpr: 1 }, 0)).toEqual({
      x0: 50,
      y0: -0,
      x1: 250,
      y1: 100,
    });
  });
});

describe('directory summaries (far zoom)', () => {
  const cluster = (id: string, parent: string | null, x: number, w = 2000, collapsed = false) => ({
    box: { id, label: id, depth: parent ? 1 : 0, collapsed, size: 9, x, y: 0, w, h: 1200 },
    summary: {
      size: 9,
      issues: 0,
      counts: {},
      kinds: [],
      worst: null,
      directWorst: null,
    },
    parent,
    path: id,
  });
  const all = { x0: -1e6, y0: -1e6, x1: 1e6, y1: 1e6 };

  it('summarises the topmost groups, descending through a lone top folder', () => {
    const tree = [
      cluster('packages', null, 0, 9000),
      cluster('api', 'packages', -2000),
      cluster('web', 'packages', 2000),
    ];
    expect(summaryClusters(tree as never, all).map((c) => c.box.id)).toEqual(['api', 'web']);
    const two = [cluster('a', null, -3000), cluster('b', null, 3000), cluster('a1', 'a', -3000)];
    expect(summaryClusters(two as never, all).map((c) => c.box.id)).toEqual(['a', 'b']);
    // A collapsed lone folder is its own summary; out-of-view groups are left out.
    const folded = [cluster('packages', null, 0, 9000, true), cluster('api', 'packages', 0)];
    expect(summaryClusters(folded as never, all).map((c) => c.box.id)).toEqual(['packages']);
    const view = { x0: 1000, y0: -10, x1: 5000, y1: 10 };
    expect(summaryClusters(two as never, view).map((c) => c.box.id)).toEqual(['b']);
  });

  it('draws readable summaries only below SUMMARY_BELOW', () => {
    const scene = buildScene({
      ...input,
      clusters: [cluster('api', null, -2000), cluster('web', null, 2000)] as never,
    });
    const view = (k: number) => ({ k, x: 800, y: 500, width: 1600, height: 1000, dpr: 1 });
    const far = recorder();
    const stats = drawScene(far.ctx, scene, view(SUMMARY_BELOW * 0.8), env());
    expect(stats.summaries).toBe(2);
    expect(far.texts).toEqual(expect.arrayContaining(['api', 'web', '9 nodes']));
    expect(stats.summarized).toEqual(['api', 'web']);
    const near = recorder();
    const zoomedIn = drawScene(near.ctx, scene, view(SUMMARY_BELOW * 1.2), env());
    expect(zoomedIn.summaries).toBe(0);
    expect(zoomedIn.summarized).toEqual([]);
  });

  it('leaves groups without a pill (too small, collapsed and short) out of the summarized set', () => {
    const scene = buildScene({
      ...input,
      clusters: [
        cluster('api', null, -2000),
        {
          ...cluster('tiny', null, 2000, 60),
          box: { ...cluster('tiny', null, 2000, 60).box, h: 58, collapsed: true },
        },
      ] as never,
    });
    const view = { k: SUMMARY_BELOW * 0.8, x: 800, y: 500, width: 1600, height: 1000, dpr: 1 };
    expect(drawScene(recorder().ctx, scene, view, env()).summarized).toEqual(['api']);
  });

  it('covers the summarized groups and everything inside them', () => {
    const tree = [
      cluster('packages', null, 0),
      cluster('api', 'packages', 0),
      cluster('api-src', 'api', 0),
      cluster('web', 'packages', 0),
      cluster('docs', null, 0),
    ];
    expect([...coveredClusters(tree as never, ['api'])].sort()).toEqual(['api', 'api-src']);
    expect([...coveredClusters(tree as never, ['packages'])].sort()).toEqual([
      'api',
      'api-src',
      'packages',
      'web',
    ]);
    expect(coveredClusters(tree as never, []).size).toBe(0);
  });
});
