import { curveBasis, drag, line, type Selection, select } from 'd3';
import type { AgentEdge, AgentNode, Position, Severity } from '../core';
import type { Box, ClusterBox, LayoutResult } from '../layout';
import { activationLabel } from './activation';
import { type AnnotationView, annotationLanes, arcGeometry } from './annotations';
import { loadedByText, type RingSegment, ringArc } from './client-matrix';
import { CLIENT_LABELS } from './context-model';
import { edgeLabel, edgeShortLabel } from './edge-labels';
import { nestedReadingOrder, rovingStep, rovingTabStop } from './graph-nav';
import { ENGINE_LABELS, type FindingBadge, type LensDim, nodeEngine } from './model';
import { type ClusterSummary, issueCountText, kindSummaryText, nodeCardLines } from './node-card';
import { LABEL_PX } from './semantic-zoom';
import {
  canTweenPath,
  clipRoute,
  nodeCaption,
  nodeGeometry,
  parseTranslate,
  polylineMidpoint,
  routeToPoint,
  ruleBorder,
  selfLoopOnShape,
  truncateLabel,
} from './shapes';
import { edgeStyle, motionDuration, SEVERITY_GLYPH } from './theme';

/** A cluster as drawn: its layout box, summary (counts, worst severity) and parent. */
export interface ClusterView {
  box: ClusterBox;
  summary: ClusterSummary;
  parent: string | null;
  path: string;
}

export interface RenderInput {
  nodes: readonly AgentNode[];
  edges: readonly AgentEdge[];
  layout: LayoutResult;
  /** Directory clusters (parents before children); none in an unclustered view. */
  clusters?: readonly ClusterView[];
  /** Innermost drawn cluster of each node, for keyboard reading order. */
  clusterOf?: Readonly<Record<string, string>>;
  /** Pinned node ids (drawn with a pin mark). */
  pinnedIds?: ReadonlySet<string>;
  /** Diagnostics per node at the shown severities (close-zoom cards). */
  diagnosticCounts?: ReadonlyMap<string, number>;
  matches: ReadonlySet<string> | null;
  /** When set, nodes outside this set (and edges touching them) are dimmed. */
  focusIds: ReadonlySet<string> | null;
  selectedId: string | null;
  severities: ReadonlyMap<string, Severity>;
  /** Edges on the selected node's path to its nearest instruction; animated flow overlay. */
  flowEdgeIds: ReadonlySet<string>;
  /**
   * Clients that load each node (UI3): one ring slot per client; nodes without an entry keep the
   * single adapter-engine ring.
   */
  ringSegments?: ReadonlyMap<string, readonly RingSegment[]>;
  /**
   * AI annotation layer (H4), all absent while annotations are off, so the graph is drawn exactly
   * as without findings: dotted arcs between cited nodes, finding badges, stale hatching.
   */
  annotations?: readonly AnnotationView[];
  /** Selected finding (its arcs are drawn emphasized). */
  selectedFindingId?: string | null;
  /** Finding badge per node (shown findings). */
  findingBadges?: ReadonlyMap<string, FindingBadge>;
  /** Files added or changed since the last analysis (hatched outline). */
  staleNodeIds?: ReadonlySet<string>;
  /** Client lens: nodes the client does not read (`out`) or may not read (`uncertain`). */
  lensDim?: LensDim | null;
  /**
   * `svg` (default) draws everything as SVG. `canvas` (UI5, large graphs): a `<canvas>` under the
   * SVG draws cluster boxes, nodes and edges; the SVG keeps only an overlay: invisible node
   * proxies (roving focus, keyboard, aria, hover anchors), cluster headers, the edges of the
   * selection and its load path, and the AI annotation arcs.
   */
  renderer?: Renderer;
}

export type Renderer = 'svg' | 'canvas';

/** Quick actions on a node (hover card buttons; O / F / P on a focused node). */
export type NodeAction = 'open' | 'focus' | 'pin';

/** Keys for the quick actions on a focused node. */
export const NODE_ACTION_KEYS: Readonly<Record<string, NodeAction>> = {
  o: 'open',
  f: 'focus',
  p: 'pin',
};

export interface RenderCallbacks {
  /** Quick action from the keyboard on a focused node. */
  onNodeAction?(id: string, action: NodeAction): void;
  onSelect(id: string): void;
  onPin(id: string, position: Position): void;
  /** Keyboard focus landed on a node (graph coordinates of its centre); used to pan it into view. */
  onFocusNode?(id: string, center: Position, element: SVGGElement): void;
  /** Keyboard focus left a node. */
  onBlurNode?(id: string): void;
  /** Pointer entered (element) or left (null) a node. */
  onHoverNode?(id: string, element: SVGGElement | null): void;
  /** Expand / collapse a cluster. */
  onToggleCluster?(id: string): void;
  /** Keyboard focus landed on a cluster header (graph coordinates of the cluster centre). */
  onFocusCluster?(id: string, center: Position, element: SVGGraphicsElement): void;
  /** An AI annotation arc was clicked. */
  onSelectFinding?(findingId: string): void;
}

export interface NodeDatum {
  node: AgentNode;
  box: Box;
}

/** An edge element's datum as far as other modules need it. */
export type EdgeDatumLike = Pick<EdgeDatum, 'edge'>;

interface EdgeDatum {
  edge: AgentEdge;
  points: Position[];
  /** Position among the self-loops of one node (0 for other edges). */
  loopIndex: number;
}

const pathOf = line<Position>()
  .x((p) => p.x)
  .y((p) => p.y)
  .curve(curveBasis);

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
}

/**
 * Exiting elements are tagged so later joins skip them (a returning node gets a fresh element
 * instead of one that is about to be removed), then fade out.
 */
function fadeOut<D>(exit: Selection<SVGGElement, D, SVGGElement, unknown>, duration: number) {
  exit.classed('exiting', true).interrupt('layout');
  if (duration === 0) exit.remove();
  else exit.transition('exit').duration(duration).style('opacity', 0).remove();
}

/**
 * Ensures the layer groups exist inside the D3-owned root `<g>`: cluster boxes, then edges, then
 * cluster headers (above edges, so an edge crossing a title never takes its clicks), then nodes.
 */
