import { curveBasis, line } from 'd3';
import type { Position } from '../core';
import type { Scene, SceneEdge, SceneNode } from './canvas-scene';
import { ringArc } from './client-matrix';
import { edgeShortLabel } from './edge-labels';
import type { ClusterView } from './graph-render';
import { pinPath } from './graph-render';
import { issueCountText, nodeCardLines } from './node-card';
import {
  inverseScale,
  LABEL_PX,
  labelScale,
  SUMMARY_BELOW,
  type ZoomLevel,
  zoomLevel,
} from './semantic-zoom';
import { nodeCaption, polylineMidpoint, truncateLabel } from './shapes';
import { SEVERITY_GLYPH } from './theme';

/**
 * Canvas renderer (UI5): draws a {@link Scene} with the same visual language as the SVG
 * renderer (`graph-render.ts` + `styles.css`). Colours come from the CSS tokens of the current
 * theme ({@link readTokens}), never from literals, so light / dark stay one system.
 */

/** CSS custom properties the canvas reads (resolved on the graph element). */
export const CANVAS_TOKENS = [
  'canvas',
  'surface',
  'text',
  'muted',
  'accent',
  'border-strong',
  'node-fill',
  'node-fill-container',
  'node-stroke',
  'node-detail',
  'node-halo',
  'edge',
  'cluster-fill',
  'cluster-fill-far',
  'cluster-stroke',
  'cluster-title',
  'engine-cursor',
  'engine-claude',
  'engine-codex',
  'engine-shared',
  'severity-info',
  'severity-warning',
  'severity-error',
  'severity-ink-info',
  'severity-ink-warning',
  'severity-ink-error',
  'font-sans',
  'font-mono',
] as const;

export type TokenName = (typeof CANVAS_TOKENS)[number];
export type Tokens = Record<TokenName, string>;

/** Reads every canvas token through `get('--name')` (e.g. `getComputedStyle(el).getPropertyValue`). */
export function readTokens(get: (name: string) => string): Tokens {
  const out = {} as Tokens;
  for (const name of CANVAS_TOKENS) out[name] = get(`--${name}`).trim() || 'gray';
  return out;
}

/** Camera and backing-store scale of one draw. */
export interface DrawView {
  /** d3-zoom transform (graph → CSS pixels). */
  k: number;
  x: number;
  y: number;
  /** Canvas size in CSS pixels. */
  width: number;
  height: number;
  /** Device pixel ratio of the backing store. */
  dpr: number;
}

export interface DrawEnv {
  tokens: Tokens;
  /** Path object for SVG path data (Path2D in the browser; memoised by the caller). */
  path(d: string): Path2D;
  /** Stale-file hatch pattern, when one could be made. */
  hatch: CanvasPattern | string | null;
  /** Node under the pointer (hover outline). */
  hoverId?: string | null;
  /** Memo for cut node names: `${id}|${scale}` → text (cleared with the scene). */
  labelCache?: Map<string, string>;
}

export interface DrawStats {
  nodes: number;
  edges: number;
  clusters: number;
  level: ZoomLevel;
  /** Directory summaries drawn (far zoom, below {@link SUMMARY_BELOW}). */
  summaries: number;
  /** Clusters that got a summary pill (their titles, and their sub-clusters', step aside). */
  summarized: string[];
}

/** Graph-space rectangle visible in the view (plus a margin for labels and cards). */
export function visibleRect(view: DrawView, margin = 60) {
  return {
    x0: -view.x / view.k - margin,
    y0: -view.y / view.k - margin,
    x1: (view.width - view.x) / view.k + margin,
    y1: (view.height - view.y) / view.k + margin,
  };
}

type Rect = ReturnType<typeof visibleRect>;

function intersects(r: Rect, x0: number, y0: number, x1: number, y1: number): boolean {
  return x1 >= r.x0 && x0 <= r.x1 && y1 >= r.y0 && y0 <= r.y1;
}

function dash(pattern: string | null): number[] {
  return pattern
    ? pattern
        .split(/[\s,]+/)
        .map(Number)
        .filter(Number.isFinite)
    : [];
}

