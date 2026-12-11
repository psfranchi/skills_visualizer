import { describe, expect, it } from 'vitest';
import {
  inverseScale,
  LABEL_PX,
  LABEL_SCREEN_PX,
  labelScale,
  MAX_LABEL_SCALE,
  scaleForLevel,
  ZOOM_CLOSE_AT,
  ZOOM_FAR_BELOW,
  zoomLevel,
} from './semantic-zoom';
import { EDGE_LABEL_ZOOM } from './theme';

describe('zoomLevel', () => {
  it('switches far → mid → close at the thresholds', () => {
    expect(zoomLevel(0.1)).toBe('far');
    expect(zoomLevel(ZOOM_FAR_BELOW - 0.01)).toBe('far');
    expect(zoomLevel(ZOOM_FAR_BELOW)).toBe('mid');
    expect(zoomLevel(1)).toBe('mid');
    expect(zoomLevel(ZOOM_CLOSE_AT - 0.01)).toBe('mid');
    expect(zoomLevel(ZOOM_CLOSE_AT)).toBe('close');
    expect(zoomLevel(4)).toBe('close');
  });

  it('treats invalid scales as far and keeps edge labels on the close threshold', () => {
    expect(zoomLevel(Number.NaN)).toBe('far');
    expect(ZOOM_CLOSE_AT).toBe(EDGE_LABEL_ZOOM);
  });

  it('round-trips each level through its preset scale', () => {
    for (const level of ['far', 'mid', 'close'] as const) {
      expect(zoomLevel(scaleForLevel(level))).toBe(level);
    }
  });
});

describe('inverseScale', () => {
  it('grows titles only when zoomed out', () => {
    expect(inverseScale(0.25)).toBe(4);
    expect(inverseScale(1)).toBe(1);
    expect(inverseScale(3)).toBe(1);
    expect(inverseScale(0)).toBe(1);
  });
});

describe('labelScale', () => {
  it('is 1 when names already read, grows when zoomed out, and is capped', () => {
    expect(labelScale(1)).toBe(1);
    expect(labelScale(0.8)).toBe(1);
    expect(labelScale(0.56)).toBe(1.4);
    expect(labelScale(0.6)).toBe(1.3);
    expect(labelScale(0.1)).toBe(MAX_LABEL_SCALE);
    expect(labelScale(0)).toBe(MAX_LABEL_SCALE);
  });

  it('keeps names near the target screen size down to the far threshold', () => {
    for (const k of [0.45, 0.5, 0.6, 0.7]) {
      expect(LABEL_PX * labelScale(k) * k).toBeGreaterThanOrEqual(LABEL_SCREEN_PX - 0.6);
    }
  });
});