function layers(root: SVGGElement) {
  const g = select(root);
  if (g.select('g.clusters').empty()) g.insert('g', ':first-child').attr('class', 'clusters');
  if (g.select('g.edges').empty()) g.append('g').attr('class', 'edges');
  if (g.select('g.cluster-heads').empty()) g.append('g').attr('class', 'cluster-heads');
  if (g.select('g.nodes').empty()) g.append('g').attr('class', 'nodes');
  return {
    root: g,
    clusters: g.select<SVGGElement>('g.clusters'),
    heads: g.select<SVGGElement>('g.cluster-heads'),
    edges: g.select<SVGGElement>('g.edges'),
    nodes: g.select<SVGGElement>('g.nodes'),
  };
}

/** Arrowhead matching the edge state: load-path flow, incident to the selection, or plain. */
function markerFor(edge: AgentEdge, input: RenderInput): string {
  if (input.flowEdgeIds.has(edge.id)) return 'arrow-flow';
  if (
    input.selectedId !== null &&
    (edge.source === input.selectedId || edge.target === input.selectedId)
  ) {
    return 'arrow-incident';
  }
  return 'arrow';
}

/** Last target each element was sent to, so re-renders never restart an identical tween. */
const targets = new WeakMap<Element, string>();

/**
 * Moves `attr` to `next`: tweens when motion is allowed and the change can be interpolated,
 * otherwise sets it. A render that asks for the same target as the running tween is a no-op.
 */
function moveAttr(
  el: Element,
  attr: string,
  next: string,
  duration: number,
  tweenable: (from: string | null, to: string) => boolean,
): void {
  const key = `${attr}:${next}`;
  if (targets.get(el) === key && el.getAttribute(attr) !== null) return;
  const previous = targets.get(el)?.slice(attr.length + 1) ?? el.getAttribute(attr);
  targets.set(el, key);
  const sel = select(el);
  if (duration > 0 && previous !== null && previous !== next && tweenable(previous, next)) {
    sel.transition('layout').duration(duration).attr(attr, next);
  } else {
    sel.interrupt('layout').attr(attr, next);
  }
}

const always = () => true;

/**
 * Roving tab stop per canvas: the item (node or cluster header) that last had keyboard focus,
 * the reading order, and the focusable element of each item.
 */
interface RovingState {
  focused: string | null;
  order: string[];
  elements: Map<string, SVGGElement>;
}

const roving = new WeakMap<SVGGElement, RovingState>();

function updateTabStops(state: RovingState, stop: string | null): void {
  for (const [id, el] of state.elements) el.setAttribute('tabindex', id === stop ? '0' : '-1');
}

/** Roving focus: remember the focused item and make it the single tab stop. */
function onItemFocus(root: SVGGElement, id: string): void {
  const state = roving.get(root);
  if (!state) return;
  state.focused = id;
  updateTabStops(state, id);
}

/** Arrow / Home / End move focus along the reading order; returns true when handled. */
function onItemArrow(root: SVGGElement, id: string, event: KeyboardEvent): boolean {
  const state = roving.get(root);
  const next = rovingStep(state?.order ?? [], id, event.key);
  if (next === null) return false;
  event.preventDefault();
  state?.elements.get(next)?.focus();
  return true;
}

/**
 * Edges the SVG overlay keeps in canvas mode: the selected node's load path (animated flow) and
 * the edges incident to the selection (arrowheads in the selection ink).
 */
export function isOverlayEdge(edge: AgentEdge, input: RenderInput): boolean {
  if (input.flowEdgeIds.has(edge.id)) return true;
  return (
    input.selectedId !== null &&
    (edge.source === input.selectedId || edge.target === input.selectedId)
  );
}

/**
 * Graph dimming. Focus wins over search: the selection neighborhood stays bright even when a
 * search query is active (search still filters the node list).
 */
export function dimmer(input: Pick<RenderInput, 'focusIds' | 'matches'>): (id: string) => boolean {
  return (id) => {
    if (input.focusIds !== null) return !input.focusIds.has(id);
    if (input.matches !== null) return !input.matches.has(id);
    return false;
  };
}

/** Route between the rendered shapes; self-loops are drawn on the shape outline too. */
export function edgePoints(
  edge: AgentEdge,
  layoutPoints: readonly Position[],
  nodes: ReadonlyMap<string, NodeDatum>,
  loopIndex = 0,
): Position[] {
  const source = nodes.get(edge.source);
  const target = nodes.get(edge.target);
  if (!source || !target) return [...layoutPoints];
  if (edge.source === edge.target) {
    return selfLoopOnShape({ kind: source.node.kind, box: source.box }, loopIndex);
  }
  return clipRoute(
    layoutPoints,
    { kind: source.node.kind, box: source.box },
    { kind: target.node.kind, box: target.box },
  );
}

/**
 * Route of an edge incident to a dragged node: on the shapes when both ends are drawn, else a
 * straight line from the dragged shape to the far end's laid-out point (an endpoint hidden in a
 * collapsed cluster keeps its anchor on the cluster box).
 */
function dragPoints(
  e: EdgeDatum,
  draggedId: string,
  nodes: ReadonlyMap<string, NodeDatum>,
): Position[] {
  const source = nodes.get(e.edge.source);
  const target = nodes.get(e.edge.target);
  if (source && target) return edgePoints(e.edge, [], nodes, e.loopIndex);
  const dragged = nodes.get(draggedId);
  const isSource = e.edge.source === draggedId;
  const far = isSource ? e.points[e.points.length - 1] : e.points[0];
  if (!dragged || !far) return [...e.points];
  return routeToPoint({ kind: dragged.node.kind, box: dragged.box }, far, isSource);
}

function labelPosition(points: readonly Position[]): string {
  const mid = polylineMidpoint(points) ?? { x: 0, y: 0 };
  return `translate(${Math.round(mid.x)},${Math.round(mid.y)})`;
}

/**
 * D3 data joins for edges and nodes. React never touches anything below `root`.
 * `callbacks` is read at event time so handlers bound on enter stay current.
 * Position changes (layout, filters) animate for ~300 ms unless reduced motion is preferred.
 */
/** Renderer each canvas root was last drawn with. */
const renderers = new WeakMap<SVGGElement, Renderer>();

