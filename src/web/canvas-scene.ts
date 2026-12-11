import { type Quadtree, quadtree } from 'd3';
import type { AgentEdge, AgentNode, Position, Severity } from '../core';
import type { Box } from '../layout';
import type { RingSegment } from './client-matrix';
import {
  type ClusterView,
  dimmer,
  edgePoints,
  isOverlayEdge,
  type NodeDatum,
  type Renderer,
  type RenderInput,
} from './graph-render';
import { type Engine, type FindingBadge, nodeEngine } from './model';
import { type BorderStyle, type NodeGeometry, nodeGeometry, ruleBorder } from './shapes';
import { type EdgeStyle, edgeStyle } from './theme';

/**
 * Canvas scene (UI5): the graph as plain draw data, built once per render input and redrawn on
 * every camera move without touching the DOM. Pure apart from D3's quadtree.
 */

/** Drawn node count from which the graph switches to the canvas renderer. */
export const CANVAS_THRESHOLD = 400;

/** `?render=` override: a renderer, or a node-count threshold. */
export type RendererOverride = Renderer | number | null;

/**
 * Reads `render` from a query string: `svg`, `canvas`, or a threshold (a positive integer).
 * Anything else is no override.
 */
export function parseRendererOverride(search: string): RendererOverride {
  const value = new URLSearchParams(search).get('render');
  if (value === 'svg' || value === 'canvas') return value;
  if (value !== null && /^\d{1,7}$/.test(value)) {
    const n = Number(value);
    return n > 0 ? n : null;
  }
  return null;
}

/** Canvas from {@link CANVAS_THRESHOLD} drawn nodes, unless the override says otherwise. */
export function chooseRenderer(nodeCount: number, override: RendererOverride = null): Renderer {
  if (override === 'svg' || override === 'canvas') return override;
  const threshold = typeof override === 'number' ? override : CANVAS_THRESHOLD;
  return nodeCount >= threshold ? 'canvas' : 'svg';
}

export interface SceneNode extends NodeDatum {
  id: string;
  geo: NodeGeometry;
  /** Inner outline of a double-bordered (agent-decides) rule. */
  inner: string | null;
  engine: Engine;
  border: BorderStyle | null;
  selected: boolean;
  dimmed: boolean;
  lensOut: boolean;
  lensUncertain: boolean;
  stale: boolean;
  pinned: boolean;
  severity: Severity | null;
  badge: FindingBadge | null;
  ring: readonly RingSegment[] | null;
  diagnosticCount: number;
}

export interface SceneEdge {
  id: string;
  edge: AgentEdge;
  points: Position[];
  /** Position among the self-loops of one node (0 for other edges). */
  loopIndex: number;
  /** Bounding box of the route (for viewport culling). */
  bounds: { x0: number; y0: number; x1: number; y1: number };
  style: EdgeStyle;
  dimmed: boolean;
  crossCluster: boolean;
  /** Drawn by the SVG overlay (selection / load path); the canvas skips it. */
  overlay: boolean;
}

export interface HitIndex {
  tree: Quadtree<SceneNode>;
  /** Largest half width / height of any node box (search radius). */
  halfW: number;
  halfH: number;
  /** Draw order (later = on top). */
  order: ReadonlyMap<string, number>;
}

export interface Scene {
  nodes: SceneNode[];
  edges: SceneEdge[];
  clusters: readonly ClusterView[];
  byId: Map<string, SceneNode>;
  hit: HitIndex;
}

function routeBounds(points: readonly Position[]): SceneEdge['bounds'] {
  let x0 = Number.POSITIVE_INFINITY;
  let y0 = Number.POSITIVE_INFINITY;
  let x1 = Number.NEGATIVE_INFINITY;
  let y1 = Number.NEGATIVE_INFINITY;
  for (const p of points) {
    x0 = Math.min(x0, p.x);
    y0 = Math.min(y0, p.y);
    x1 = Math.max(x1, p.x);
    y1 = Math.max(y1, p.y);
  }
  return { x0, y0, x1, y1 };
}

