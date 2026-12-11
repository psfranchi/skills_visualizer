import type { Bounds } from './graph-nav';

/** Graph bounds fitted (aspect kept, centred) into a `width` × `height` minimap with padding. */
export interface MinimapFrame {
  bounds: Bounds;
  /** Scale graph → minimap. */
  s: number;
  ox: number;
  oy: number;
}

export function minimapFrame(bounds: Bounds, width: number, height: number, pad = 6): MinimapFrame {
  const s = Math.min(
    (width - pad * 2) / Math.max(bounds.w, 1),
    (height - pad * 2) / Math.max(bounds.h, 1),
  );
  return {
    bounds,
    s,
    ox: (width - bounds.w * s) / 2,
    oy: (height - bounds.h * s) / 2,
  };
}

/** True when the visible area (minimap pixels) shows the whole graph: the minimap adds nothing. */
export function viewportCoversGraph(
  viewport: { x: number; y: number; w: number; h: number },
  frame: MinimapFrame,
  tolerance = 1,
): boolean {
  const gx0 = frame.ox;
  const gy0 = frame.oy;
  const gx1 = frame.ox + frame.bounds.w * frame.s;
  const gy1 = frame.oy + frame.bounds.h * frame.s;
  return (
    viewport.x <= gx0 + tolerance &&
    viewport.y <= gy0 + tolerance &&
    viewport.x + viewport.w >= gx1 - tolerance &&
    viewport.y + viewport.h >= gy1 - tolerance
  );
}

/** Visible canvas area (zoom transform + canvas size) in minimap pixels; null before sizing. */
export function minimapViewport(
  view: { k: number; x: number; y: number; width: number; height: number },
  frame: MinimapFrame,
): { x: number; y: number; w: number; h: number } | null {
  if (view.width <= 0 || view.height <= 0 || view.k <= 0) return null;
  const gx = -view.x / view.k;
  const gy = -view.y / view.k;
  return {
    x: frame.ox + (gx - frame.bounds.x) * frame.s,
    y: frame.oy + (gy - frame.bounds.y) * frame.s,
    w: (view.width / view.k) * frame.s,
    h: (view.height / view.k) * frame.s,
  };
}