export function renderGraph(
  root: SVGGElement,
  input: RenderInput,
  callbacks: { current: RenderCallbacks },
): void {
  const doc = root.ownerDocument;
  const before = doc.activeElement;
  /** Item that had keyboard focus before this render (null: the empty-graph stand-in). */
  const focused =
    before && root.contains(before)
      ? before.classList.contains(EMPTY_FOCUS_CLASS)
        ? null
        : (roving.get(root)?.focused ?? null)
      : undefined;
  drawGraph(root, input, callbacks);
  if (focused === undefined) return;
  // Keyboard focus was in the graph. When its element went away (renderer switch, filters,
  // collapse) or is leaving (an exiting node), focus the item's new element, else the tab stop
  // (the selection, else the first item), else the empty-graph stand-in: never the page body.
  // This runs after the nodes are positioned, so the focus pan sees the right bounds.
  const state = roving.get(root);
  const active = doc.activeElement;
  const stillThere =
    active !== null &&
    root.contains(active) &&
    (focused === null
      ? active.classList.contains(EMPTY_FOCUS_CLASS)
      : state?.elements.get(focused) === active);
  if (stillThere) return;
  const target = rovingTabStop(state?.order ?? [], focused, input.selectedId);
  const el =
    (target === null ? undefined : state?.elements.get(target)) ??
    root.querySelector<SVGGElement>(`g.${EMPTY_FOCUS_CLASS}`);
  el?.focus({ preventScroll: true });
}

/** Class of the focusable stand-in drawn while no item is visible. */
export const EMPTY_FOCUS_CLASS = 'empty-focus';
export const EMPTY_FOCUS_LABEL = 'Graph, no visible items';

