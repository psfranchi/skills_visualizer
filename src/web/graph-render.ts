import { curveBasis, drag, line, type Selection, select } from 'd3';
import type { AgentEdge, AgentNode, Position, Severity } from '../core';
import type { Box, ClusterBox, LayoutResult } from '../layout';
import { activationLabel } from './activation';
import { edgeLabel, edgeShortLabel } from './edge-labels';
import { nestedReadingOrder, rovingStep, rovingTabStop } from './graph-nav';
import { ENGINE_LABELS, nodeEngine } from './model';
import { type ClusterSummary, kindSummaryText, nodeCardLines } from './node-card';
import { LABEL_PX } from './semantic-zoom';
import {
  canTweenPath,
  clipRoute,
  nodeCaption,
  nodeGeometry,
  parseTranslate,
  polylineMidpoint,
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
}

export interface RenderCallbacks {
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
}

interface NodeDatum {
  node: AgentNode;
  box: Box;
}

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

/** Ensures the layer groups exist inside the D3-owned root `<g>` (clusters under edges under nodes). */
function layers(root: SVGGElement) {
  const g = select(root);
  if (g.select('g.clusters').empty()) g.insert('g', ':first-child').attr('class', 'clusters');
  if (g.select('g.edges').empty()) g.append('g').attr('class', 'edges');
  if (g.select('g.nodes').empty()) g.append('g').attr('class', 'nodes');
  return {
    clusters: g.select<SVGGElement>('g.clusters'),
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

/** Route between the rendered shapes; self-loops are drawn on the shape outline too. */
function edgePoints(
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

function labelPosition(points: readonly Position[]): string {
  const mid = polylineMidpoint(points) ?? { x: 0, y: 0 };
  return `translate(${Math.round(mid.x)},${Math.round(mid.y)})`;
}

/**
 * D3 data joins for edges and nodes. React never touches anything below `root`.
 * `callbacks` is read at event time so handlers bound on enter stay current.
 * Position changes (layout, filters) animate for ~300 ms unless reduced motion is preferred.
 */
export function renderGraph(
  root: SVGGElement,
  input: RenderInput,
  callbacks: { current: RenderCallbacks },
): void {
  const duration = motionDuration(prefersReducedMotion());
  const { clusters: clusterLayer, edges: edgeLayer, nodes: nodeLayer } = layers(root);
  const clusterViews = input.clusters ?? [];
  renderClusters(root, clusterLayer, clusterViews, duration, callbacks);
  const nodeData: NodeDatum[] = input.nodes.flatMap((node) => {
    const box = input.layout.nodes[node.id];
    return box ? [{ node, box }] : [];
  });
  const nodeById = new Map(nodeData.map((d) => [d.node.id, d]));
  const loops = new Map<string, number>();
  const edgeData: EdgeDatum[] = input.edges.flatMap((edge) => {
    const route = input.layout.edges[edge.id];
    if (!route) return [];
    let loopIndex = 0;
    if (edge.source === edge.target) {
      loopIndex = loops.get(edge.source) ?? 0;
      loops.set(edge.source, loopIndex + 1);
    }
    return [{ edge, loopIndex, points: edgePoints(edge, route.points, nodeById, loopIndex) }];
  });
  /**
   * Focus wins over search for graph dimming: the selection neighborhood stays bright
   * even when a search query is active (search still filters the node list).
   */
  const dimmed = (id: string) => {
    if (input.focusIds !== null) return !input.focusIds.has(id);
    if (input.matches !== null) return !input.matches.has(id);
    return false;
  };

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

  const nodeSel = nodeLayer
    .selectAll<SVGGElement, NodeDatum>('g.node:not(.exiting)')
    .data(nodeData, (d) => d.node.id)
    .join(
      (enter) => {
        const g = enter.append('g');
        g.append('rect').attr('class', 'node-hit');
        g.append('path').attr('class', 'shape');
        g.append('path').attr('class', 'shape-inner');
        g.append('path').attr('class', 'detail');
        g.append('circle').attr('class', 'engine-ring');
        g.append('text').attr('class', 'label').attr('dy', '0.35em');
        g.append('text').attr('class', 'caption').attr('dy', '0.35em');
        const severity = g.append('g').attr('class', 'severity');
        severity.append('circle').attr('r', 6.5);
        severity.append('text').attr('text-anchor', 'middle').attr('dy', '0.35em');
        g.append('title');
        g.attr('tabindex', -1).attr('role', 'button');
        g.append('path').attr('class', 'pin-mark');
        const card = g.append('text').attr('class', 'card');
        card.append('tspan').attr('class', 'card-badges');
        card.append('tspan').attr('class', 'card-desc card-desc-1');
        card.append('tspan').attr('class', 'card-desc card-desc-2');
        card.append('tspan').attr('class', 'card-globs');
        g.on('focus', function (_event: FocusEvent, d) {
          onItemFocus(root, d.node.id);
          const at = parseTranslate(this.getAttribute('transform')) ?? d.box;
          callbacks.current.onFocusNode?.(d.node.id, { x: at.x, y: at.y }, this);
        });
        g.on('blur', (_event: FocusEvent, d) => callbacks.current.onBlurNode?.(d.node.id));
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
        g.on('keydown', (event: KeyboardEvent, d) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            callbacks.current.onSelect(d.node.id);
            return;
          }
          onItemArrow(root, d.node.id, event);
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
    .attr('aria-label', (d) => `${nodeCaption(d.node)}: ${d.node.name}`)
    .attr('aria-pressed', (d) => String(d.node.id === input.selectedId));
  const elements = new Map<string, SVGGElement>();
  nodeSel.each(function (d) {
    elements.set(d.node.id, this);
  });
  select(clusterLayer.node() as SVGGElement)
    .selectAll<SVGGElement, ClusterView>('g.cluster:not(.exiting) g.cluster-header')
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
    g.select('circle.engine-ring')
      .attr('cx', geo.ring.x)
      .attr('cy', geo.ring.y)
      .attr('r', geo.ring.r);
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
  });
  nodeSel.select('title').text((d) => {
    const activation = activationLabel(d.node.attributes.activation);
    const engine = ENGINE_LABELS[nodeEngine(d.node)];
    const severity = input.severities.get(d.node.id);
    const parts = [`${nodeCaption(d.node)} · ${engine}: ${d.node.id}`];
    if (activation && d.node.kind !== 'rule') parts.push(activation);
    if (severity) parts.push(`worst diagnostic: ${severity}`);
    return parts.join(' · ');
  });
}

interface LabelSpec {
  name: string;
  /** Characters that fit at scale 1, beside the engine badge. */
  maxChars: number;
  x: number;
  /** Baseline with the caption below it (scale 1). */
  y: number;
  /** Enlarged placement: caption and engine badge hidden, the name uses the whole shape. */
  wide: { x: number; y: number; maxChars: number };
}

const labels = new WeakMap<SVGTextElement, LabelSpec>();
/** Current node-name scale per canvas root (semantic zoom). */
const labelScales = new WeakMap<SVGGElement, number>();

function scaleLabel(el: SVGTextElement, scale: number): void {
  const spec = labels.get(el);
  if (!spec) return;
  const wide = scale > 1;
  const chars = wide ? spec.wide.maxChars / scale : spec.maxChars;
  el.textContent = truncateLabel(spec.name, Math.max(3, Math.floor(chars)));
  el.setAttribute('x', String(wide ? spec.wide.x : spec.x));
  el.setAttribute('y', String(wide ? spec.wide.y : spec.y));
  if (wide) el.style.fontSize = `${LABEL_PX * scale}px`;
  else el.style.removeProperty('font-size');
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
function pinPath(x: number, y: number): string {
  const r = 3.2;
  return `M${x - r},${y - 2} a${r},${r} 0 1 1 ${r * 2},0 a${r},${r} 0 1 1 ${-r * 2},0 Z M${x},${y + 1} V${y + 7}`;
}

/** Card graph-unit font (7.5 px) → roughly this many pixels per character. */
const CARD_CHAR_PX = 4.3;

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

/**
 * Directory clusters: a tinted container with a header button (toggle, title, node count,
 * issue count) and, when anything inside has a warning / error, a severity halo. Collapsed
 * clusters are compact boxes with a kind summary. Positions tween like nodes.
 */
function renderClusters(
  root: SVGGElement,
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
        const header = g.append('g').attr('class', 'cluster-header').attr('role', 'button');
        header.append('rect').attr('class', 'cluster-header-hit');
        const title = header.append('text').attr('class', 'cluster-title');
        title.append('tspan').attr('class', 'cluster-toggle');
        title.append('tspan').attr('class', 'cluster-name');
        title.append('tspan').attr('class', 'cluster-count');
        title.append('tspan').attr('class', 'cluster-issues');
        g.append('text').attr('class', 'cluster-kinds');
        g.append('title');
        header.on('click', (event: MouseEvent, c) => {
          event.stopPropagation();
          callbacks.current.onToggleCluster?.(c.box.id);
        });
        header.on('focus', (_event: FocusEvent, c) => onItemFocus(root, c.box.id));
        header.on('keydown', (event: KeyboardEvent, c) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            callbacks.current.onToggleCluster?.(c.box.id);
            return;
          }
          onItemArrow(root, c.box.id, event);
        });
        // Dragging on a cluster pans the canvas (no node drag); clicks still reach the header.
        return g;
      },
      (update) => update,
      (exit) => fadeOut(exit, duration),
    );
  sel
    .attr('class', (c) => {
      const parts = ['cluster', `depth-${Math.min(c.box.depth, 3)}`];
      if (c.box.collapsed) parts.push('collapsed');
      const worst = c.summary.worst;
      if (worst === 'warning' || worst === 'error') parts.push(`severity-${worst}`);
      // The halo marks the innermost clusters holding the issues (not every ancestor).
      const haloed = c.box.collapsed ? worst : c.summary.directWorst;
      if (haloed === 'warning' || haloed === 'error') parts.push('has-issues', `halo-${haloed}`);
      return parts.join(' ');
    })
    .each(function (c) {
      const g = select(this);
      const { box, summary } = c;
      const x0 = box.x - box.w / 2;
      const y0 = box.y - box.h / 2;
      moveAttr(this, 'transform', `translate(${x0},${y0})`, duration, always);
      for (const cls of ['rect.cluster-body', 'rect.cluster-halo']) {
        const rect = g.select<SVGRectElement>(cls).node();
        if (!rect) continue;
        moveAttr(rect, 'width', String(box.w), duration, always);
        moveAttr(rect, 'height', String(box.h), duration, always);
      }
      g.selectAll('rect.cluster-body, rect.cluster-halo').attr('rx', box.collapsed ? 12 : 10);
      g.select('rect.cluster-header-hit')
        .attr('width', box.w)
        .attr('height', box.collapsed ? box.h : 36);
      const header = g.select('g.cluster-header');
      header
        .attr('aria-expanded', String(!box.collapsed))
        .attr(
          'aria-label',
          `Directory ${c.path}: ${summary.size} nodes` +
            (summary.issues > 0 ? `, ${summary.issues} with ${summary.worst}s` : '') +
            (box.collapsed ? '. Collapsed; Enter expands.' : '. Enter collapses.'),
        );
      const title = header
        .select('text.cluster-title')
        .attr('x', CLUSTER_TITLE_X)
        .attr('y', box.collapsed ? 22 : 8);
      title.select('tspan.cluster-toggle').text(box.collapsed ? '▸ ' : '▾ ');
      title.select('tspan.cluster-name').text(box.label);
      title.select('tspan.cluster-count').text(`  ${summary.size}`);
      title
        .select('tspan.cluster-issues')
        .text(
          summary.worst === 'warning' || summary.worst === 'error'
            ? `  · ${summary.issues} ${summary.worst}${summary.issues === 1 ? '' : 's'}`
            : '',
        );
      g.select('text.cluster-kinds')
        .attr('display', box.collapsed ? null : 'none')
        .attr('x', CLUSTER_TITLE_X + 2)
        .attr('y', 42)
        .text(box.collapsed ? kindSummaryText(summary.kinds) : '');
      g.select('title').text(
        `${c.path} · ${summary.size} nodes (${kindSummaryText(summary.kinds, 4)})` +
          (summary.issues > 0 ? ` · ${summary.issues} with ${summary.worst}s` : ''),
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
  /** Layout destination of the pressed node before the press interrupted its tween. */
  let destination: string | undefined;
  return drag<SVGGElement, NodeDatum>()
    .clickDistance(CLICK_DISTANCE)
    .on('start', function (event, d) {
      totalX = 0;
      totalY = 0;
      destination = targets.get(this);
      callbacks.current.onHoverNode?.(d.node.id, null);
      select(this).interrupt('layout');
      const drawn = parseTranslate(this.getAttribute('transform'));
      if (drawn) d.box = { ...d.box, x: drawn.x, y: drawn.y };
      event.sourceEvent?.stopPropagation();
    })
    .on('drag', function (event, d) {
      if (event.dx === 0 && event.dy === 0) return;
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
          const points = edgePoints(e.edge, [], nodes, e.loopIndex);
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
      // A press (or a sub-threshold drag) during a layout tween must not strand the node: send it
      // on to its layout destination; otherwise a re-render asking for the same target is a no-op.
      const resume = strandedTarget(destination, this.getAttribute('transform'));
      if (resume === null) return;
      const at = parseTranslate(resume);
      if (at) d.box = { ...d.box, x: at.x, y: at.y };
      targets.delete(this);
      moveAttr(this, 'transform', resume, motionDuration(prefersReducedMotion()), always);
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
