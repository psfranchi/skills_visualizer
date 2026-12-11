import type { AgentNode, NodeKind } from '../core';
import { activationLabel } from './activation';

/**
 * Node glyph geometry. Every shape is drawn centred on (0, 0) inside the layout box
 * (`w` × `h`) so the existing layout, hit area (the full box) and edge routes stay valid.
 */
export type ShapeName =
  | 'card'
  | 'shield'
  | 'hexagon'
  | 'circle'
  | 'socket'
  | 'plug'
  | 'folder'
  | 'dot'
  | 'diamond';

export const KIND_SHAPE: Record<NodeKind, ShapeName> = {
  instruction: 'card',
  rule: 'shield',
  skill: 'hexagon',
  agent: 'circle',
  'mcp-config': 'socket',
  'mcp-server': 'plug',
  directory: 'folder',
  file: 'dot',
  script: 'diamond',
};

export const KIND_LABEL: Record<NodeKind, string> = {
  instruction: 'instruction',
  rule: 'rule',
  skill: 'skill',
  agent: 'subagent',
  'mcp-config': 'MCP config',
  'mcp-server': 'MCP server',
  directory: 'directory',
  file: 'file',
  script: 'script',
};

/** Compact kinds draw a small mark at the left with the label beside it (no body). */
const COMPACT: ReadonlySet<ShapeName> = new Set(['circle', 'dot', 'diamond']);

export interface Point {
  x: number;
  y: number;
}

export interface NodeGeometry {
  shape: ShapeName;
  /** Main outline (filled + stroked). */
  outline: string;
  /** Decorations drawn in ink on top of the outline (fold, prongs, slots). Empty when none. */
  detail: string;
  /** Engine ring: wraps compact marks, a small badge inside larger shapes. */
  ring: Point & { r: number };
  severity: Point;
  label: Point & { anchor: 'start' | 'middle' };
  /** Second text line (kind · activation); null for compact kinds. */
  caption: (Point & { anchor: 'start' | 'middle' }) | null;
  /** Maximum label characters that fit. */
  maxChars: number;
  /**
   * Enlarged-name placement (zoomed out, caption and engine badge hidden): start x and the
   * characters that fit at scale 1 across the shape's usable width.
   */
  /** Enlarged name: start, a character estimate, and the width (graph units) it must fit. */
  wide: { x: number; maxChars: number; width: number };
  compact: boolean;
}

const CHAR_PX = 6.6;
/** Enlarged names are bare lowercase file names: a tighter average width than mixed labels. */
const WIDE_CHAR_PX = 6.2;
const f = (n: number) => String(Math.round(n * 100) / 100);

function roundedRect(x0: number, y0: number, x1: number, y1: number, r: number): string {
  return [
    `M${f(x0 + r)},${f(y0)}`,
    `H${f(x1 - r)}`,
    `Q${f(x1)},${f(y0)} ${f(x1)},${f(y0 + r)}`,
    `V${f(y1 - r)}`,
    `Q${f(x1)},${f(y1)} ${f(x1 - r)},${f(y1)}`,
    `H${f(x0 + r)}`,
    `Q${f(x0)},${f(y1)} ${f(x0)},${f(y1 - r)}`,
    `V${f(y0 + r)}`,
    `Q${f(x0)},${f(y0)} ${f(x0 + r)},${f(y0)}`,
    'Z',
  ].join(' ');
}

function circle(cx: number, cy: number, r: number): string {
  return `M${f(cx - r)},${f(cy)} A${f(r)},${f(r)} 0 1 0 ${f(cx + r)},${f(cy)} A${f(r)},${f(r)} 0 1 0 ${f(cx - r)},${f(cy)} Z`;
}

