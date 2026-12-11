import { describe, expect, it } from 'vitest';
import { fitTransform, needsPan, readingOrder, rovingStep, rovingTabStop } from './graph-nav';

describe('roving focus', () => {
  const order = readingOrder([
    { id: 'c', x: 0, y: 200 },
    { id: 'b', x: 300, y: 10 },
    { id: 'a', x: 0, y: 0 },
  ]);

  it('reads top to bottom, then left to right within a row', () => {
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('buckets rows first, so overlapping 25 px bands still give one consistent order', () => {
    // a–b and b–c are each within 25 px, a–c is not: a pairwise comparator is intransitive here.
    const boxes = [
      { id: 'c', x: 0, y: 40 },
      { id: 'b', x: 100, y: 20 },
      { id: 'a', x: 200, y: 0 },
    ];
    expect(readingOrder(boxes)).toEqual(['b', 'a', 'c']);
    expect(readingOrder([...boxes].reverse())).toEqual(['b', 'a', 'c']);
  });

  it('moves with arrows / Home / End and clamps at the ends', () => {
    expect(rovingStep(order, 'a', 'ArrowDown')).toBe('b');
    expect(rovingStep(order, 'b', 'ArrowRight')).toBe('c');
    expect(rovingStep(order, 'c', 'ArrowDown')).toBe('c');
    expect(rovingStep(order, 'b', 'ArrowUp')).toBe('a');
    expect(rovingStep(order, 'a', 'ArrowLeft')).toBe('a');
    expect(rovingStep(order, 'b', 'Home')).toBe('a');
    expect(rovingStep(order, 'a', 'End')).toBe('c');
    expect(rovingStep(order, 'a', 'Tab')).toBeNull();
    expect(rovingStep([], null, 'ArrowDown')).toBeNull();
  });

  it('keeps a single tab stop: remembered, else selected, else first', () => {
    expect(rovingTabStop(order, 'c', 'b')).toBe('c');
    expect(rovingTabStop(order, 'gone', 'b')).toBe('b');
    expect(rovingTabStop(order, null, null)).toBe('a');
    expect(rovingTabStop([], null, null)).toBeNull();
  });
});

describe('viewport', () => {
  it('fits and centres the bounds', () => {
    const t = fitTransform({ x: 0, y: 0, w: 100, h: 100 }, 280, 280, 40);
    expect(t.k).toBe(2);
    expect(t).toEqual({ k: 2, x: 40, y: 40 });
  });

  it('shows the top of a graph too tall to fit at the minimum scale', () => {
    const t = fitTransform({ x: 0, y: 0, w: 100, h: 100_000 }, 800, 600, 40, 0.5);
    expect(t.k).toBe(0.5);
    expect(t.y).toBe(40);
    expect(t.x).toBe(400 - 50 * 0.5);
  });

  it('pans only when a node box leaves the viewport margin', () => {
    expect(needsPan({ left: 100, top: 100, right: 200, bottom: 150 }, 800, 600)).toBe(false);
    expect(needsPan({ left: -10, top: 100, right: 90, bottom: 150 }, 800, 600)).toBe(true);
    expect(needsPan({ left: 100, top: 590, right: 200, bottom: 640 }, 800, 600)).toBe(true);
  });
});