export function buildHitIndex(nodes: readonly SceneNode[]): HitIndex {
  let halfW = 0;
  let halfH = 0;
  const order = new Map<string, number>();
  nodes.forEach((n, i) => {
    halfW = Math.max(halfW, n.box.w / 2);
    halfH = Math.max(halfH, n.box.h / 2);
    order.set(n.id, i);
  });
  const tree = quadtree<SceneNode>()
    .x((n) => n.box.x)
    .y((n) => n.box.y)
    .addAll([...nodes]);
  return { tree, halfW, halfH, order };
}

/**
 * Node whose box contains the graph point (x, y), the one drawn last when boxes overlap; null
 * on empty canvas. Only quadtree cells within one box size of the point are visited.
 */
export function hitTest(index: HitIndex, x: number, y: number): string | null {
  const x0 = x - index.halfW;
  const x1 = x + index.halfW;
  const y0 = y - index.halfH;
  const y1 = y + index.halfH;
  let best: SceneNode | null = null;
  let bestOrder = -1;
  index.tree.visit((quad, qx0, qy0, qx1, qy1) => {
    if (!quad.length) {
      let leaf: typeof quad | undefined = quad;
      while (leaf && !leaf.length) {
        const n = (leaf as { data: SceneNode }).data;
        const b = n.box;
        if (Math.abs(x - b.x) * 2 <= b.w && Math.abs(y - b.y) * 2 <= b.h) {
          const order = index.order.get(n.id) ?? 0;
          if (order > bestOrder) {
            best = n;
            bestOrder = order;
          }
        }
        leaf = (leaf as { next?: typeof quad }).next;
      }
    }
    return qx0 > x1 || qy0 > y1 || qx1 < x0 || qy1 < y0;
  });
  return (best as SceneNode | null)?.id ?? null;
}