/** Outline + detail paths for a shape in a `w` × `h` box centred on the origin. */
export function shapePaths(
  shape: ShapeName,
  w: number,
  h: number,
): { outline: string; detail: string } {
  const x0 = -w / 2;
  const x1 = w / 2;
  const y0 = -h / 2;
  const y1 = h / 2;
  switch (shape) {
    case 'card': {
      const fold = Math.min(12, h / 3);
      const r = 5;
      const outline = [
        `M${f(x0 + r)},${f(y0)}`,
        `H${f(x1 - fold)}`,
        `L${f(x1)},${f(y0 + fold)}`,
        `V${f(y1 - r)}`,
        `Q${f(x1)},${f(y1)} ${f(x1 - r)},${f(y1)}`,
        `H${f(x0 + r)}`,
        `Q${f(x0)},${f(y1)} ${f(x0)},${f(y1 - r)}`,
        `V${f(y0 + r)}`,
        `Q${f(x0)},${f(y0)} ${f(x0 + r)},${f(y0)}`,
        'Z',
      ].join(' ');
      const detail = `M${f(x1 - fold)},${f(y0)} V${f(y0 + fold)} H${f(x1)} Z`;
      return { outline, detail };
    }
    case 'shield': {
      const r = 5;
      const shoulder = y1 - Math.min(14, h * 0.3);
      const outline = [
        `M${f(x0 + r)},${f(y0)}`,
        `H${f(x1 - r)}`,
        `Q${f(x1)},${f(y0)} ${f(x1)},${f(y0 + r)}`,
        `V${f(shoulder)}`,
        `C${f(x1)},${f(y1 - 3)} ${f(w * 0.12)},${f(y1 - 2)} 0,${f(y1 + 3)}`,
        `C${f(-w * 0.12)},${f(y1 - 2)} ${f(x0)},${f(y1 - 3)} ${f(x0)},${f(shoulder)}`,
        `V${f(y0 + r)}`,
        `Q${f(x0)},${f(y0)} ${f(x0 + r)},${f(y0)}`,
        'Z',
      ].join(' ');
      return { outline, detail: '' };
    }
    case 'hexagon': {
      const i = Math.min(14, h * 0.3);
      const outline = `M${f(x0)},0 L${f(x0 + i)},${f(y0)} H${f(x1 - i)} L${f(x1)},0 L${f(x1 - i)},${f(y1)} H${f(x0 + i)} Z`;
      return { outline, detail: '' };
    }
    case 'circle': {
      const r = circleRadius(h);
      const cx = x0 + r + 5;
      // Role glyph: a head and shoulders.
      const head = circle(cx, -r * 0.28, r * 0.24);
      const s = r * 0.5;
      const body = `M${f(cx - s)},${f(r * 0.55)} Q${f(cx - s)},${f(r * 0.02)} ${f(cx)},${f(r * 0.02)} Q${f(cx + s)},${f(r * 0.02)} ${f(cx + s)},${f(r * 0.55)} Z`;
      return { outline: circle(cx, 0, r), detail: `${head} ${body}` };
    }
    case 'socket': {
      const outline = roundedRect(x0, y0 + 3, x1, y1 - 3, (h - 6) / 2);
      const sx = x1 - 18;
      const detail = `${roundedRect(sx, -7, sx + 5, -2, 1.2)} ${roundedRect(sx, 2, sx + 5, 7, 1.2)}`;
      return { outline, detail };
    }
    case 'plug': {
      const prong = 8;
      const outline = roundedRect(x0 + prong, y0 + 3, x1, y1 - 3, (h - 6) / 2);
      const px = x0 + prong + 2;
      const detail = `${roundedRect(x0, -8, px, -3, 1.2)} ${roundedRect(x0, 3, px, 8, 1.2)}`;
      return { outline, detail };
    }
    case 'folder': {
      const tab = Math.min(48, w * 0.35);
      const tabH = 6;
      const r = 4;
      const top = y0 + tabH;
      const outline = [
        `M${f(x0)},${f(y0 + r)}`,
        `Q${f(x0)},${f(y0)} ${f(x0 + r)},${f(y0)}`,
        `H${f(x0 + tab - tabH)}`,
        `L${f(x0 + tab)},${f(top)}`,
        `H${f(x1 - r)}`,
        `Q${f(x1)},${f(top)} ${f(x1)},${f(top + r)}`,
        `V${f(y1 - r)}`,
        `Q${f(x1)},${f(y1)} ${f(x1 - r)},${f(y1)}`,
        `H${f(x0 + r)}`,
        `Q${f(x0)},${f(y1)} ${f(x0)},${f(y1 - r)}`,
        'Z',
      ].join(' ');
      return { outline, detail: '' };
    }
    case 'dot':
      return { outline: circle(x0 + 12, 0, 5), detail: '' };
    case 'diamond': {
      const cx = x0 + 12;
      const s = 6.5;
      return {
        outline: `M${f(cx)},${f(-s)} L${f(cx + s)},0 L${f(cx)},${f(s)} L${f(cx - s)},0 Z`,
        detail: '',
      };
    }
  }
}