function drawGraph(
  root: SVGGElement,
  input: RenderInput,
  callbacks: { current: RenderCallbacks },
): void {
  const mode = input.renderer ?? 'svg';
  if (renderers.get(root) !== mode) {
    // Switching renderer: full nodes and proxies have different children, so start clean.
    if (renderers.has(root)) {
      select(root).selectAll('*').interrupt('layout').interrupt('exit');
      select(root).selectAll(':scope > *').remove();
    }
    renderers.set(root, mode);
  }
  const canvas = mode === 'canvas';
  // No tweens in canvas mode: the canvas jumps, so the overlay must too.
  const duration = canvas ? 0 : motionDuration(prefersReducedMotion());
  const {
    root: rootSel,
    clusters: clusterLayer,
    heads: headLayer,
    edges: edgeLayer,
    nodes: nodeLayer,
  } = layers(root);
  const clusterViews = input.clusters ?? [];
  renderClusters(clusterLayer, canvas ? [] : clusterViews, duration, callbacks);
  renderClusterHeads(root, headLayer, clusterViews, duration, callbacks);
  const nodeData: NodeDatum[] = input.nodes.flatMap((node) => {
    const box = input.layout.nodes[node.id];
    return box ? [{ node, box }] : [];
  });
  const nodeById = new Map(nodeData.map((d) => [d.node.id, d]));
  const loops = new Map<string, number>();
  const edgeData: EdgeDatum[] = input.edges.flatMap((edge) => {
    const route = input.layout.edges[edge.id];
    if (!route) return [];
    if (canvas && !isOverlayEdge(edge, input)) return [];
    let loopIndex = 0;
    if (edge.source === edge.target) {
      loopIndex = loops.get(edge.source) ?? 0;
      loops.set(edge.source, loopIndex + 1);
    }
    return [{ edge, loopIndex, points: edgePoints(edge, route.points, nodeById, loopIndex) }];
  });
  const dimmed = dimmer(input);

  const edgeSel = edgeLayer
    .selectAll<SVGGElement, EdgeDatum>('g.edge:not(.exiting)')
    .data(edgeData, (d) => d.edge.id)
    .join(
      (enter) => {
        const g = enter.append('g');
        g.append('path').attr('class', 'edge-hit');
        g.append('path').attr('class', 'edge-line');
        g.append('path').attr('class', 'edge-flow');
        const label = g.append('g').attr('class', 'edge-label');
        label.append('text').attr('text-anchor', 'middle').attr('dy', '0.35em');
        g.append('title');
        return g;
      },
      (update) => update,
      (exit) => fadeOut(exit, duration),
    );
  edgeSel
    .attr('class', (d) => `edge evidence-${d.edge.evidence} relation-${d.edge.relation}`)
    .classed('dimmed', (d) => dimmed(d.edge.source) || dimmed(d.edge.target))
    .classed(
      'incident',
      (d) => input.selectedId !== null && [d.edge.source, d.edge.target].includes(input.selectedId),
    )
    .classed('flow', (d) => input.flowEdgeIds.has(d.edge.id))
    .classed(
      'cross-cluster',
      (d) =>
        input.clusterOf !== undefined &&
        input.clusterOf[d.edge.source] !== input.clusterOf[d.edge.target],
    )
    .style('--edge-opacity', (d) => String(edgeStyle(d.edge).opacity));
  edgeSel.each(function (d) {
    const g = select(this);
    const next = pathOf(d.points) ?? '';
    const style = edgeStyle(d.edge);
    const lineSel = g.select<SVGPathElement>('path.edge-line');
    lineSel
      .attr('stroke-width', style.width)
      .attr('stroke-dasharray', style.dash)
      .attr('marker-end', `url(#${markerFor(d.edge, input)})`);
    const label = g.select<SVGGElement>('g.edge-label');
    label.select('text').text(edgeShortLabel(d.edge));
    for (const path of g.selectAll<SVGPathElement, unknown>('path').nodes()) {
      moveAttr(path, 'd', next, duration, canTweenPath);
    }
    const labelNode = label.node();
    if (labelNode) moveAttr(labelNode, 'transform', labelPosition(d.points), duration, always);
  });
  edgeSel
    .select('title')
    .text(
      (d) =>
        `${edgeLabel(d.edge)} · ${d.edge.relation} (${d.edge.evidence}` +
        `${d.edge.confidence === undefined ? '' : `, confidence ${d.edge.confidence}`}): ` +
        d.edge.explanation,
    );

  renderAnnotations(rootSel, input, nodeById, dimmed, callbacks);

  const nodeSel = nodeLayer
    .selectAll<SVGGElement, NodeDatum>('g.node:not(.exiting)')
    .data(nodeData, (d) => d.node.id)
    .join(
      (enter) => {
        const g = enter.append('g');
        g.append('rect').attr('class', 'node-hit');
        g.attr('tabindex', -1).attr('role', 'button').attr('aria-keyshortcuts', 'O F P');
        bindNodeKeyboard(g, root, callbacks);
        // Canvas proxies: focus, keyboard and aria only; the canvas draws the node and a
        // quadtree in `GraphCanvas` answers pointer hits.
        if (canvas) return g;
        g.append('path').attr('class', 'shape');
        g.append('path').attr('class', 'shape-inner');
        g.append('path').attr('class', 'detail');
        g.append('circle').attr('class', 'engine-ring');
        g.append('g').attr('class', 'client-ring');
        g.append('text').attr('class', 'label').attr('dy', '0.35em');
        g.append('text').attr('class', 'caption').attr('dy', '0.35em');
        const severity = g.append('g').attr('class', 'severity');
        severity.append('circle').attr('r', 6.5);
        severity.append('text').attr('text-anchor', 'middle').attr('dy', '0.35em');
        g.append('title');
        g.append('path').attr('class', 'pin-mark');
        const card = g.append('text').attr('class', 'card');
        card.append('tspan').attr('class', 'card-badges');
        card.append('tspan').attr('class', 'card-desc card-desc-1');
        card.append('tspan').attr('class', 'card-desc card-desc-2');
        card.append('tspan').attr('class', 'card-globs');
        g.on('pointerenter pointermove', function (event: PointerEvent, d) {
          // No hover card while a button is held (dragging / panning).
          if (event.buttons !== 0) return;
          callbacks.current.onHoverNode?.(d.node.id, this);
        });
        g.on('pointerleave', (_event: PointerEvent, d) => {
          callbacks.current.onHoverNode?.(d.node.id, null);
        });
        g.on('click', (event: MouseEvent, d) => {
          event.stopPropagation();
          callbacks.current.onSelect(d.node.id);
        });
        g.call(dragBehavior(edgeLayer, callbacks));
        return g;
      },
      (update) => update,
      (exit) => fadeOut(exit, duration),
    );
  nodeSel
    .attr('class', (d) => {
      const engine = nodeEngine(d.node);
      const parts = ['node', `kind-${d.node.kind}`, `engine-${engine}`];
      if (d.node.kind === 'rule') parts.push(`border-${ruleBorder(d.node.attributes.activation)}`);
      return parts.join(' ');
    })
    .classed('selected', (d) => d.node.id === input.selectedId)
    .classed('dimmed', (d) => dimmed(d.node.id))
    .classed('pinned', (d) => input.pinnedIds?.has(d.node.id) ?? false)
    .classed('lens-out', (d) => input.lensDim?.out.has(d.node.id) ?? false)
    .classed('lens-uncertain', (d) => input.lensDim?.uncertain.has(d.node.id) ?? false)
    .classed('stale-file', (d) => input.staleNodeIds?.has(d.node.id) ?? false)
    .classed('has-findings', (d) => input.findingBadges?.has(d.node.id) ?? false)
    .attr('aria-label', (d) => `${nodeCaption(d.node)}: ${d.node.name}`)
    .attr('aria-pressed', (d) => String(d.node.id === input.selectedId))
    .attr('data-node-id', (d) => d.node.id);
  const elements = new Map<string, SVGGElement>();
  nodeSel.each(function (d) {
    elements.set(d.node.id, this);
  });
  select(headLayer.node() as SVGGElement)
    .selectAll<SVGGElement, ClusterView>('g.cluster-head:not(.exiting) g.cluster-header')
    .each(function (c) {
      elements.set(c.box.id, this);
    });
  const drawn = new Set(clusterViews.map((c) => c.box.id));
  const order = nestedReadingOrder([
    ...clusterViews.map((c) => ({
      id: c.box.id,
      x: c.box.x - c.box.w / 2,
      y: c.box.y - c.box.h / 2,
      parent: c.parent !== null && drawn.has(c.parent) ? c.parent : null,
    })),
    ...nodeData.map((d) => {
      const parent = input.clusterOf?.[d.node.id];
      return {
        id: d.node.id,
        x: d.box.x,
        y: d.box.y,
        parent: parent !== undefined && drawn.has(parent) ? parent : null,
      };
    }),
  ]);
  const state = roving.get(root) ?? { focused: null, order, elements };
  state.order = order;
  state.elements = elements;
  roving.set(root, state);
  updateTabStops(state, rovingTabStop(order, state.focused, input.selectedId));
  // With nothing visible the graph keeps one tab stop that says so (and takes focus there).
  let empty = rootSel.select<SVGGElement>(`g.${EMPTY_FOCUS_CLASS}`);
  if (order.length === 0) {
    if (empty.empty()) {
      empty = rootSel
        .append('g')
        .attr('class', EMPTY_FOCUS_CLASS)
        .attr('tabindex', 0)
        .attr('role', 'img')
        .attr('aria-label', EMPTY_FOCUS_LABEL);
    }
  } else empty.remove();
  if (canvas) {
    nodeSel.each(function (d) {
      moveAttr(this, 'transform', `translate(${d.box.x},${d.box.y})`, 0, always);
      select(this)
        .select('rect.node-hit')
        .attr('x', -d.box.w / 2)
        .attr('y', -d.box.h / 2)
        .attr('width', d.box.w)
        .attr('height', d.box.h);
    });
    return;
  }
  nodeSel.each(function (d) {
    const g = select(this);
    moveAttr(this, 'transform', `translate(${d.box.x},${d.box.y})`, duration, always);
    const severity = input.severities.get(d.node.id);
    const geo = nodeGeometry(d.node.kind, d.box.w, d.box.h, severity !== undefined);
    g.select('rect.node-hit')
      .attr('x', -d.box.w / 2)
      .attr('y', -d.box.h / 2)
      .attr('width', d.box.w)
      .attr('height', d.box.h);
    g.select('path.shape').attr('d', geo.outline);
    const inner = d.node.kind === 'rule' && ruleBorder(d.node.attributes.activation) === 'double';
    g.select('path.shape-inner')
      .attr('d', inner ? nodeGeometry(d.node.kind, d.box.w - 8, d.box.h - 8).outline : null)
      .attr('display', inner ? null : 'none');
    g.select('path.detail')
      .attr('d', geo.detail || null)
      .attr('display', geo.detail ? null : 'none');
    const segments = input.ringSegments?.get(d.node.id);
    g.classed('multi-client', segments !== undefined);
    g.select('circle.engine-ring')
      .attr('display', segments ? 'none' : null)
      .attr('cx', geo.ring.x)
      .attr('cy', geo.ring.y)
      .attr('r', geo.ring.r);
    g.select('g.client-ring')
      .selectAll<SVGPathElement, RingSegment>('path')
      .data(segments ?? [], (s) => s.client)
      .join('path')
      .attr('class', (s) => `ring-slot client-${s.client} engine-${s.client} ring-${s.state}`)
      .attr('d', (_s, i) =>
        // Inside large shapes the slots get a little more room than the single-engine badge.
        ringArc(
          geo.ring.x,
          geo.ring.y,
          geo.ring.r + (geo.compact ? 0.5 : 2.5),
          i,
          segments?.length ?? 1,
        ),
      );
    const label = g
      .select<SVGTextElement>('text.label')
      .attr('x', geo.label.x)
      .attr('text-anchor', geo.label.anchor)
      .node();
    if (label) {
      labels.set(label, {
        name: d.node.name,
        maxChars: geo.maxChars,
        x: geo.label.x,
        y: geo.label.y,
        wide: { ...geo.wide, y: geo.compact ? geo.label.y : geo.ring.y },
      });
      scaleLabel(label, labelScales.get(root) ?? 1);
    }
    g.select('text.caption')
      .attr('display', geo.caption ? null : 'none')
      .attr('x', geo.caption?.x ?? 0)
      .attr('y', geo.caption?.y ?? 0)
      .text(geo.caption ? truncateLabel(nodeCaption(d.node), geo.maxChars + 4) : '');
    g.select('g.severity')
      .attr('class', `severity severity-${severity ?? 'none'}`)
      .attr('transform', `translate(${geo.severity.x},${geo.severity.y})`)
      .select('text')
      .text(severity ? SEVERITY_GLYPH[severity] : '');
    const pinned = input.pinnedIds?.has(d.node.id) ?? false;
    const pinAt = geo.compact
      ? { x: geo.ring.x - geo.ring.r * 0.75, y: geo.ring.y + geo.ring.r * 0.75 }
      : { x: d.box.w / 2 - 9, y: d.box.h / 2 - 9 };
    g.select('path.pin-mark')
      .attr('display', pinned ? null : 'none')
      .attr('d', pinned ? pinPath(pinAt.x, pinAt.y) : null);
    renderCard(g, d, input.diagnosticCounts?.get(d.node.id) ?? 0);
    renderFindingMarks(g, d, geo.outline, input);
  });
  nodeSel.select('title').text((d) => {
    const activation = activationLabel(d.node.attributes.activation);
    const engine = ENGINE_LABELS[nodeEngine(d.node)];
    const severity = input.severities.get(d.node.id);
    const parts = [`${nodeCaption(d.node)} · ${engine}: ${d.node.id}`];
    if (activation && d.node.kind !== 'rule') parts.push(activation);
    const loadedBy = loadedByText(input.ringSegments?.get(d.node.id), CLIENT_LABELS);
    if (loadedBy) parts.push(`clients: ${loadedBy}`);
    if (severity) parts.push(`worst diagnostic: ${severity}`);
    const badge = input.findingBadges?.get(d.node.id);
    if (badge) {
      parts.push(
        `${badge.total} AI finding${badge.total === 1 ? '' : 's'} (worst ${badge.worst}` +
          `${badge.stale > 0 ? `, ${badge.stale} stale` : ''})`,
      );
    }
    if (input.staleNodeIds?.has(d.node.id)) parts.push('changed since the last analysis');
    if (input.lensDim?.out.has(d.node.id)) parts.push('not read by the lens client');
    if (input.lensDim?.uncertain.has(d.node.id)) {
      parts.push('may not be read by the lens client (unverified)');
    }
    return parts.join(' · ');
  });
}