/** Opacity of a node: lens, then search / focus dimming, then the far-zoom fade. */
export function nodeAlpha(n: SceneNode, level: ZoomLevel): number {
  if (n.lensOut) return n.dimmed ? 0.12 : 0.28;
  if (n.lensUncertain) return n.dimmed ? 0.15 : 0.6;
  if (n.dimmed) return 0.2;
  if (level === 'far' && !n.selected) return 0.6;
  return 1;
}

/** Opacity of an edge: dimmed, far zoom, or receding cross-cluster at mid zoom. */
export function edgeAlpha(e: SceneEdge, level: ZoomLevel): number {
  if (e.dimmed) return 0.1;
  if (level === 'far') return 0.25;
  if (level === 'mid' && e.crossCluster) return e.style.opacity * 0.55;
  return e.style.opacity;
}

const curve = line<Position>()
  .x((p) => p.x)
  .y((p) => p.y)
  .curve(curveBasis);

/** Draws the whole scene; returns what was drawn (after viewport culling). */
export function drawScene(
  ctx: CanvasRenderingContext2D,
  scene: Scene,
  view: DrawView,
  env: DrawEnv,
): DrawStats {
  const { tokens } = env;
  const level = zoomLevel(view.k);
  const invK = Math.min(3, inverseScale(view.k));
  ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
  ctx.clearRect(0, 0, view.width, view.height);
  ctx.setTransform(
    view.dpr * view.k,
    0,
    0,
    view.dpr * view.k,
    view.dpr * view.x,
    view.dpr * view.y,
  );
  const rect = visibleRect(view);
  const stats: DrawStats = {
    nodes: 0,
    edges: 0,
    clusters: 0,
    level,
    summaries: 0,
    summarized: [],
  };
  for (const c of scene.clusters) {
    const b = c.box;
    if (!intersects(rect, b.x - b.w / 2, b.y - b.h / 2, b.x + b.w / 2, b.y + b.h / 2)) continue;
    drawCluster(ctx, c, level, invK, tokens);
    stats.clusters++;
  }
  for (const e of scene.edges) {
    if (e.overlay) continue;
    if (!intersects(rect, e.bounds.x0, e.bounds.y0, e.bounds.x1, e.bounds.y1)) continue;
    drawEdge(ctx, e, level, tokens);
    stats.edges++;
  }
  const scale = level === 'far' ? 1 : labelScale(view.k);
  for (const n of scene.nodes) {
    const b = n.box;
    // Cards hang below the node at close zoom.
    if (!intersects(rect, b.x - b.w / 2, b.y - b.h / 2, b.x + b.w / 2, b.y + b.h / 2 + 40)) {
      continue;
    }
    drawNode(ctx, n, level, scale, env);
    stats.nodes++;
  }
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
  if (view.k < SUMMARY_BELOW) {
    ctx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
    const screen = { x0: 0, y0: 0, x1: view.width, y1: view.height };
    for (const c of summaryClusters(scene.clusters, visibleRect(view, 0))) {
      if (drawSummary(ctx, c, view, screen, tokens)) {
        stats.summaries++;
        stats.summarized.push(c.box.id);
      }
    }
  }
  return stats;
}

/**
 * The topmost visible directory groups: the top-level clusters in view, descending while only
 * one (expanded, with sub-clusters) is in view, so a repository under one `packages/` folder
 * summarises its areas rather than one box.
 */
export function summaryClusters(clusters: readonly ClusterView[], rect: Rect): ClusterView[] {
  const ids = new Set(clusters.map((c) => c.box.id));
  const children = new Map<string | null, ClusterView[]>();
  for (const c of clusters) {
    const parent = c.parent !== null && ids.has(c.parent) ? c.parent : null;
    const list = children.get(parent) ?? [];
    list.push(c);
    children.set(parent, list);
  }
  const inView = (list: readonly ClusterView[]) =>
    list.filter((c) => {
      const b = c.box;
      return intersects(rect, b.x - b.w / 2, b.y - b.h / 2, b.x + b.w / 2, b.y + b.h / 2);
    });
  let visible = inView(children.get(null) ?? []);
  for (let depth = 0; depth < 32; depth++) {
    const only = visible.length === 1 ? visible[0] : undefined;
    const below = only && !only.box.collapsed ? inView(children.get(only.box.id) ?? []) : [];
    if (below.length === 0) break;
    visible = below;
  }
  return visible;
}

