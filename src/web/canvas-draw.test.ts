import { describe, expect, it } from 'vitest';
import type { AgentEdge, AgentNode } from '../core';
import type { LayoutResult } from '../layout';
import {
  CANVAS_TOKENS,
  type DrawEnv,
  drawScene,
  edgeAlpha,
  nodeAlpha,
  readTokens,
  type Tokens,
  visibleRect,
} from './canvas-draw';
import { buildScene, type SceneEdge, type SceneNode } from './canvas-scene';
import type { RenderInput } from './graph-render';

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
