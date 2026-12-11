import { describe, expect, it } from 'vitest';
import type { AgentEdge, AgentNode } from '../core';
import type { LayoutResult } from '../layout';
import {
  buildHitIndex,
  buildScene,
  CANVAS_THRESHOLD,
  chooseRenderer,
  createFrameScheduler,
  eventClientPoint,
  hitTest,
  moveSceneNode,
  parseRendererOverride,
  touchCount,
} from './canvas-scene';
import type { RenderInput } from './graph-render';

function node(id: string, kind: AgentNode['kind'] = 'skill'): AgentNode {
  return {
    id,
    kind,
    name: id,
    source: { path: `${id}.md` },
    attributes: {},
  } as unknown as AgentNode;
}

function edge(id: string, source: string, target: string): AgentEdge {
  return {
    id,
    source,
    target,
    relation: 'references',
    evidence: 'explicit',
    explanation: 'test',
  } as AgentEdge;
}

const nodes = [node('a'), node('b'), node('c', 'rule')];
const edges = [edge('ab', 'a', 'b'), edge('bc', 'b', 'c')];
const layout: LayoutResult = {
  nodes: {
    a: { x: 0, y: 0, w: 120, h: 50 },
    b: { x: 300, y: 0, w: 120, h: 50 },
    c: { x: 600, y: 0, w: 120, h: 50 },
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

function input(over: Partial<RenderInput> = {}): RenderInput {
  return {
    nodes,
    edges,
    layout,
    matches: null,
    focusIds: null,
    selectedId: null,
    severities: new Map(),
    flowEdgeIds: new Set(),
    ...over,
  };
}

describe('renderer choice', () => {
  it('switches to canvas at the threshold', () => {
    expect(chooseRenderer(CANVAS_THRESHOLD - 1)).toBe('svg');
    expect(chooseRenderer(CANVAS_THRESHOLD)).toBe('canvas');
  });

  it('honours an override: a renderer or a threshold', () => {
    expect(chooseRenderer(5000, 'svg')).toBe('svg');
    expect(chooseRenderer(3, 'canvas')).toBe('canvas');
    expect(chooseRenderer(10, 5)).toBe('canvas');
    expect(chooseRenderer(4, 5)).toBe('svg');
  });

  it('parses ?render= strictly', () => {
    expect(parseRendererOverride('?render=canvas')).toBe('canvas');
    expect(parseRendererOverride('?render=svg')).toBe('svg');
    expect(parseRendererOverride('?render=12')).toBe(12);
    expect(parseRendererOverride('?render=0')).toBeNull();
    expect(parseRendererOverride('?render=-3')).toBeNull();
    expect(parseRendererOverride('?render=1e9')).toBeNull();
    expect(parseRendererOverride('?render=webgl')).toBeNull();
    expect(parseRendererOverride('')).toBeNull();
  });
});

describe('buildScene', () => {
  it('carries the node and edge states the SVG renderer draws', () => {
    const scene = buildScene(
      input({
        selectedId: 'b',
        flowEdgeIds: new Set(['ab']),
        focusIds: new Set(['a', 'b']),
        lensDim: { out: new Set(['c']), uncertain: new Set() },
        staleNodeIds: new Set(['a']),
        pinnedIds: new Set(['b']),
        severities: new Map([['c', 'warning']]),
      }),
    );
    const byId = scene.byId;
    expect(byId.get('b')?.selected).toBe(true);
    expect(byId.get('c')?.dimmed).toBe(true);
    expect(byId.get('c')?.lensOut).toBe(true);
    expect(byId.get('c')?.severity).toBe('warning');
    expect(byId.get('c')?.border).not.toBeNull();
    expect(byId.get('a')?.stale).toBe(true);
    expect(byId.get('b')?.pinned).toBe(true);
    // Both edges touch the selection: the SVG overlay draws them, the canvas skips them.
    expect(scene.edges.map((e) => e.overlay)).toEqual([true, true]);
  });

  it('leaves edges away from the selection to the canvas', () => {
    const scene = buildScene(input({ selectedId: 'a' }));
    expect(scene.edges.find((e) => e.id === 'bc')?.overlay).toBe(false);
    expect(scene.edges.find((e) => e.id === 'ab')?.overlay).toBe(true);
  });

  it('skips nodes and edges without a layout box / route', () => {
    const scene = buildScene(input({ nodes: [...nodes, node('ghost')] }));
    expect(scene.byId.has('ghost')).toBe(false);
    expect(scene.nodes).toHaveLength(3);
  });

  it('moves a dragged node and redraws its edges straight on the canvas', () => {
    const scene = buildScene(input({ selectedId: 'b' }));
    moveSceneNode(scene, 'b', 300, 200);
    const ab = scene.edges.find((e) => e.id === 'ab');
    expect(scene.byId.get('b')?.box.y).toBe(200);
    expect(ab?.overlay).toBe(false);
    expect(ab?.bounds.y1).toBeGreaterThan(100);
  });
});

describe('hitTest (quadtree)', () => {
  it('finds the node whose box holds the point, null on empty canvas', () => {
    const scene = buildScene(input());
    expect(hitTest(scene.hit, 0, 0)).toBe('a');
    expect(hitTest(scene.hit, 355, 20)).toBe('b');
    expect(hitTest(scene.hit, 450, 0)).toBeNull();
    expect(hitTest(scene.hit, 0, 40)).toBeNull();
  });

  it('agrees with a brute-force scan on a random layout (later drawn wins)', () => {
    let seed = 7;
    const random = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const many = Array.from({ length: 600 }, (_, i) => node(`n${i}`));
    const boxes: LayoutResult['nodes'] = {};
    for (const n of many) {
      boxes[n.id] = { x: random() * 4000, y: random() * 3000, w: 112 + random() * 168, h: 50 };
    }
    const scene = buildScene(
      input({ nodes: many, edges: [], layout: { nodes: boxes, edges: {} } }),
    );
    const index = buildHitIndex(scene.nodes);
    for (let i = 0; i < 2000; i++) {
      const x = random() * 4000;
      const y = random() * 3000;
      let expected: string | null = null;
      for (const n of many) {
        const b = boxes[n.id];
        if (b && Math.abs(x - b.x) * 2 <= b.w && Math.abs(y - b.y) * 2 <= b.h) expected = n.id;
      }
      expect(hitTest(index, x, y)).toBe(expected);
    }
  });
});

describe('createFrameScheduler', () => {
  function fakeFrames() {
    const queue = new Map<number, () => void>();
    let next = 1;
    return {
      raf: (cb: () => void) => {
        queue.set(next, cb);
        return next++;
      },
      caf: (id: number) => queue.delete(id),
      flush: () => {
        const cbs = [...queue.values()];
        queue.clear();
        for (const cb of cbs) cb();
      },
      size: () => queue.size,
    };
  }

  it('coalesces requests into one frame', () => {
    const f = fakeFrames();
    let draws = 0;
    const s = createFrameScheduler(() => draws++, f.raf, f.caf);
    s.request();
    s.request();
    expect(f.size()).toBe(1);
    f.flush();
    expect(draws).toBe(1);
    expect(s.pending).toBe(false);
  });

  it('draws again after a StrictMode-style cleanup cancelled the pending frame', () => {
    const f = fakeFrames();
    let draws = 0;
    const s = createFrameScheduler(() => draws++, f.raf, f.caf);
    s.request();
    s.cancel(); // effect cleanup during the development replay
    expect(s.pending).toBe(false);
    f.flush();
    expect(draws).toBe(0);
    s.request(); // the replayed setup / the next zoom asks for a draw
    f.flush();
    expect(draws).toBe(1);
  });
});

describe('eventClientPoint', () => {
  const touches = (...ts: [number, number, number][]) =>
    ts.map(([identifier, clientX, clientY]) => ({ identifier, clientX, clientY }));

  it('reads mouse and pointer events directly', () => {
    expect(eventClientPoint({ clientX: 3, clientY: 4 })).toEqual({ clientX: 3, clientY: 4 });
    expect(eventClientPoint(null)).toBeNull();
    expect(eventClientPoint({})).toBeNull();
  });

  it('resolves the touch D3 names by identifier', () => {
    const event = { changedTouches: touches([7, 10, 20], [9, 30, 40]), touches: touches() };
    expect(eventClientPoint(event, 9)).toEqual({ clientX: 30, clientY: 40 });
    expect(eventClientPoint(event, 7)).toEqual({ clientX: 10, clientY: 20 });
    expect(eventClientPoint(event)).toEqual({ clientX: 10, clientY: 20 });
    expect(eventClientPoint({ changedTouches: touches(), touches: touches([2, 5, 6]) }, 2)).toEqual(
      { clientX: 5, clientY: 6 },
    );
    expect(eventClientPoint(event, 1)).toBeNull();
  });

  it('counts fingers so a pinch always zooms', () => {
    expect(touchCount({ touches: touches([1, 0, 0], [2, 1, 1]) })).toBe(2);
    expect(touchCount({ clientX: 1, clientY: 1 })).toBe(0);
  });
});