/**
 * Clusters whose titles a summary replaces: the summarized ones and everything inside them.
 * Titles of groups that got no pill (too small, collapsed, off the summary level) stay.
 */
export function coveredClusters(
  clusters: readonly Pick<ClusterView, 'box' | 'parent'>[],
  summarized: readonly string[],
): Set<string> {
  const covered = new Set(summarized);
  if (covered.size === 0) return covered;
  const parentOf = new Map(clusters.map((c) => [c.box.id, c.parent]));
  for (const c of clusters) {
    const seen = new Set<string>();
    for (
      let p = c.parent;
      p !== null && p !== undefined && !seen.has(p);
      p = parentOf.get(p) ?? null
    ) {
      seen.add(p);
      if (covered.has(p)) {
        covered.add(c.box.id);
        break;
      }
    }
  }
  return covered;
}

/** Screen pixels of a directory summary (name, then count and issues). */
const SUMMARY_PX = { name: 13, detail: 11, padX: 8, padY: 6, gap: 3, minBox: 48 };

/** One readable summary pill centred on its cluster (clamped into the view); false if skipped. */
function drawSummary(
  ctx: CanvasRenderingContext2D,
  c: ClusterView,
  view: DrawView,
  screen: Rect,
  t: Tokens,
): boolean {
  const b = c.box;
  const w = b.w * view.k;
  const h = b.h * view.k;
  if (w < SUMMARY_PX.minBox || h < SUMMARY_PX.minBox / 2) return false;
  const cx0 = b.x * view.k + view.x;
  const cy0 = b.y * view.k + view.y;
  const issues = issueCountText(c.summary.counts);
  const detail = `${c.summary.size} nodes${issues ? ` · ${issues}` : ''}`;
  ctx.font = `650 ${SUMMARY_PX.name}px ${t['font-sans']}`;
  const maxText = Math.max(24, w - SUMMARY_PX.padX * 2);
  const name = fitText(ctx, b.label, maxText);
  const nameW = ctx.measureText(name).width;
  ctx.font = `500 ${SUMMARY_PX.detail}px ${t['font-sans']}`;
  const detailText = fitText(ctx, detail, maxText);
  const detailW = ctx.measureText(detailText).width;
  const pw = Math.max(nameW, detailW) + SUMMARY_PX.padX * 2;
  const ph = SUMMARY_PX.name + SUMMARY_PX.detail + SUMMARY_PX.gap + SUMMARY_PX.padY * 2;
  // Keep the pill inside both its cluster and the view while the cluster is partly off screen.
  const left = Math.max(cx0 - w / 2, screen.x0);
  const right = Math.min(cx0 + w / 2, screen.x1);
  const top = Math.max(cy0 - h / 2, screen.y0);
  const bottom = Math.min(cy0 + h / 2, screen.y1);
  if (right - left < pw || bottom - top < ph) return false;
  const cx = Math.min(Math.max((left + right) / 2, left + pw / 2), right - pw / 2);
  const cy = Math.min(Math.max((top + bottom) / 2, top + ph / 2), bottom - ph / 2);
  const x = cx - pw / 2;
  const y = cy - ph / 2;
  ctx.globalAlpha = 0.94;
  roundRect(ctx, x, y, pw, ph, 6);
  ctx.fillStyle = t.surface;
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
  ctx.lineWidth = 1;
  const worst = c.summary.worst;
  ctx.strokeStyle =
    worst === 'error' || worst === 'warning' ? t[`severity-${worst}`] : t['border-strong'];
  ctx.stroke();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillStyle = t['cluster-title'];
  ctx.font = `650 ${SUMMARY_PX.name}px ${t['font-sans']}`;
  ctx.fillText(name, cx, y + SUMMARY_PX.padY);
  ctx.fillStyle = t.muted;
  ctx.font = `500 ${SUMMARY_PX.detail}px ${t['font-sans']}`;
  ctx.fillText(detailText, cx, y + SUMMARY_PX.padY + SUMMARY_PX.name + SUMMARY_PX.gap);
  return true;
}