/** Focus, blur and keys of a node (full SVG node or canvas proxy). */
function bindNodeKeyboard(
  g: Selection<SVGGElement, NodeDatum, SVGGElement, unknown>,
  root: SVGGElement,
  callbacks: { current: RenderCallbacks },
): void {
  g.on('focus', function (_event: FocusEvent, d) {
    onItemFocus(root, d.node.id);
    const at = parseTranslate(this.getAttribute('transform')) ?? d.box;
    callbacks.current.onFocusNode?.(d.node.id, { x: at.x, y: at.y }, this);
  });
  g.on('blur', (_event: FocusEvent, d) => callbacks.current.onBlurNode?.(d.node.id));
  g.on('keydown', (event: KeyboardEvent, d) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      callbacks.current.onSelect(d.node.id);
      return;
    }
    const action = NODE_ACTION_KEYS[event.key.toLowerCase()];
    if (action && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      callbacks.current.onNodeAction?.(d.node.id, action);
      return;
    }
    onItemArrow(root, d.node.id, event);
  });
}

/**
 * Finding badge (top-left: "AI" + count, severity colour, glyph) and the stale hatch (shape
 * outline filled with the hatch pattern). Created only when needed and removed otherwise, so a
 * graph without annotations has exactly the elements it had before H4.
 */
function renderFindingMarks(
  g: Selection<SVGGElement, unknown, null, undefined>,
  d: NodeDatum,
  outline: string,
  input: RenderInput,
): void {
  const stale = input.staleNodeIds?.has(d.node.id) ?? false;
  let hatch = g.select<SVGPathElement>('path.stale-mark');
  if (stale) {
    if (hatch.empty())
      hatch = g.insert<SVGPathElement>('path', 'path.detail').attr('class', 'stale-mark');
    hatch.attr('d', outline);
  } else hatch.remove();
  const badge = input.findingBadges?.get(d.node.id);
  let mark = g.select<SVGGElement>('g.finding-badge');
  if (!badge) {
    mark.remove();
    return;
  }
  if (mark.empty()) {
    mark = g.append('g').attr('class', 'finding-badge');
    mark.append('rect').attr('rx', 6).attr('height', 13).attr('y', -6.5);
    mark.append('text').attr('dy', '0.35em').attr('x', 4);
  }
  const text = `AI ${SEVERITY_GLYPH[badge.worst]}${badge.total > 1 ? ` ${badge.total}` : ''}`;
  const width = 8 + text.length * 5.6;
  mark
    .attr('class', `finding-badge severity-${badge.worst}${badge.stale > 0 ? ' stale' : ''}`)
    .attr('transform', `translate(${-d.box.w / 2 - 4},${-d.box.h / 2 - 2})`);
  mark.select('rect').attr('width', width);
  mark.select('text').text(text);
}

