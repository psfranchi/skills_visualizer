import { describe, expect, it } from 'vitest';
import { NODE_KINDS } from '../core';
import {
  boundaryPoint,
  canTweenPath,
  clipRoute,
  KIND_SHAPE,
  nodeCaption,
  nodeGeometry,
  parseTranslate,
  polylineMidpoint,
  routeToPoint,
  ruleBorder,
  selfLoopOnShape,
  shapeAnchor,
  shapePaths,
  truncateLabel,
} from './shapes';

const W = 180;
const H = 50;

/** All numeric x/y pairs in a path (arc flags excluded by only reading M/L/H/V/Q/C coords). */
function coordinates(d: string): number[] {
  return (d.match(/-?\d*\.?\d+/g) ?? []).map(Number);
}

describe('KIND_SHAPE', () => {
  it('gives each node kind its own shape', () => {
    const shapes = NODE_KINDS.map((kind) => KIND_SHAPE[kind]);
    expect(new Set(shapes).size).toBe(NODE_KINDS.length);
    expect(KIND_SHAPE.instruction).toBe('card');
    expect(KIND_SHAPE.rule).toBe('shield');
    expect(KIND_SHAPE.skill).toBe('hexagon');
    expect(KIND_SHAPE.agent).toBe('circle');
    expect(KIND_SHAPE['mcp-server']).toBe('plug');
    expect(KIND_SHAPE.directory).toBe('folder');
    expect(KIND_SHAPE.file).toBe('dot');
  });
});

describe('shapePaths', () => {
  it('stays inside the layout box (shield tip may dip 3 px)', () => {
    for (const kind of NODE_KINDS) {
      const { outline, detail } = shapePaths(KIND_SHAPE[kind], W, H);
      expect(outline).toMatch(/^M/);
      expect(outline.trim().endsWith('Z')).toBe(true);
      for (const value of coordinates(`${outline} ${detail}`)) {
        expect(Math.abs(value)).toBeLessThanOrEqual(W / 2 + 0.01);
      }
    }
  });

  it('draws a folded corner on the instruction card and prongs on the plug', () => {
    expect(shapePaths('card', W, H).detail).not.toBe('');
    expect(shapePaths('plug', W, H).detail.match(/M/g)).toHaveLength(2);
    expect(shapePaths('hexagon', W, H).detail).toBe('');
  });
});

describe('nodeGeometry', () => {
  it('keeps label, ring and severity inside the box for every kind', () => {
    for (const kind of NODE_KINDS) {
      const geo = nodeGeometry(kind, W, H);
      for (const p of [geo.label, geo.ring, geo.severity]) {
        expect(Math.abs(p.x)).toBeLessThan(W / 2);
        expect(Math.abs(p.y)).toBeLessThan(H / 2);
      }
      expect(geo.maxChars).toBeGreaterThanOrEqual(4);
    }
  });

  it('wraps compact marks with the engine ring and labels them beside the mark', () => {
    const file = nodeGeometry('file', W, H);
    expect(file.compact).toBe(true);
    expect(file.caption).toBeNull();
    expect(file.label.x).toBeGreaterThan(file.ring.x + file.ring.r);
    const card = nodeGeometry('instruction', W, H);
    expect(card.compact).toBe(false);
    expect(card.caption).not.toBeNull();
    expect(card.ring.r).toBeLessThan(10);
  });

  it('reserves room for the severity badge only when there is one', () => {
    expect(nodeGeometry('instruction', W, H, true).maxChars).toBeLessThan(
      nodeGeometry('instruction', W, H, false).maxChars,
    );
    expect(nodeGeometry('agent', W, H, true).maxChars).toBe(nodeGeometry('agent', W, H).maxChars);
  });

  it('fits fewer characters in narrower boxes', () => {
    expect(nodeGeometry('skill', 112, H).maxChars).toBeLessThan(
      nodeGeometry('skill', 280, H).maxChars,
    );
  });
});

describe('labels', () => {
  it('truncates with an ellipsis', () => {
    expect(truncateLabel('abcdef', 10)).toBe('abcdef');
    expect(truncateLabel('abcdefghijkl', 6)).toBe('abcde…');
  });

  it('captions rules with their activation', () => {
    expect(nodeCaption({ kind: 'rule', attributes: { activation: 'always-apply' } })).toBe(
      'rule · always',
    );
    expect(nodeCaption({ kind: 'agent', attributes: {} })).toBe('subagent');
  });
});

describe('ruleBorder', () => {
  it('maps activation modes to border styles', () => {
    expect(ruleBorder('always-apply')).toBe('solid');
    expect(ruleBorder('apply-to-specific-files')).toBe('dashed');
    expect(ruleBorder('apply-manually')).toBe('dotted');
    expect(ruleBorder('apply-intelligently')).toBe('double');
    expect(ruleBorder(undefined)).toBe('solid');
  });
});

describe('polylineMidpoint', () => {
  it('finds the point halfway along the polyline length', () => {
    expect(polylineMidpoint([])).toBeNull();
    expect(polylineMidpoint([{ x: 1, y: 2 }])).toEqual({ x: 1, y: 2 });
    expect(
      polylineMidpoint([
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 30 },
      ]),
    ).toEqual({ x: 10, y: 10 });
  });
});