/** `text`, cut with an ellipsis to fit `max` pixels in the current font. */
function fitText(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(`${text.slice(0, mid)}…`).width <= max) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, lo)}…`;
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawCluster(
  ctx: CanvasRenderingContext2D,
  c: ClusterView,
  level: ZoomLevel,
  invK: number,
  t: Tokens,
): void {
  const b = c.box;
  const x = b.x - b.w / 2;
  const y = b.y - b.h / 2;
  ctx.globalAlpha = 1;
  roundRect(ctx, x, y, b.w, b.h, b.collapsed ? 12 : 10);
  if (b.collapsed) {
    ctx.fillStyle = t.surface;
    ctx.strokeStyle = t['border-strong'];
    ctx.lineWidth = 1.5;
    ctx.setLineDash([]);
  } else {
    ctx.fillStyle = level === 'far' ? t['cluster-fill-far'] : t['cluster-fill'];
    ctx.strokeStyle = t['cluster-stroke'];
    ctx.lineWidth = invK;
    ctx.setLineDash(b.depth >= 1 ? [4 * invK, 3 * invK] : []);
  }
  ctx.fill();
  ctx.stroke();
  // Severity halo: the innermost clusters holding issues (as in the SVG renderer).
  const haloed = b.collapsed ? c.summary.worst : c.summary.directWorst;
  if (haloed === 'warning' || haloed === 'error') {
    ctx.setLineDash([]);
    ctx.globalAlpha = 0.35;
    ctx.strokeStyle = t[`severity-${haloed}`];
    ctx.lineWidth = 4 * invK;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
}

/** Arrowhead at the end of `points`, tip on the last point (the SVG marker's shape). */
function arrowhead(ctx: CanvasRenderingContext2D, points: readonly Position[]): void {
  const tip = points[points.length - 1];
  const from = points[points.length - 2];
  if (!tip || !from) return;
  const angle = Math.atan2(tip.y - from.y, tip.x - from.x);
  const len = 6 * 0.95;
  const half = 6 * 0.45;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  ctx.beginPath();
  ctx.moveTo(tip.x, tip.y);
  ctx.lineTo(tip.x - len * cos + half * sin, tip.y - len * sin - half * cos);
  ctx.lineTo(tip.x - len * cos - half * sin, tip.y - len * sin + half * cos);
  ctx.closePath();
  ctx.fill();
}

function drawEdge(ctx: CanvasRenderingContext2D, e: SceneEdge, level: ZoomLevel, t: Tokens): void {
  ctx.globalAlpha = edgeAlpha(e, level);
  ctx.strokeStyle = t.edge;
  ctx.fillStyle = t.edge;
  ctx.lineWidth = e.style.width;
  ctx.lineCap = 'round';
  ctx.setLineDash(dash(e.style.dash));
  ctx.beginPath();
  curve.context(ctx)(e.points);
  ctx.stroke();
  ctx.setLineDash([]);
  arrowhead(ctx, e.points);
  if (level === 'close' && !e.dimmed) {
    const mid = polylineMidpoint(e.points);
    if (mid) {
      ctx.globalAlpha = 1;
      ctx.font = `500 10px ${t['font-sans']}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 4;
      ctx.lineJoin = 'round';
      ctx.strokeStyle = t.canvas;
      const label = edgeShortLabel(e.edge);
      ctx.strokeText(label, mid.x, mid.y);
      ctx.fillStyle = t.muted;
      ctx.fillText(label, mid.x, mid.y);
    }
  }
}

const COMPACT_KINDS = new Set(['agent', 'file', 'script']);