/** Radius of the subagent circle in a box of height `h`. */
function circleRadius(h: number): number {
  return h / 2 - 8;
}

/**
 * Full geometry (paths + anchor points) for a node kind in a laid-out box. `badge` reserves
 * room for the severity badge so the name never runs under it.
 */
export function nodeGeometry(kind: NodeKind, w: number, h: number, badge = false): NodeGeometry {
  const shape = KIND_SHAPE[kind];
  const { outline, detail } = shapePaths(shape, w, h);
  const x0 = -w / 2;
  const x1 = w / 2;
  const y0 = -h / 2;
  if (COMPACT.has(shape)) {
    const markR = shape === 'circle' ? circleRadius(h) : 6;
    const cx = shape === 'circle' ? x0 + markR + 5 : x0 + 12;
    const labelX = cx + markR + 8;
    // Notification-style badge on the mark's top-right, so the label keeps the full width.
    const offset = markR * 0.72 + 2;
    return {
      shape,
      outline,
      detail,
      ring: { x: cx, y: 0, r: markR + 3.5 },
      severity: { x: cx + offset, y: -offset },
      label: { x: labelX, y: 0, anchor: 'start' },
      caption: null,
      maxChars: Math.max(4, Math.floor((x1 + 4 - labelX) / CHAR_PX)),
      // Zoomed out, a compact name may use most of the column gap (the next column starts with
      // its mark, so the measured name never reaches the neighbour's text).
      wide: {
        x: labelX,
        maxChars: Math.max(4, Math.floor((x1 + 12 - labelX) / WIDE_CHAR_PX)),
        width: x1 + 12 - labelX,
      },
      compact: true,
    };
  }
  const hexagon = shape === 'hexagon';
  const left = x0 + (shape === 'plug' ? 8 : 0);
  const ring = { x: left + 15, y: shape === 'folder' ? 3 : -1, r: 6 };
  const fold = shape === 'card' ? Math.min(12, h / 3) : 0;
  const severity = { x: x1 - fold - (hexagon ? 20 : 11), y: y0 + 11 };
  const textX = ring.x + ring.r + 8;
  const right = badge ? severity.x - 9 : x1 - (hexagon ? 12 : 10);
  return {
    shape,
    outline,
    detail,
    ring,
    severity,
    label: { x: textX, y: ring.y - 6, anchor: 'start' },
    caption: { x: textX, y: ring.y + 9, anchor: 'start' },
    maxChars: Math.max(4, Math.floor((right - textX) / CHAR_PX)),
    wide: {
      x: left + (hexagon ? 14 : 10),
      maxChars: Math.max(4, Math.floor((x1 - left - (hexagon ? 24 : 20)) / WIDE_CHAR_PX)),
      width: x1 - left - (hexagon ? 24 : 20),
    },
    compact: false,
  };
}

