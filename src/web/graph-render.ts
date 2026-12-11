import { curveBasis, drag, line, type Selection, select } from 'd3';
import type { AgentEdge, AgentNode, Position, Severity } from '../core';
import type { Box, LayoutResult } from '../layout';
import { activationLabel } from './activation';
import { edgeLabel, edgeShortLabel } from './edge-labels';
import { readingOrder, rovingStep, rovingTabStop } from './graph-nav';
import { ENGINE_LABELS, nodeEngine } from './model';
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

export interface RenderInput {
  nodes: readonly AgentNode[];
  edges: readonly AgentEdge[];
  layout: LayoutResult;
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

/** Ensures the two layer groups exist inside the D3-owned root `<g>`. */
function layers(root: SVGGElement) {
  const g = select(root);
  if (g.select('g.edges').empty()) g.append('g').attr('class', 'edges');
  if (g.select('g.nodes').empty()) g.append('g').attr('class', 'nodes');
  return {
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

/** Roving tab stop per canvas: the node that last had keyboard focus, and the reading order. */
const roving = new WeakMap<SVGGElement, { focused: string | null; order: string[] }>();

function nodeElement(nodeLayer: SVGGElement, id: string): SVGGElement | null {
  let found: SVGGElement | null = null;
  select(nodeLayer)
    .selectAll<SVGGElement, NodeDatum>('g.node:not(.exiting)')
    .each(function (d) {
      if (d.node.id === id) found = this;
    });
  return found;
}

function updateTabStops(nodeLayer: SVGGElement, stop: string | null): void {
  select(nodeLayer)
    .selectAll<SVGGElement, NodeDatum>('g.node')
    .attr('tabindex', (d) => (d.node.id === stop ? 0 : -1));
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
  const { edges: edgeLayer, nodes: nodeLayer } = layers(root);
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
        g.on('focus', function (_event: FocusEvent, d) {
          const state = roving.get(nodeLayer.node() as SVGGElement);
          if (state) state.focused = d.node.id;
          updateTabStops(nodeLayer.node() as SVGGElement, d.node.id);
          const at = parseTranslate(this.getAttribute('transform')) ?? d.box;
          callbacks.current.onFocusNode?.(d.node.id, { x: at.x, y: at.y }, this);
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
          const layer = nodeLayer.node() as SVGGElement;
          const next = rovingStep(roving.get(layer)?.order ?? [], d.node.id, event.key);
          if (next === null) return;
          event.preventDefault();
          nodeElement(layer, next)?.focus();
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
    .attr('aria-label', (d) => `${nodeCaption(d.node)}: ${d.node.name}`)
    .attr('aria-pressed', (d) => String(d.node.id === input.selectedId));
  const layerNode = nodeLayer.node() as SVGGElement;
  const order = readingOrder(nodeData.map((d) => ({ id: d.node.id, x: d.box.x, y: d.box.y })));
  const state = roving.get(layerNode) ?? { focused: null, order };
  state.order = order;
  roving.set(layerNode, state);
  updateTabStops(layerNode, rovingTabStop(order, state.focused, input.selectedId));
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
    g.select('text.label')
      .attr('x', geo.label.x)
      .attr('y', geo.label.y)
      .attr('text-anchor', geo.label.anchor)
      .text(truncateLabel(d.node.name, geo.maxChars));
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
  for (const b of Object.values(layout.nodes)) {
    any = true;
    minX = Math.min(minX, b.x - b.w / 2);
    maxX = Math.max(maxX, b.x + b.w / 2);
    minY = Math.min(minY, b.y - b.h / 2);
    maxY = Math.max(maxY, b.y + b.h / 2);
  }
  if (!any) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}