/** Draw data for the canvas renderer, from the same input the SVG renderer takes. */
export function buildScene(input: RenderInput): Scene {
  const dimmed = dimmer(input);
  const nodes: SceneNode[] = [];
  for (const node of input.nodes) {
    const box = input.layout.nodes[node.id];
    if (!box) continue;
    nodes.push(sceneNode(node, box, input, dimmed));
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const loops = new Map<string, number>();
  const edges: SceneEdge[] = [];
  for (const edge of input.edges) {
    const route = input.layout.edges[edge.id];
    if (!route) continue;
    let loopIndex = 0;
    if (edge.source === edge.target) {
      loopIndex = loops.get(edge.source) ?? 0;
      loops.set(edge.source, loopIndex + 1);
    }
    const points = edgePoints(edge, route.points, byId, loopIndex);
    edges.push({
      id: edge.id,
      edge,
      points,
      loopIndex,
      bounds: routeBounds(points),
      style: edgeStyle(edge),
      dimmed: dimmed(edge.source) || dimmed(edge.target),
      crossCluster:
        input.clusterOf !== undefined &&
        input.clusterOf[edge.source] !== input.clusterOf[edge.target],
      overlay: isOverlayEdge(edge, input),
    });
  }
  return { nodes, edges, clusters: input.clusters ?? [], byId, hit: buildHitIndex(nodes) };
}

function sceneNode(
  node: AgentNode,
  box: Box,
  input: RenderInput,
  dimmed: (id: string) => boolean,
): SceneNode {
  const severity = input.severities.get(node.id) ?? null;
  const border = node.kind === 'rule' ? ruleBorder(node.attributes.activation) : null;
  return {
    id: node.id,
    node,
    box,
    geo: nodeGeometry(node.kind, box.w, box.h, severity !== null),
    inner: border === 'double' ? nodeGeometry(node.kind, box.w - 8, box.h - 8).outline : null,
    engine: nodeEngine(node),
    border,
    selected: node.id === input.selectedId,
    dimmed: dimmed(node.id),
    lensOut: input.lensDim?.out.has(node.id) ?? false,
    lensUncertain: input.lensDim?.uncertain.has(node.id) ?? false,
    stale: input.staleNodeIds?.has(node.id) ?? false,
    pinned: input.pinnedIds?.has(node.id) ?? false,
    severity,
    badge: input.findingBadges?.get(node.id) ?? null,
    ring: input.ringSegments?.get(node.id) ?? null,
    diagnosticCount: input.diagnosticCounts?.get(node.id) ?? 0,
  };
}

/**
 * Moves a node while it is dragged: its box, and the routes of its edges drawn straight between
 * the shapes (as the SVG renderer does). Edges of the dragged node are drawn by the canvas
 * meanwhile (the overlay copies are hidden), so `overlay` is cleared on them.
 */
export function moveSceneNode(scene: Scene, id: string, x: number, y: number): void {
  const n = scene.byId.get(id);
  if (!n) return;
  n.box = { ...n.box, x, y };
  for (const e of scene.edges) {
    if (e.edge.source !== id && e.edge.target !== id) continue;
    const bothDrawn = scene.byId.has(e.edge.source) && scene.byId.has(e.edge.target);
    if (!bothDrawn) continue;
    e.points = edgePoints(e.edge, [], scene.byId, e.loopIndex);
    e.bounds = routeBounds(e.points);
    e.overlay = false;
  }
}

/** Draw coalescing: at most one pending animation frame; `cancel` leaves it ready again. */
export interface FrameScheduler {
  request(): void;
  cancel(): void;
  readonly pending: boolean;
}

/**
 * Runs `draw` once in the next frame however often `request` is called before it. `cancel`
 * (effect cleanup) drops the pending frame and clears its id, so a later `request` schedules
 * again: React StrictMode replays effects (cleanup, then setup) on one component instance.
 */
export function createFrameScheduler(
  draw: () => void,
  raf: (cb: () => void) => number = (cb) => requestAnimationFrame(cb),
  caf: (id: number) => void = (id) => cancelAnimationFrame(id),
): FrameScheduler {
  let id: number | null = null;
  return {
    request() {
      if (id !== null) return;
      id = raf(() => {
        id = null;
        draw();
      });
    },
    cancel() {
      if (id !== null) caf(id);
      id = null;
    },
    get pending() {
      return id !== null;
    },
  };
}

/** Client coordinates of a pointer. */
export interface ClientPoint {
  clientX: number;
  clientY: number;
}
interface TouchLike extends ClientPoint {
  identifier: number;
}
interface TouchListLike {
  readonly length: number;
  [index: number]: TouchLike | undefined;
}

function touchList(event: object, key: 'changedTouches' | 'touches'): TouchListLike | null {
  const list = (event as Record<string, unknown>)[key];
  return list && typeof (list as TouchListLike).length === 'number'
    ? (list as TouchListLike)
    : null;
}

/** Number of fingers down for a touch event; 0 for mouse, pen and wheel input. */
export function touchCount(event: object): number {
  return touchList(event, 'touches')?.length ?? 0;
}

/**
 * Where a mouse, pointer or touch event happened, in client coordinates. Touch events carry no
 * `clientX`: the touch with `identifier` (what D3's drag passes for touch gestures) is looked up
 * in `changedTouches`, then `touches`; without an identifier the first changed touch is used.
 * Null when no point can be found.
 */
export function eventClientPoint(event: unknown, identifier?: unknown): ClientPoint | null {
  if (!event || typeof event !== 'object') return null;
  const e = event as Partial<ClientPoint>;
  if (typeof e.clientX === 'number' && typeof e.clientY === 'number') {
    return { clientX: e.clientX, clientY: e.clientY };
  }
  for (const key of ['changedTouches', 'touches'] as const) {
    const list = touchList(event, key);
    if (!list) continue;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (!t) continue;
      if (typeof identifier === 'number' && t.identifier !== identifier) continue;
      return { clientX: t.clientX, clientY: t.clientY };
    }
  }
  return null;
}