function drawNode(
  ctx: CanvasRenderingContext2D,
  n: SceneNode,
  level: ZoomLevel,
  scale: number,
  env: DrawEnv,
): void {
  const t = env.tokens;
  const { box, geo, node } = n;
  const kind = node.kind;
  const grey = n.lensOut;
  ctx.globalAlpha = nodeAlpha(n, level);
  ctx.save();
  ctx.translate(box.x, box.y);
  const outline = env.path(geo.outline);
  const hovered = env.hoverId === n.id;
  // Shape: fill and border (activation mode for rules).
  const dot = kind === 'file' || kind === 'script';
  if (dot) {
    ctx.fillStyle = n.selected ? t.accent : t['node-stroke'];
    ctx.fill(outline);
  } else {
    ctx.fillStyle = kind === 'directory' ? t['node-fill-container'] : t['node-fill'];
    ctx.fill(outline);
    ctx.strokeStyle = n.selected ? t.accent : hovered ? t.text : t['node-stroke'];
    ctx.lineWidth = n.selected ? 2.5 : kind === 'agent' ? 1.5 : n.border === 'dotted' ? 1.75 : 1.25;
    ctx.lineJoin = 'round';
    ctx.lineCap = n.border === 'dotted' ? 'round' : 'butt';
    ctx.setLineDash(
      kind === 'directory'
        ? [5, 3]
        : n.border === 'dashed'
          ? [6, 3.5]
          : n.border === 'dotted'
            ? [1.5, 3]
            : [],
    );
    ctx.stroke(outline);
    ctx.setLineDash([]);
    if (n.inner) {
      ctx.lineWidth = 1;
      ctx.strokeStyle = t['node-stroke'];
      ctx.stroke(env.path(n.inner));
    }
  }
  if (n.stale) {
    if (env.hatch) {
      ctx.fillStyle = env.hatch;
      ctx.fill(outline);
    }
    ctx.strokeStyle = t.text;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([3, 2]);
    ctx.stroke(outline);
    ctx.setLineDash([]);
  }
  if (geo.detail) {
    ctx.fillStyle = t['node-detail'];
    ctx.fill(env.path(geo.detail));
  }
  const far = level === 'far';
  const wide = !far && scale > 1;
  const compact = COMPACT_KINDS.has(kind);
  // Engine ring / client slots: hidden far away, and inside large shapes while names are enlarged.
  if (!far && (compact || !wide)) {
    if (n.ring) {
      const r = geo.ring.r + (geo.compact ? 0.5 : 2.5);
      n.ring.forEach((s, i) => {
        ctx.save();
        const colour = grey ? t.muted : t[`engine-${s.client}`];
        if (s.state === 'excluded') {
          ctx.strokeStyle = t.muted;
          ctx.lineWidth = 2.5;
          ctx.lineCap = 'round';
          ctx.setLineDash([0.8, 2]);
        } else if (s.state === 'none') {
          ctx.strokeStyle = t['node-stroke'];
          ctx.lineWidth = 1.25;
          ctx.globalAlpha *= 0.5;
        } else {
          ctx.strokeStyle = colour;
          ctx.lineWidth = 4;
          ctx.setLineDash(s.state === 'unverified' ? [2.2, 1.4] : []);
        }
        ctx.stroke(env.path(ringArc(geo.ring.x, geo.ring.y, r, i, n.ring?.length ?? 1)));
        ctx.restore();
      });
    } else {
      ctx.beginPath();
      ctx.arc(geo.ring.x, geo.ring.y, geo.ring.r, 0, Math.PI * 2);
      ctx.strokeStyle = grey ? t.muted : t[`engine-${n.engine}`];
      ctx.lineWidth = kind === 'agent' ? 2.5 : dot ? 2 : 3;
      ctx.stroke();
    }
  }
  if (!far) drawLabels(ctx, n, scale, wide, env);
  if (n.severity) {
    ctx.beginPath();
    ctx.arc(geo.severity.x, geo.severity.y, 6.5, 0, Math.PI * 2);
    ctx.fillStyle = grey ? t.muted : t[`severity-${n.severity}`];
    ctx.fill();
    ctx.strokeStyle = t['node-fill'];
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = t[`severity-ink-${n.severity}`];
    ctx.font = `700 9px ${t['font-sans']}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(SEVERITY_GLYPH[n.severity], geo.severity.x, geo.severity.y);
  }
  if (n.pinned) {
    const at = geo.compact
      ? { x: geo.ring.x - geo.ring.r * 0.75, y: geo.ring.y + geo.ring.r * 0.75 }
      : { x: box.w / 2 - 9, y: box.h / 2 - 9 };
    const pin = env.path(pinPath(at.x, at.y));
    ctx.fillStyle = t.muted;
    ctx.strokeStyle = t.muted;
    ctx.lineWidth = 1.4;
    ctx.lineCap = 'round';
    ctx.fill(pin);
    ctx.stroke(pin);
  }
  if (n.badge) {
    const text = `AI ${SEVERITY_GLYPH[n.badge.worst]}${n.badge.total > 1 ? ` ${n.badge.total}` : ''}`;
    const w = 8 + text.length * 5.6;
    const x = -box.w / 2 - 4;
    const y = -box.h / 2 - 2;
    roundRect(ctx, x, y - 6.5, w, 13, 6);
    ctx.fillStyle = t[`severity-${n.badge.worst}`];
    ctx.fill();
    ctx.strokeStyle = n.badge.stale > 0 ? t.text : t['node-fill'];
    ctx.lineWidth = 1.5;
    ctx.setLineDash(n.badge.stale > 0 ? [2, 1.5] : []);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = t[`severity-ink-${n.badge.worst}`];
    ctx.font = `700 9px ${t['font-sans']}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x + 4, y);
  }
  if (level === 'close') drawCard(ctx, n, t);
  ctx.restore();
}

