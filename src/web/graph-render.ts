import { curveBasis, drag, line, type Selection, select } from 'd3';
import type { AgentEdge, AgentNode, Position, Severity } from '../core';
import { type Box, type LayoutResult, straightRoute } from '../layout';
import { activationLabel } from './activation';
import { edgeLabel, edgeShortLabel } from './edge-labels';
import { ENGINE_LABELS, nodeEngine } from './model';
import {
  canTweenPath,
  nodeCaption,
  nodeGeometry,
  polylineMidpoint,
  ruleBorder,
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
  /** Edges on the selected node's load path; drawn with an animated flow. */
  flowEdgeIds: ReadonlySet<string>;
}

export interface RenderCallbacks {
  onSelect(id: string): void;
  onPin(id: string, position: Position): void;
}

interface NodeDatum {
  node: AgentNode;
  box: Box;
}

interface EdgeDatum {
  edge: AgentEdge;
  points: Position[];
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
  const edgeData: EdgeDatum[] = input.edges.flatMap((edge) => {
    const route = input.layout.edges[edge.id];
    return route ? [{ edge, points: route.points }] : [];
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
    const lineSel = g.select<SVGPathElement>('path.edge-line');
    const previous = lineSel.attr('d');
    const style = edgeStyle(d.edge);
    lineSel
      .attr('stroke-width', style.width)
      .attr('stroke-dasharray', style.dash)
      .attr('marker-end', `url(#${markerFor(d.edge, input)})`);
    const hit = g.select<SVGPathElement>('path.edge-hit');
    const label = g.select<SVGGElement>('g.edge-label');
    label.select('text').text(edgeShortLabel(d.edge));
    const position = labelPosition(d.points);
    if (duration > 0 && previous !== next && canTweenPath(previous, next)) {
      lineSel.transition('layout').duration(duration).attr('d', next);
      hit.transition('layout').duration(duration).attr('d', next);
      label.transition('layout').duration(duration).attr('transform', position);
    } else {
      lineSel.interrupt('layout').attr('d', next);
      hit.interrupt('layout').attr('d', next);
      label.interrupt('layout').attr('transform', position);
    }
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
        g.attr('tabindex', 0).attr('role', 'button');
        g.on('click', (event: MouseEvent, d) => {
          event.stopPropagation();
          callbacks.current.onSelect(d.node.id);
        });
        g.on('keydown', (event: KeyboardEvent, d) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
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
    .attr('aria-label', (d) => `${nodeCaption(d.node)}: ${d.node.name}`)
    .attr('aria-pressed', (d) => String(d.node.id === input.selectedId));
  nodeSel.each(function (d) {
    const g = select(this);
    const next = `translate(${d.box.x},${d.box.y})`;
    const previous = g.attr('transform');
    if (duration > 0 && previous !== null && previous !== next) {
      g.transition('layout').duration(duration).attr('transform', next);
    } else {
      g.interrupt('layout').attr('transform', next);
    }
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

/** Dragging moves the node and its edges (drawn straight); release pins it. */
function dragBehavior(
  edgeLayer: Selection<SVGGElement, unknown, null, undefined>,
  callbacks: { current: RenderCallbacks },
) {
  let totalX = 0;
  let totalY = 0;
  return drag<SVGGElement, NodeDatum>()
    .clickDistance(CLICK_DISTANCE)
    .on('start', function (event) {
      totalX = 0;
      totalY = 0;
      select(this).interrupt('layout');
      event.sourceEvent?.stopPropagation();
    })
    .on('drag', function (event, d) {
      if (event.dx === 0 && event.dy === 0) return;
      totalX += event.dx;
      totalY += event.dy;
      d.box = { ...d.box, x: d.box.x + event.dx, y: d.box.y + event.dy };
      select(this).attr('transform', `translate(${d.box.x},${d.box.y})`);
      const boxes = new Map<string, Box>();
      select(this.parentNode as SVGGElement)
        .selectAll<SVGGElement, NodeDatum>('g.node')
        .each((n) => {
          boxes.set(n.node.id, n.box);
        });
      edgeLayer
        .selectAll<SVGGElement, EdgeDatum>('g.edge')
        .filter((e) => e.edge.source === d.node.id || e.edge.target === d.node.id)
        .each(function (e) {
          const source = boxes.get(e.edge.source);
          const target = boxes.get(e.edge.target);
          const points =
            !source || !target || e.edge.source === e.edge.target
              ? e.points
              : straightRoute(source, target).points;
          const g = select(this);
          g.selectAll('path').interrupt('layout').attr('d', pathOf(points));
          g.select('g.edge-label').interrupt('layout').attr('transform', labelPosition(points));
        });
    })
    .on('end', (_event, d) => {
      if (shouldPin(totalX, totalY)) {
        callbacks.current.onPin(d.node.id, { x: d.box.x, y: d.box.y });
      }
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
