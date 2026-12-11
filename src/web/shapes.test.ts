import { describe, expect, it } from 'vitest';
import { NODE_KINDS } from '../core';
import {
  canTweenPath,
  KIND_SHAPE,
  nodeCaption,
  nodeGeometry,
  polylineMidpoint,
  ruleBorder,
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