/** Node name (enlarged and cut to its column when zoomed out) and the kind caption. */
function drawLabels(
  ctx: CanvasRenderingContext2D,
  n: SceneNode,
  scale: number,
  wide: boolean,
  env: DrawEnv,
): void {
  const t = env.tokens;
  const { geo } = n;
  const compact = COMPACT_KINDS.has(n.node.kind);
  const size = wide ? LABEL_PX * scale : LABEL_PX;
  ctx.font = `600 ${size}px ${t['font-sans']}`;
  ctx.textBaseline = 'middle';
  const key = `${n.id}|${wide ? scale : 1}`;
  let text = env.labelCache?.get(key);
  if (text === undefined) {
    let max = Math.max(3, Math.floor(wide ? geo.wide.maxChars / scale : geo.maxChars));
    text = truncateLabel(n.node.name, max);
    if (wide) {
      // The character estimate is rough: measure and cut until the name fits its column.
      while (max > 3 && ctx.measureText(text).width > geo.wide.width) {
        max--;
        text = truncateLabel(n.node.name, max);
      }
    }
    env.labelCache?.set(key, text);
  }
  const x = wide ? geo.wide.x : geo.label.x;
  const y = wide ? (geo.compact ? geo.label.y : geo.ring.y) : geo.label.y;
  ctx.textAlign = wide ? 'left' : geo.label.anchor === 'middle' ? 'center' : 'left';
  if (compact) {
    ctx.lineWidth = 3;
    ctx.lineJoin = 'round';
    ctx.strokeStyle = t['node-halo'];
    ctx.strokeText(text, x, y);
  }
  ctx.fillStyle = n.selected ? t.accent : t.text;
  ctx.fillText(text, x, y);
  if (!wide && geo.caption) {
    ctx.font = `10px ${t['font-sans']}`;
    ctx.fillStyle = t.muted;
    ctx.textAlign = geo.caption.anchor === 'middle' ? 'center' : 'left';
    ctx.fillText(
      truncateLabel(nodeCaption(n.node), geo.maxChars + 4),
      geo.caption.x,
      geo.caption.y,
    );
  }
}

/** Close-zoom card under the node (badges, description, globs), as in the SVG renderer. */
function drawCard(ctx: CanvasRenderingContext2D, n: SceneNode, t: Tokens): void {
  const { box } = n;
  const width = Math.max(20, Math.floor((box.w + 16) / 4));
  const lines = nodeCardLines(n.node, n.diagnosticCount, width);
  const x = -box.w / 2 + 2;
  let y = box.h / 2 + 2 + 7;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  const rows: [string | null, string, string][] = [
    [lines.badges, `600 7px ${t['font-sans']}`, t.text],
    [lines.description[0] ?? null, `7px ${t['font-sans']}`, t.muted],
    [lines.description[1] ?? null, `7px ${t['font-sans']}`, t.muted],
    [lines.globs, `7px ${t['font-mono']}`, t.muted],
  ];
  for (const [text, font, colour] of rows) {
    if (text === null) continue;
    ctx.font = font;
    ctx.fillStyle = colour;
    ctx.fillText(text, x, y);
    y += 7 * 1.25;
  }
}