/**
 * AI annotation arcs (H4): dotted, severity-coloured, bowed between the cited nodes (or their
 * collapsed clusters), with an "AI" mark halfway. The layer exists only while there are arcs.
 */
function renderAnnotations(
  root: Selection<SVGGElement, unknown, null, undefined>,
  input: RenderInput,
  nodeById: ReadonlyMap<string, NodeDatum>,
  dimmed: (id: string) => boolean,
  callbacks: { current: RenderCallbacks },
): void {
  const views = input.annotations ?? [];
  let layer = root.select<SVGGElement>('g.annotations');
  if (views.length === 0) {
    layer.remove();
    return;
  }
  if (layer.empty()) {
    layer = root.insert<SVGGElement>('g', 'g.cluster-heads').attr('class', 'annotations');
  }
  const hiddenIn = (input.layout as { hiddenIn?: Record<string, string> }).hiddenIn ?? {};
  const clusters = (input.layout as { clusters?: Record<string, Box> }).clusters ?? {};
  const boxKey = (id: string) => hiddenIn[id] ?? id;
  const boxOf = (id: string): Box | undefined => {
    const owner = hiddenIn[id];
    return owner === undefined ? nodeById.get(id)?.box : clusters[owner];
  };
  const lanes = annotationLanes(views, boxKey);
  const drawn = views.flatMap((v) => {
    const a = boxOf(v.source);
    const b = boxOf(v.target);
    const geo = a && b ? arcGeometry(a, b, lanes.get(v.id) ?? 0) : null;
    return geo ? [{ v, geo }] : [];
  });
  const sel = layer
    .selectAll<SVGGElement, (typeof drawn)[number]>('g.annotation')
    .data(drawn, (d) => d.v.id)
    .join((enter) => {
      const g = enter.append('g');
      g.append('path').attr('class', 'annotation-hit');
      g.append('path').attr('class', 'annotation-line');
      const mark = g.append('g').attr('class', 'annotation-mark');
      mark.append('circle').attr('r', 8);
      mark.append('text').attr('text-anchor', 'middle').attr('dy', '0.35em').text('AI');
      g.append('title');
      g.on('click', (event: MouseEvent, d) => {
        event.stopPropagation();
        callbacks.current.onSelectFinding?.(d.v.findingId);
      });
      return g;
    });
  sel
    .attr(
      'class',
      (d) =>
        `annotation severity-${d.v.severity}${d.v.stale ? ' stale' : ''}${d.v.agreed ? ' agreed' : ''}`,
    )
    .attr('data-finding-id', (d) => d.v.findingId)
    .attr('data-source', (d) => d.v.source)
    .attr('data-target', (d) => d.v.target)
    .classed('selected', (d) => d.v.findingId === input.selectedFindingId)
    .classed('dimmed', (d) => dimmed(d.v.source) || dimmed(d.v.target));
  sel.select('path.annotation-hit').attr('d', (d) => d.geo.d);
  sel.select('path.annotation-line').attr('d', (d) => d.geo.d);
  sel
    .select('g.annotation-mark')
    .attr('transform', (d) => `translate(${d.geo.mid.x},${d.geo.mid.y})`);
  sel
    .select('title')
    .text(
      (d) =>
        `AI annotation (host model, unverified judgement): ${d.v.severity} ${d.v.kind}` +
        `${d.v.stale ? ' · stale' : ''}${d.v.agreed ? ' · hosts agree (self-reported)' : ''}`,
    );
}

interface LabelSpec {
  name: string;
  /** Characters that fit at scale 1, beside the engine badge. */
  maxChars: number;
  x: number;
  /** Baseline with the caption below it (scale 1). */
  y: number;
  /** Enlarged placement: caption and engine badge hidden, the name uses the whole shape. */
  wide: { x: number; y: number; maxChars: number; width: number };
}

const labels = new WeakMap<SVGTextElement, LabelSpec>();
/** Current node-name scale per canvas root (semantic zoom). */
const labelScales = new WeakMap<SVGGElement, number>();

function scaleLabel(el: SVGTextElement, scale: number): void {
  const spec = labels.get(el);
  if (!spec) return;
  const wide = scale > 1;
  const chars = wide ? spec.wide.maxChars / scale : spec.maxChars;
  let max = Math.max(3, Math.floor(chars));
  el.textContent = truncateLabel(spec.name, max);
  el.setAttribute('x', String(wide ? spec.wide.x : spec.x));
  el.setAttribute('y', String(wide ? spec.wide.y : spec.y));
  if (wide) el.style.fontSize = `${LABEL_PX * scale}px`;
  else el.style.removeProperty('font-size');
  if (!wide) return;
  // The character estimate is rough: measure and cut until the name fits its column.
  const measured = (): number => {
    try {
      return el.getComputedTextLength();
    } catch {
      return 0; // not rendered (display: none): keep the estimate
    }
  };
  while (max > 3 && measured() > spec.wide.width) {
    max--;
    el.textContent = truncateLabel(spec.name, max);
  }
}

/**
 * Semantic zoom for node names: enlarge them (and cut them shorter) as the view zooms out, so they
 * stay readable; captions hide meanwhile (`labels-scaled` on the root). No-op when unchanged.
 */
export function applyLabelScale(root: SVGGElement, scale: number): void {
  if (labelScales.get(root) === scale) return;
  labelScales.set(root, scale);
  root.classList.toggle('labels-scaled', scale > 1);
  for (const el of root.querySelectorAll<SVGTextElement>('g.node text.label'))
    scaleLabel(el, scale);
}

/** A map pin (head + needle) at (x, y): marks a node whose position the user pinned. */
export function pinPath(x: number, y: number): string {
  const r = 3.2;
  return `M${x - r},${y - 2} a${r},${r} 0 1 1 ${r * 2},0 a${r},${r} 0 1 1 ${-r * 2},0 Z M${x},${y + 1} V${y + 7}`;
}

/** Card graph-unit font (7 px) → roughly this many pixels per character. */
const CARD_CHAR_PX = 4;