export function truncateLabel(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, Math.max(1, maxChars - 1))}…` : text;
}

/** Second line under the name: kind, plus the activation for rules. */
export function nodeCaption(node: Pick<AgentNode, 'kind' | 'attributes'>): string {
  if (node.kind !== 'rule' || !activationLabel(node.attributes.activation)) {
    return KIND_LABEL[node.kind];
  }
  return `rule · ${ACTIVATION_SHORT[ruleBorder(node.attributes.activation)]}`;
}

/** Rule border style from the activation mode (§1: solid always, dashed glob, dotted manual, double agent-requested). */
export type BorderStyle = 'solid' | 'dashed' | 'dotted' | 'double';

/** Short activation words for captions and the legend, keyed by border style. */
export const ACTIVATION_SHORT: Record<BorderStyle, string> = {
  solid: 'always',
  dashed: 'glob',
  double: 'agent decides',
  dotted: 'manual',
};

export function ruleBorder(activation: unknown): BorderStyle {
  switch (activation) {
    case 'apply-to-specific-files':
      return 'dashed';
    case 'apply-manually':
      return 'dotted';
    case 'apply-intelligently':
      return 'double';
    default:
      return 'solid';
  }
}

/** Point halfway along a polyline (by length), for edge labels. */
export function polylineMidpoint(points: readonly Point[]): Point | null {
  if (points.length === 0) return null;
  const first = points[0] as Point;
  if (points.length === 1) return first;
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as Point;
    const b = points[i] as Point;
    total += Math.hypot(b.x - a.x, b.y - a.y);
  }
  let remaining = total / 2;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1] as Point;
    const b = points[i] as Point;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len >= remaining && len > 0) {
      const t = remaining / len;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
    remaining -= len;
  }
  return points[points.length - 1] as Point;
}

/** Number of numeric tokens in an SVG path: equal counts can be tweened point by point. */
export function canTweenPath(from: string | null, to: string): boolean {
  if (!from) return false;
  const count = (d: string) => d.match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi)?.length ?? 0;
  return count(from) === count(to);
}

export interface ShapeAnchor {
  /** Where edges aim: the mark centre for compact kinds, the box centre otherwise. */
  origin: Point;
  /** Closed outline (box-centred coordinates) that edges stop at. */
  polygon: Point[];
}

function arcPoints(cx: number, cy: number, r: number, from: number, to: number, steps = 8) {
  const points: Point[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = from + ((to - from) * i) / steps;
    points.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
  }
  return points;
}

/** Polygonal approximation of the rendered outline (engine ring included for compact marks). */
export function shapeAnchor(kind: NodeKind, w: number, h: number): ShapeAnchor {
  const shape = KIND_SHAPE[kind];
  const x0 = -w / 2;
  const x1 = w / 2;
  const y0 = -h / 2;
  const y1 = h / 2;
  if (COMPACT.has(shape)) {
    const geo = nodeGeometry(kind, w, h);
    const origin = { x: geo.ring.x, y: geo.ring.y };
    return { origin, polygon: arcPoints(origin.x, origin.y, geo.ring.r + 1, 0, Math.PI * 2, 16) };
  }
  const origin = { x: 0, y: 0 };
  switch (shape) {
    case 'shield': {
      const shoulder = y1 - Math.min(14, h * 0.3);
      return {
        origin,
        polygon: [
          { x: x0, y: y0 },
          { x: x1, y: y0 },
          { x: x1, y: shoulder },
          { x: 0, y: y1 + 3 },
          { x: x0, y: shoulder },
        ],
      };
    }
    case 'hexagon': {
      const i = Math.min(14, h * 0.3);
      return {
        origin,
        polygon: [
          { x: x0, y: 0 },
          { x: x0 + i, y: y0 },
          { x: x1 - i, y: y0 },
          { x: x1, y: 0 },
          { x: x1 - i, y: y1 },
          { x: x0 + i, y: y1 },
        ],
      };
    }
    case 'folder': {
      // Follows the recessed top: the tab sits on the left, the body top is `tabH` lower.
      const tab = Math.min(48, w * 0.35);
      const tabH = 6;
      const top = y0 + tabH;
      return {
        origin,
        polygon: [
          { x: x0, y: y0 },
          { x: x0 + tab - tabH, y: y0 },
          { x: x0 + tab, y: top },
          { x: x1, y: top },
          { x: x1, y: y1 },
          { x: x0, y: y1 },
        ],
      };
    }
    case 'socket':
    case 'plug': {
      const left = x0 + (shape === 'plug' ? 8 : 0);
      const r = (h - 6) / 2;
      return {
        origin,
        polygon: [
          ...arcPoints(x1 - r, 0, r, -Math.PI / 2, Math.PI / 2),
          ...arcPoints(left + r, 0, r, Math.PI / 2, (Math.PI * 3) / 2),
        ],
      };
    }
    default:
      return {
        origin,
        polygon: [
          { x: x0, y: y0 },
          { x: x1, y: y0 },
          { x: x1, y: y1 },
          { x: x0, y: y1 },
        ],
      };
  }
}

/** First crossing of the ray origin → toward with the polygon; origin when none. */
export function boundaryPoint(anchor: ShapeAnchor, toward: Point): Point {
  const { origin, polygon } = anchor;
  const dx = toward.x - origin.x;
  const dy = toward.y - origin.y;
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i] as Point;
    const b = polygon[(i + 1) % polygon.length] as Point;
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const denom = dx * ey - dy * ex;
    if (Math.abs(denom) < 1e-9) continue;
    const t = ((a.x - origin.x) * ey - (a.y - origin.y) * ex) / denom;
    const u = ((a.x - origin.x) * dy - (a.y - origin.y) * dx) / denom;
    if (t > 0 && u >= 0 && u <= 1 && t < best) best = t;
  }
  if (!Number.isFinite(best)) return origin;
  return { x: origin.x + dx * best, y: origin.y + dy * best };
}

export interface PlacedNode {
  kind: NodeKind;
  box: { x: number; y: number; w: number; h: number };
}

function inBox(p: Point, box: PlacedNode['box']): boolean {
  return Math.abs(p.x - box.x) <= box.w / 2 + 0.5 && Math.abs(p.y - box.y) <= box.h / 2 + 0.5;
}

function placedAnchor(node: PlacedNode): ShapeAnchor {
  const local = shapeAnchor(node.kind, node.box.w, node.box.h);
  const shift = (p: Point) => ({ x: p.x + node.box.x, y: p.y + node.box.y });
  return { origin: shift(local.origin), polygon: local.polygon.map(shift) };
}

/**
 * Re-anchors an edge route on the rendered shapes: drops route points inside either node box
 * and starts / ends the route where it meets each outline (so edges touch a file dot or a
 * subagent circle, not the empty part of its layout box). With no points, draws a straight
 * line between the two shapes (drag preview).
 */
export function clipRoute(
  points: readonly Point[],
  source: PlacedNode,
  target: PlacedNode,
): Point[] {
  const a = placedAnchor(source);
  const b = placedAnchor(target);
  let start = 0;
  while (start < points.length && inBox(points[start] as Point, source.box)) start++;
  let end = points.length;
  while (end > start && inBox(points[end - 1] as Point, target.box)) end--;
  const middle = points.slice(start, end);
  const first = middle[0] ?? b.origin;
  const last = middle[middle.length - 1] ?? a.origin;
  return [boundaryPoint(a, first), ...middle, boundaryPoint(b, last)];
}

/**
 * Straight route between a drawn node and a fixed point (an edge whose other end is hidden in a
 * collapsed cluster): starts on the node's outline. `nodeIsSource` keeps the edge direction.
 */
export function routeToPoint(node: PlacedNode, point: Point, nodeIsSource: boolean): Point[] {
  const start = boundaryPoint(placedAnchor(node), point);
  return nodeIsSource ? [start, point] : [point, start];
}

/**
 * Self-loop drawn on the rendered shape: leaves the outline's top a little left of the anchor
 * origin, arcs above it, and returns a little right of it (so loops on compact marks touch the
 * mark, not the empty layout box). `index` stacks several loops on one node.
 */
export function selfLoopOnShape(node: PlacedNode, index = 0): Point[] {
  const anchor = placedAnchor(node);
  const compact = COMPACT.has(KIND_SHAPE[node.kind]);
  const spread = compact
    ? nodeGeometry(node.kind, node.box.w, node.box.h).ring.r * 0.7
    : node.box.w / 4;
  const topAt = (x: number): Point => {
    const from = { x, y: anchor.origin.y };
    return boundaryPoint({ origin: from, polygon: anchor.polygon }, { x, y: from.y - 1 });
  };
  const start = topAt(anchor.origin.x - spread);
  const end = topAt(anchor.origin.x + spread);
  const peak = Math.min(start.y, end.y) - (compact ? 14 : 20) - 10 * index;
  return [start, { x: start.x, y: peak }, { x: end.x, y: peak }, end];
}

/** `translate(x,y)` of an SVG transform attribute, or null. */
export function parseTranslate(transform: string | null): Point | null {
  const match = transform?.match(/translate\(\s*(-?[\d.e+-]+)[ ,]+(-?[\d.e+-]+)\s*\)/i);
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}
