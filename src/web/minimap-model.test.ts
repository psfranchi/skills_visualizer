import { describe, expect, it } from 'vitest';
import { minimapFrame, minimapViewport, viewportCoversGraph } from './minimap-model';

describe('minimap', () => {
  const frame = minimapFrame({ x: 100, y: 0, w: 1000, h: 500 }, 210, 110, 5);

  it('fits the graph bounds, keeping the aspect and centring', () => {
    expect(frame.s).toBeCloseTo(0.2);
    expect(frame.ox).toBeCloseTo(5);
    expect(frame.oy).toBeCloseTo(5);
  });

  it('maps the visible canvas area into minimap pixels', () => {
    // Zoom 0.5, graph origin at screen (0,0) → canvas 800×400 shows graph (0,0)–(1600,800).
    const v = minimapViewport({ k: 0.5, x: 0, y: 0, width: 800, height: 400 }, frame);
    expect(v).toEqual({ x: 5 - 100 * 0.2, y: 5, w: 1600 * 0.2, h: 800 * 0.2 });
    expect(minimapViewport({ k: 1, x: 0, y: 0, width: 0, height: 0 }, frame)).toBeNull();
  });

  it('knows when the whole graph is already in view', () => {
    const all = minimapViewport({ k: 0.5, x: -50, y: 0, width: 800, height: 400 }, frame);
    const part = minimapViewport({ k: 2, x: 0, y: 0, width: 800, height: 400 }, frame);
    expect(all && viewportCoversGraph(all, frame)).toBe(true);
    expect(part && viewportCoversGraph(part, frame)).toBe(false);
  });
});