describe('canTweenPath', () => {
  it('tweens only between paths with the same number of coordinates', () => {
    expect(canTweenPath(null, 'M0,0L1,1')).toBe(false);
    expect(canTweenPath('M0,0L1,1', 'M5,5L-2.5,3')).toBe(true);
    expect(canTweenPath('M0,0L1,1', 'M0,0L1,1L2,2')).toBe(false);
  });
});

describe('shape anchoring', () => {
  it('finds the outline along a ray (box shapes hit the box edge)', () => {
    const anchor = shapeAnchor('instruction', 100, 50);
    expect(boundaryPoint(anchor, { x: 200, y: 0 })).toEqual({ x: 50, y: 0 });
    expect(boundaryPoint(anchor, { x: 0, y: -300 })).toEqual({ x: 0, y: -25 });
  });

  it('anchors compact marks on the ring around the mark, not on the layout box', () => {
    const anchor = shapeAnchor('file', 160, 50);
    const geo = nodeGeometry('file', 160, 50);
    expect(anchor.origin).toEqual({ x: geo.ring.x, y: geo.ring.y });
    const hit = boundaryPoint(anchor, { x: geo.ring.x, y: -500 });
    expect(hit.x).toBeCloseTo(geo.ring.x, 5);
    expect(Math.abs(hit.y)).toBeGreaterThan(geo.ring.r);
    expect(Math.abs(hit.y)).toBeLessThan(geo.ring.r + 2);
  });

  it('clips a layout route to the rendered shapes and drops points inside the boxes', () => {
    const source = { kind: 'file' as const, box: { x: 0, y: 0, w: 160, h: 50 } };
    const target = { kind: 'instruction' as const, box: { x: 0, y: 200, w: 120, h: 50 } };
    const route = clipRoute(
      [
        { x: 0, y: 25 },
        { x: 0, y: 20 },
        { x: -40, y: 100 },
        { x: 0, y: 175 },
      ],
      source,
      target,
    );
    expect(route).toHaveLength(3);
    const ring = nodeGeometry('file', 160, 50).ring;
    const start = route[0] as { x: number; y: number };
    expect(Math.hypot(start.x - ring.x, start.y - ring.y)).toBeCloseTo(ring.r + 1, 0);
    expect(route[1]).toEqual({ x: -40, y: 100 });
    expect((route[2] as { y: number }).y).toBeCloseTo(175, 5);
  });

  it('draws a straight clipped line when no route is given (drag)', () => {
    const a = { kind: 'skill' as const, box: { x: 0, y: 0, w: 120, h: 50 } };
    const b = { kind: 'skill' as const, box: { x: 300, y: 0, w: 120, h: 50 } };
    expect(clipRoute([], a, b)).toEqual([
      { x: 60, y: 0 },
      { x: 240, y: 0 },
    ]);
  });

  it('parses translate transforms', () => {
    expect(parseTranslate('translate(12.5,-3)')).toEqual({ x: 12.5, y: -3 });
    expect(parseTranslate('translate(4 5)')).toEqual({ x: 4, y: 5 });
    expect(parseTranslate(null)).toBeNull();
    expect(parseTranslate('scale(2)')).toBeNull();
  });
});

describe('issue #17 anchors', () => {
  it('stops edges at the recessed folder top, not at the box rectangle', () => {
    const anchor = shapeAnchor('directory', 180, 50);
    // Straight up from the right half: the body top is 6 px below the box top.
    const hit = boundaryPoint(anchor, { x: 0, y: -100 });
    expect(hit.y).toBeCloseTo(-19);
  });

  it('draws self-loops on the rendered shape (file dot, not the empty layout box)', () => {
    const node = { kind: 'file' as const, box: { x: 100, y: 100, w: 160, h: 50 } };
    const loop = selfLoopOnShape(node);
    const ring = nodeGeometry('file', 160, 50).ring;
    const start = loop[0] as { x: number; y: number };
    const end = loop[loop.length - 1] as { x: number; y: number };
    // Both ends sit on the ring around the dot, which is at the left of the box.
    for (const p of [start, end]) {
      expect(Math.hypot(p.x - (100 + ring.x), p.y - (100 + ring.y))).toBeLessThan(ring.r + 1.5);
    }
    expect(Math.min(...loop.map((p) => p.y))).toBeLessThan(start.y - 10);
    // Stacked loops rise higher.
    const second = selfLoopOnShape(node, 1);
    expect((second[1] as { y: number }).y).toBeLessThan((loop[1] as { y: number }).y);
  });

  it('starts card self-loops on the top edge', () => {
    const loop = selfLoopOnShape({ kind: 'skill', box: { x: 0, y: 0, w: 200, h: 50 } });
    expect((loop[0] as { y: number }).y).toBeCloseTo(-25);
  });
});

describe('routeToPoint', () => {
  const node = { kind: 'instruction' as const, box: { x: 100, y: 100, w: W, h: H } };
  it('starts on the shape outline and keeps the edge direction', () => {
    const far = { x: 100, y: 400 };
    const out = routeToPoint(node, far, true);
    expect(out).toHaveLength(2);
    expect(out[1]).toEqual(far);
    const start = out[0] as { x: number; y: number };
    expect(start.y).toBeGreaterThan(100);
    expect(start.y).toBeLessThanOrEqual(100 + H / 2 + 0.5);
    expect(routeToPoint(node, far, false)).toEqual([far, start]);
  });
});
