import { select, type ZoomBehavior, zoom, zoomIdentity } from 'd3';
import { useEffect, useRef } from 'react';
import { fitTransform, needsPan } from './graph-nav';
import { layoutBounds, type RenderCallbacks, type RenderInput, renderGraph } from './graph-render';
import { EDGE_LABEL_ZOOM, motionDuration } from './theme';

interface GraphCanvasProps extends RenderInput, RenderCallbacks {
  /** Changing this value fits the graph into view. */
  fitToken: number;
}

function motion(): number {
  return motionDuration(window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

/** React owns the `<svg>` and marker defs; D3 owns the inner `<g>` (joins, zoom, drag). */
export function GraphCanvas({ fitToken, onSelect, onPin, ...input }: GraphCanvasProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const rootRef = useRef<SVGGElement>(null);
  const zoomRef = useRef<ZoomBehavior<SVGSVGElement, unknown> | null>(null);
  /** Keyboard focus on a node that is off screen (or clipped) pans it into view. */
  const onFocusNode = (_id: string, center: { x: number; y: number }, element: SVGGElement) => {
    const svg = svgRef.current;
    const behavior = zoomRef.current;
    if (!svg || !behavior) return;
    const frame = svg.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    const local = {
      left: box.left - frame.left,
      top: box.top - frame.top,
      right: box.right - frame.left,
      bottom: box.bottom - frame.top,
    };
    if (!needsPan(local, frame.width, frame.height)) return;
    const duration = motion();
    if (duration > 0) {
      select(svg).transition().duration(duration).call(behavior.translateTo, center.x, center.y);
    } else {
      select(svg).call(behavior.translateTo, center.x, center.y);
    }
  };
  const callbacks = useRef<RenderCallbacks>({ onSelect, onPin, onFocusNode });
  callbacks.current = { onSelect, onPin, onFocusNode };

  useEffect(() => {
    const svg = svgRef.current;
    const root = rootRef.current;
    if (!svg || !root) return;
    const behavior = zoom<SVGSVGElement, unknown>()
      .scaleExtent([0.05, 4])
      .on('zoom', (event) => {
        select(root)
          .attr('transform', event.transform.toString())
          .classed('zoom-close', event.transform.k >= EDGE_LABEL_ZOOM);
      });
    select(svg).call(behavior).on('dblclick.zoom', null);
    zoomRef.current = behavior;
    return () => {
      select(svg).on('.zoom', null);
    };
  }, []);

  useEffect(() => {
    if (rootRef.current) renderGraph(rootRef.current, input, callbacks);
  });

  const { layout } = input;
  // biome-ignore lint/correctness/useExhaustiveDependencies: fit only when asked (fitToken), not on every layout change.
  useEffect(() => {
    const svg = svgRef.current;
    const behavior = zoomRef.current;
    const bounds = layoutBounds(layout);
    if (!svg || !behavior || !bounds) return;
    const { width, height } = svg.getBoundingClientRect();
    const fit = fitTransform(bounds, width, height);
    const transform = zoomIdentity.translate(fit.x, fit.y).scale(fit.k);
    const duration = motion();
    if (duration > 0)
      select(svg).transition().duration(duration).call(behavior.transform, transform);
    else select(svg).call(behavior.transform, transform);
  }, [fitToken]);

  return (
    // biome-ignore lint/a11y/useSemanticElements: an <svg> cannot be a <fieldset>; role=group (not img) keeps the node buttons exposed.
    <svg
      ref={svgRef}
      className="graph-canvas"
      role="group"
      aria-roledescription="graph"
      aria-label="Agent configuration graph. Tab to the graph, arrow keys move between nodes, Enter selects."
    >
      <defs>
        {(['arrow', 'arrow-incident', 'arrow-flow'] as const).map((id) => (
          <marker
            key={id}
            id={id}
            className={id}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            markerUnits="userSpaceOnUse"
            orient="auto-start-reverse"
          >
            <path d="M 0 0.5 L 10 5 L 0 9.5 z" />
          </marker>
        ))}
      </defs>
      <g ref={rootRef} />
    </svg>
  );
}
