/** Keyboard navigation and viewport maths for the graph canvas (pure). */

export interface NavBox {
  id: string;
  x: number;
  y: number;
}

/** Nodes whose centres are within this many pixels of a row's first node share the row. */
export const ROW_BAND = 25;

/**
 * Reading order for roving focus: rows top to bottom, then left to right within a row. Rows are
 * bucketed first (a row starts at the topmost remaining node and takes every node within
 * {@link ROW_BAND} of it), so the order is a consistent total order even when bands overlap.
 */
export function readingOrder(boxes: readonly NavBox[]): string[] {
  const byY = [...boxes].sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id));
  const order: string[] = [];
  let i = 0;
  while (i < byY.length) {
    const top = (byY[i] as NavBox).y;
    let j = i;
    while (j < byY.length && (byY[j] as NavBox).y - top <= ROW_BAND) j++;
    const row = byY.slice(i, j).sort((a, b) => a.x - b.x || a.id.localeCompare(b.id));
    for (const box of row) order.push(box.id);
    i = j;
  }
  return order;
}

export interface NestedNavBox extends NavBox {
  /** Enclosing cluster id (null at the top level). */
  parent: string | null;
}

/**
 * Reading order with clusters: each level is read in {@link readingOrder}, and a cluster's
 * contents follow its header right away, so arrow keys walk one cluster before the next.
 */
export function nestedReadingOrder(boxes: readonly NestedNavBox[]): string[] {
  const byParent = new Map<string | null, NestedNavBox[]>();
  for (const box of boxes) {
    const list = byParent.get(box.parent) ?? [];
    list.push(box);
    byParent.set(box.parent, list);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | null) => {
    for (const id of readingOrder(byParent.get(parent) ?? [])) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (byParent.has(id)) walk(id);
    }
  };
  walk(null);
  return out;
}

/** Next focused id for a key, or null when the key does not move focus. Clamps at the ends. */
export function rovingStep(
  order: readonly string[],
  current: string | null,
  key: string,
): string | null {
  if (order.length === 0) return null;
  const index = current === null ? -1 : order.indexOf(current);
  switch (key) {
    case 'ArrowDown':
    case 'ArrowRight':
      return order[Math.min(order.length - 1, index + 1)] ?? null;
    case 'ArrowUp':
    case 'ArrowLeft':
      return order[Math.max(0, index - 1)] ?? null;
    case 'Home':
      return order[0] ?? null;
    case 'End':
      return order[order.length - 1] ?? null;
    default:
      return null;
  }
}

/** The node that carries tabindex=0: the remembered one if still shown, else selection, else first. */
export function rovingTabStop(
  order: readonly string[],
  remembered: string | null,
  selectedId: string | null,
): string | null {
  if (remembered !== null && order.includes(remembered)) return remembered;
  if (selectedId !== null && order.includes(selectedId)) return selectedId;
  return order[0] ?? null;
}

export interface Bounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FitTransform {
  k: number;
  x: number;
  y: number;
}

/** Matches the zoom behaviour's lower scale extent. */
export const MIN_FIT_SCALE = 0.05;

/**
 * Zoom transform that fits `bounds` into the viewport (at most 2×). When even `minScale`
 * cannot fit it, keep `minScale` and show the top of the graph, centred horizontally when it
 * fits (the rest is a pan away).
 */
export function fitTransform(
  bounds: Bounds,
  width: number,
  height: number,
  padding = 40,
  minScale = MIN_FIT_SCALE,
): FitTransform {
  const fit = Math.min(
    2,
    (width - padding * 2) / Math.max(bounds.w, 1),
    (height - padding * 2) / Math.max(bounds.h, 1),
  );
  const k = Math.max(fit, minScale);
  const cx = bounds.x + bounds.w / 2;
  if (k === fit) {
    const cy = bounds.y + bounds.h / 2;
    return { k, x: width / 2 - cx * k, y: height / 2 - cy * k };
  }
  const x = bounds.w * k <= width - padding * 2 ? width / 2 - cx * k : padding - bounds.x * k;
  return { k, x, y: padding - bounds.y * k };
}

/** True when a node box (screen pixels) is not fully inside the viewport (with a margin). */
export function needsPan(
  box: { left: number; top: number; right: number; bottom: number },
  width: number,
  height: number,
  margin = 24,
): boolean {
  return (
    box.left < margin ||
    box.top < margin ||
    box.right > width - margin ||
    box.bottom > height - margin
  );
}