/** Close-zoom card under the node: badges, description (≤ 2 lines), globs. Hidden by CSS otherwise. */
function renderCard(
  g: Selection<SVGGElement, unknown, null, undefined>,
  d: NodeDatum,
  diagnosticCount: number,
): void {
  const width = Math.max(20, Math.floor((d.box.w + 16) / CARD_CHAR_PX));
  const lines = nodeCardLines(d.node, diagnosticCount, width);
  const x = -d.box.w / 2 + 2;
  const card = g.select<SVGTextElement>('text.card').attr('y', d.box.h / 2 + 2);
  const rows: [string, string | null][] = [
    ['tspan.card-badges', lines.badges],
    ['tspan.card-desc-1', lines.description[0] ?? null],
    ['tspan.card-desc-2', lines.description[1] ?? null],
    ['tspan.card-globs', lines.globs],
  ];
  let first = true;
  for (const [selector, text] of rows) {
    const span = card.select(selector);
    if (text === null) {
      span.attr('display', 'none').text('');
      continue;
    }
    span
      .attr('display', null)
      .attr('x', x)
      .attr('dy', first ? '1em' : '1.25em')
      .text(text);
    first = false;
  }
}

const CLUSTER_TITLE_X = 12;

function clusterClasses(c: ClusterView, base: string): string {
  const parts = [base, `depth-${Math.min(c.box.depth, 3)}`];
  if (c.box.collapsed) parts.push('collapsed');
  const worst = c.summary.worst;
  if (worst === 'warning' || worst === 'error') parts.push(`severity-${worst}`);
  // The halo marks the innermost clusters holding the issues (not every ancestor).
  const haloed = c.box.collapsed ? worst : c.summary.directWorst;
  if (haloed === 'warning' || haloed === 'error') parts.push('has-issues', `halo-${haloed}`);
  return parts.join(' ');
}

/** Cluster boxes and halos (below the edges); a collapsed box expands on click. */
function renderClusters(
  layer: Selection<SVGGElement, unknown, null, undefined>,
  views: readonly ClusterView[],
  duration: number,
  callbacks: { current: RenderCallbacks },
): void {
  const sel = layer
    .selectAll<SVGGElement, ClusterView>('g.cluster:not(.exiting)')
    .data(views, (c) => c.box.id)
    .join(
      (enter) => {
        const g = enter.append('g');
        g.append('rect').attr('class', 'cluster-halo');
        g.append('rect')
          .attr('class', 'cluster-body')
          .on('click', (event: MouseEvent, c) => {
            if (!c.box.collapsed) return;
            event.stopPropagation();
            callbacks.current.onToggleCluster?.(c.box.id);
          });
        return g;
      },
      (update) => update,
      (exit) => fadeOut(exit, duration),
    );
  sel
    .attr('class', (c) => clusterClasses(c, 'cluster'))
    .each(function (c) {
      const g = select(this);
      const { box } = c;
      moveAttr(
        this,
        'transform',
        `translate(${box.x - box.w / 2},${box.y - box.h / 2})`,
        duration,
        always,
      );
      for (const cls of ['rect.cluster-body', 'rect.cluster-halo']) {
        const rect = g.select<SVGRectElement>(cls).node();
        if (!rect) continue;
        moveAttr(rect, 'width', String(box.w), duration, always);
        moveAttr(rect, 'height', String(box.h), duration, always);
      }
      g.selectAll('rect.cluster-body, rect.cluster-halo').attr('rx', box.collapsed ? 12 : 10);
    });
}

/**
 * Cluster titles (toggle buttons in the roving focus order) and the kind summary of collapsed
 * clusters. Drawn above the edges: an edge crossing a title never intercepts its clicks.
 */
function renderClusterHeads(
  root: SVGGElement,
  layer: Selection<SVGGElement, unknown, null, undefined>,
  views: readonly ClusterView[],
  duration: number,
  callbacks: { current: RenderCallbacks },
): void {
  const sel = layer
    .selectAll<SVGGElement, ClusterView>('g.cluster-head:not(.exiting)')
    .data(views, (c) => c.box.id)
    .join(
      (enter) => {
        const g = enter.append('g');
        const header = g.append('g').attr('class', 'cluster-header').attr('role', 'button');
        header.append('rect').attr('class', 'cluster-header-hit');
        const title = header.append('text').attr('class', 'cluster-title');
        title.append('tspan').attr('class', 'cluster-toggle');
        title.append('tspan').attr('class', 'cluster-name');
        title.append('tspan').attr('class', 'cluster-count');
        title.append('tspan').attr('class', 'cluster-issues');
        header.append('title');
        g.append('text').attr('class', 'cluster-kinds');
        header.on('click', (event: MouseEvent, c) => {
          event.stopPropagation();
          callbacks.current.onToggleCluster?.(c.box.id);
        });
        header.on('focus', function (_event: FocusEvent, c) {
          onItemFocus(root, c.box.id);
          // Pan to the (left-aligned) title, not the centre of a wide header band.
          const title = select(this).select<SVGTextElement>('text.cluster-title').node();
          const x0 = c.box.x - c.box.w / 2;
          const y0 = c.box.y - c.box.h / 2;
          let centre = { x: c.box.x, y: y0 + 18 };
          let target: SVGGraphicsElement = this;
          if (title) {
            try {
              const b = title.getBBox();
              centre = { x: x0 + b.x + b.width / 2, y: y0 + b.y + b.height / 2 };
              target = title;
            } catch {
              // not rendered: keep the header band
            }
          }
          callbacks.current.onFocusCluster?.(c.box.id, centre, target);
        });
        header.on('keydown', (event: KeyboardEvent, c) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            callbacks.current.onToggleCluster?.(c.box.id);
            return;
          }
          onItemArrow(root, c.box.id, event);
        });
        return g;
      },
      (update) => update,
      (exit) => fadeOut(exit, duration),
    );
  sel
    .attr('class', (c) => clusterClasses(c, 'cluster-head'))
    .each(function (c) {
      const g = select(this);
      const { box, summary } = c;
      moveAttr(
        this,
        'transform',
        `translate(${box.x - box.w / 2},${box.y - box.h / 2})`,
        duration,
        always,
      );
      g.select('rect.cluster-header-hit')
        .attr('width', box.w)
        .attr('height', box.collapsed ? box.h : 36);
      const issues = issueCountText(summary.counts);
      const header = g.select('g.cluster-header');
      header
        .attr('aria-expanded', String(!box.collapsed))
        .attr(
          'aria-label',
          `Directory ${c.path}: ${summary.size} nodes` +
            (issues ? `, ${issues}` : '') +
            (box.collapsed ? '. Collapsed; Enter expands.' : '. Enter collapses.'),
        );
      const title = header
        .select('text.cluster-title')
        .attr('x', CLUSTER_TITLE_X)
        .attr('y', box.collapsed ? 22 : 8);
      title.select('tspan.cluster-toggle').text(box.collapsed ? '▸ ' : '▾ ');
      title.select('tspan.cluster-name').text(box.label);
      title.select('tspan.cluster-count').text(`  ${summary.size}`);
      title.select('tspan.cluster-issues').text(issues ? `  · ${issues}` : '');
      g.select('text.cluster-kinds')
        .attr('display', box.collapsed ? null : 'none')
        .attr('x', CLUSTER_TITLE_X + 2)
        .attr('y', 42)
        .text(box.collapsed ? kindSummaryText(summary.kinds) : '');
      header
        .select('title')
        .text(
          `${c.path} · ${summary.size} nodes (${kindSummaryText(summary.kinds, 4)})` +
            (issues ? ` · ${issues}` : ''),
        );
    });
}

/** Movement below this many pixels is a click, not a drag. */
const CLICK_DISTANCE = 4;

/** Only a release past the click distance (total displacement since start) pins the node. */
export function shouldPin(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) >= CLICK_DISTANCE;
}

/**
 * Transform a pressed-but-not-dragged node must resume toward: the layout destination recorded
 * before the press interrupted its tween, when the node is not drawn there. Null otherwise.
 */
export function strandedTarget(recorded: string | undefined, drawn: string | null): string | null {
  if (!recorded?.startsWith('transform:')) return null;
  const destination = recorded.slice('transform:'.length);
  return destination === drawn ? null : destination;
}

/**
 * Dragging moves the node and its edges (drawn straight between the rendered shapes); release
 * pins it. A drag that interrupts a layout tween starts from where the node is drawn.
 */
function dragBehavior(
  edgeLayer: Selection<SVGGElement, unknown, null, undefined>,
  callbacks: { current: RenderCallbacks },
) {
  let totalX = 0;
  let totalY = 0;
  /** Layout transform the pressed node belongs at (its tween destination, or where it was). */
  let home: string | null = null;
  /** The node moved at some point during the gesture. */
  let moved = false;
  return drag<SVGGElement, NodeDatum>()
    .clickDistance(CLICK_DISTANCE)
    .on('start', function (event, d) {
      totalX = 0;
      totalY = 0;
      moved = false;
      home = strandedTarget(targets.get(this), null) ?? this.getAttribute('transform') ?? null;
      callbacks.current.onHoverNode?.(d.node.id, null);
      select(this).interrupt('layout');
      const drawn = parseTranslate(this.getAttribute('transform'));
      if (drawn) d.box = { ...d.box, x: drawn.x, y: drawn.y };
      event.sourceEvent?.stopPropagation();
    })
    .on('drag', function (event, d) {
      if (event.dx === 0 && event.dy === 0) return;
      moved = true;
      totalX += event.dx;
      totalY += event.dy;
      d.box = { ...d.box, x: d.box.x + event.dx, y: d.box.y + event.dy };
      const transform = `translate(${d.box.x},${d.box.y})`;
      targets.set(this, `transform:${transform}`);
      select(this).attr('transform', transform);
      const nodes = new Map<string, NodeDatum>();
      select(this.parentNode as SVGGElement)
        .selectAll<SVGGElement, NodeDatum>('g.node:not(.exiting)')
        .each(function (n) {
          const drawn = parseTranslate(this.getAttribute('transform'));
          nodes.set(n.node.id, drawn ? { ...n, box: { ...n.box, x: drawn.x, y: drawn.y } } : n);
        });
      edgeLayer
        .selectAll<SVGGElement, EdgeDatum>('g.edge:not(.exiting)')
        .filter((e) => e.edge.source === d.node.id || e.edge.target === d.node.id)
        .each(function (e) {
          const points = dragPoints(e, d.node.id, nodes);
          const g = select(this);
          const path = pathOf(points) ?? '';
          g.selectAll<SVGPathElement, unknown>('path').each(function () {
            targets.set(this, `d:${path}`);
          });
          g.selectAll('path').interrupt('layout').attr('d', path);
          const label = g.select<SVGGElement>('g.edge-label');
          const position = labelPosition(points);
          const labelNode = label.node();
          if (labelNode) targets.set(labelNode, `transform:${position}`);
          label.interrupt('layout').attr('transform', position);
        });
    })
    .on('end', function (_event, d) {
      if (shouldPin(totalX, totalY)) {
        callbacks.current.onPin(d.node.id, { x: d.box.x, y: d.box.y });
        return;
      }
      // A press (or a sub-threshold drag) must not strand the node or its edges: send the node
      // on to its layout position (resuming an interrupted tween) and the incident edges back to
      // their laid-out routes; otherwise a re-render asking for the same targets is a no-op.
      const duration = motionDuration(prefersReducedMotion());
      if (home !== null && home !== this.getAttribute('transform')) {
        const at = parseTranslate(home);
        if (at) d.box = { ...d.box, x: at.x, y: at.y };
        targets.delete(this);
        moveAttr(this, 'transform', home, duration, always);
      }
      // Any movement during the gesture redrew the edges (an out-and-back drag nets zero).
      if (!moved) return;
      edgeLayer
        .selectAll<SVGGElement, EdgeDatum>('g.edge:not(.exiting)')
        .filter((e) => e.edge.source === d.node.id || e.edge.target === d.node.id)
        .each(function (e) {
          const g = select(this);
          const path = pathOf(e.points) ?? '';
          g.selectAll<SVGPathElement, unknown>('path').each(function () {
            moveAttr(this, 'd', path, duration, canTweenPath);
          });
          const labelNode = g.select<SVGGElement>('g.edge-label').node();
          if (labelNode) {
            moveAttr(labelNode, 'transform', labelPosition(e.points), duration, always);
          }
        });
    });
}

/** Bounding box of laid-out nodes, or null when empty. */
export function layoutBounds(
  layout: LayoutResult,
): { x: number; y: number; w: number; h: number } | null {
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let any = false;
  const clusters = (layout as { clusters?: Record<string, Box> }).clusters ?? {};
  for (const b of [...Object.values(layout.nodes), ...Object.values(clusters)]) {
    any = true;
    minX = Math.min(minX, b.x - b.w / 2);
    maxX = Math.max(maxX, b.x + b.w / 2);
    minY = Math.min(minY, b.y - b.h / 2);
    maxY = Math.max(maxY, b.y + b.h / 2);
  }
  if (!any) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}
