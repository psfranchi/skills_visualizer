import { drag, select, type ZoomBehavior, type ZoomTransform, zoom, zoomIdentity } from 'd3';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import type { ClusteredLayout } from '../layout';
import { coveredClusters, drawScene, readTokens, type Tokens } from './canvas-draw';
import {
  buildScene,
  createFrameScheduler,
  eventClientPoint,
  hitTest,
  moveSceneNode,
  type Scene,
  touchCount,
} from './canvas-scene';
import { fitTransform, needsPan } from './graph-nav';
import {
  applyLabelScale,
  type ClusterView,
  type EdgeDatumLike,
  layoutBounds,
  type RenderCallbacks,
  type RenderInput,
  renderGraph,
  shouldPin,
} from './graph-render';
import { HOVER_CARD_ID } from './HoverCard';
import { Minimap, type ViewStore, viewStore } from './Minimap';
import { inverseScale, labelScale, SUMMARY_BELOW, ZOOM_LEVELS, zoomLevel } from './semantic-zoom';
import { motionDuration } from './theme';
import { boundViewport } from './url-state';

/** Graph-space centre and scale: independent of the canvas size, so it survives in a URL. */
export interface Viewport {
  k: number;
  cx: number;
  cy: number;
}

export type CameraTarget =
  | { type: 'fit' }
  | { type: 'view'; view: Viewport }
  /** Zoom to scale `k` around the current centre. */
  | { type: 'scale'; k: number }
  | { type: 'node'; id: string }
  /** Fit these nodes (e.g. the nodes a finding cites). */
  | { type: 'nodes'; ids: readonly string[] };

export interface Camera {
  /** Changing the token moves the camera to `target`. */
  token: number;
  target: CameraTarget;
}

export interface HoverAnchor {
  id: string;
  /** Node rectangle in canvas (container) pixels. */
  rect: { left: number; top: number; right: number; bottom: number };
  /** Opened by keyboard focus (no pointer to keep it open). */
  byFocus: boolean;
  /** Canvas (container) size in pixels. */
  frame: { width: number; height: number };
}

interface GraphCanvasProps extends RenderInput, RenderCallbacks {
  layout: ClusteredLayout;
  camera: Camera;
  /**
   * After each zoom / pan: the viewport, or null when the view is the automatic fit.
   * `debounce` is set for the moves of a minimap drag (persisted when the drag ends).
   */
  onViewportChange?(view: Viewport | null, debounce?: boolean): void;
  renderHoverCard?(anchor: HoverAnchor, keepOpen: (open: boolean) => void): ReactNode;
}

/** Cluster titles grow at most this much when zoomed out (they must fit the header band). */
const MAX_TITLE_SCALE = 3;
const MIN_SCALE = 0.05;
const MAX_SCALE = 4;
const NODE_FOCUS_SCALE = 1.6;
const HOVER_OPEN_MS = 280;
const HOVER_CLOSE_MS = 180;
/** Performance mark set once per canvas when the canvas renderer has drawn its first frame. */
export const FIRST_DRAW_MARK = 'sv-canvas-first-draw';

/** 45° hatch tile for stale files (the SVG renderer's `#stale-hatch`), in the muted ink. */
function hatchPattern(ctx: CanvasRenderingContext2D, ink: string): CanvasPattern | null {
  const tile = document.createElement('canvas');
  tile.width = 6;
  tile.height = 6;
  const t = tile.getContext('2d');
  if (!t) return null;
  t.strokeStyle = ink;
  t.globalAlpha = 0.55;
  t.lineWidth = 1.4;
  t.beginPath();
  for (const o of [-6, 0, 6]) {
    t.moveTo(o, 6);
    t.lineTo(o + 6, 0);
  }
  t.stroke();
  return ctx.createPattern(tile, 'repeat');
}

function motion(): number {
  return motionDuration(window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function toViewport(t: ZoomTransform, width: number, height: number): Viewport {
  return { k: t.k, cx: (width / 2 - t.x) / t.k, cy: (height / 2 - t.y) / t.k };
}

/**
 * React owns the `<svg>`, marker defs and the overlays (zoom buttons, minimap, hover card); D3
 * owns the inner `<g>` (joins, zoom, drag). The zoom scale drives semantic zoom: the root gets
 * `zoom-far` / `zoom-mid` / `zoom-close` and `--inv-k` (screen-constant cluster titles).
 */
export function GraphCanvas({
  camera,
  onViewportChange,
  renderHoverCard,
  onSelect,
  onPin,
  onToggleCluster,
  onNodeAction,
  onSelectFinding,
  ...input
}: GraphCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const rootRef = useRef<SVGGElement>(null);
  const zoomRef = useRef<ZoomBehavior<SVGSVGElement, unknown> | null>(null);
  const [store] = useState<ViewStore>(viewStore);
  const [hover, setHover] = useState<HoverAnchor | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewportCb = useRef(onViewportChange);
  viewportCb.current = onViewportChange;
  /** The last programmatic move was a fit: the URL keeps no zoom for it (fit is the default). */
  const fitted = useRef(false);
  /** Latest layout, for the resize observer (set up once). */
  const layoutRef = useRef<RenderInput['layout'] | null>(null);
  /** Set while a minimap drag move runs (its zoom events are debounced, not persisted). */
  const minimapMove = useRef(false);
  const renderer = input.renderer ?? 'svg';
  const rendererRef = useRef(renderer);
  rendererRef.current = renderer;
  const rasterRef = useRef<HTMLCanvasElement>(null);
  /** Canvas mode: the draw data of the current input (rebuilt per render, patched while dragging). */
  const sceneRef = useRef<Scene | null>(null);
  const lastInput = useRef<RenderInput | null>(null);
  const tokensRef = useRef<{ tokens: Tokens; hatch: CanvasPattern | null } | null>(null);
  const paths = useRef(new Map<string, Path2D>());
  const labelCache = useRef(new Map<string, string>());
  const hoverId = useRef<string | null>(null);
  const firstDraw = useRef(false);
  /** Clusters with a summary pill in the last frame (newline-joined ids). */
  const summarizedRef = useRef('');

  /** Draws the canvas now (canvas mode) or clears it (SVG mode). */
  const drawNow = useCallback(() => {
    const canvas = rasterRef.current;
    const svg = svgRef.current;
    if (!canvas || !svg) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const { k, x, y, width, height } = store.get();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(width * dpr));
    const h = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const scene = sceneRef.current;
    if (rendererRef.current !== 'canvas' || !scene) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    if (!tokensRef.current) {
      const style = getComputedStyle(svg);
      const tokens = readTokens((name) => style.getPropertyValue(name));
      tokensRef.current = { tokens, hatch: hatchPattern(ctx, tokens.muted) };
    }
    const { tokens, hatch } = tokensRef.current;
    const started = performance.now();
    const stats = drawScene(
      ctx,
      scene,
      { k, x, y, width, height, dpr },
      {
        tokens,
        hatch,
        hoverId: hoverId.current,
        labelCache: labelCache.current,
        path: (d) => {
          let p = paths.current.get(d);
          if (!p) {
            if (paths.current.size > 20_000) paths.current.clear();
            p = new Path2D(d);
            paths.current.set(d, p);
          }
          return p;
        },
      },
    );
    canvas.dataset.drawMs = (performance.now() - started).toFixed(1);
    // Titles step aside only where a summary pill replaces them (see styles.css).
    const summarizedKey = stats.summarized.join('\n');
    if (summarizedKey !== summarizedRef.current && rootRef.current) {
      summarizedRef.current = summarizedKey;
      const covered = coveredClusters(scene.clusters, stats.summarized);
      select(rootRef.current)
        .selectAll<SVGGElement, ClusterView>('g.cluster-head')
        .classed('summarized', (c) => covered.has(c.box.id));
    }
    // The first frame counts only once something was drawn into a real viewport.
    if (!firstDraw.current && width > 0 && height > 0 && scene.nodes.length > 0) {
      firstDraw.current = true;
      performance.mark(FIRST_DRAW_MARK);
    }
  }, [store]);
  /** Coalesces draws into the next animation frame. */
  const drawRef = useRef(drawNow);
  drawRef.current = drawNow;
  const [scheduler] = useState(() => createFrameScheduler(() => drawRef.current()));
  const requestDraw = useCallback(() => scheduler.request(), [scheduler]);
  // Cleanup cancels a pending frame and clears its id (StrictMode replays this effect).
  useEffect(() => () => scheduler.cancel(), [scheduler]);
  // Theme switch: re-read the tokens (and the hatch ink) before the next draw.
  useEffect(() => {
    const observer = new MutationObserver(() => {
      tokensRef.current = null;
      requestDraw();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, [requestDraw]);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
  }, []);
  const anchorFor = useCallback((id: string, element: Element, byFocus: boolean) => {
    const frame = containerRef.current?.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    if (!frame) return null;
    return {
      id,
      byFocus,
      frame: { width: frame.width, height: frame.height },
      rect: {
        left: box.left - frame.left,
        top: box.top - frame.top,
        right: box.right - frame.left,
        bottom: box.bottom - frame.top,
      },
    };
  }, []);
  /** Hover card stays open while the pointer is over it (`keepOpen(true)`). */
  const keepOpen = useCallback(
    (open: boolean) => {
      clearHoverTimer();
      if (!open) hoverTimer.current = setTimeout(() => setHover(null), HOVER_CLOSE_MS);
    },
    [clearHoverTimer],
  );

  /** Keyboard focus on an item (node or cluster header) that is off screen pans it into view. */
  const panIntoView = (center: { x: number; y: number }, element: Element) => {
    // Only keyboard focus pans: a click focuses too, and panning would move the target away
    // from under the pointer before the click lands.
    if (!document.activeElement?.matches(':focus-visible')) return;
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
  const onFocusNode: RenderCallbacks['onFocusNode'] = (id, center, element) => {
    clearHoverTimer();
    setHover(anchorFor(id, element, true));
    panIntoView(center, element);
  };
  const onFocusCluster: RenderCallbacks['onFocusCluster'] = (_id, center, element) => {
    clearHoverTimer();
    setHover(null);
    panIntoView(center, element);
  };
  const onBlurNode = () => setHover((h) => (h?.byFocus ? null : h));
  /** Node the open timer is running for (pointer moves inside it must not restart the timer). */
  const pendingHover = useRef<string | null>(null);
  const onHoverNode: RenderCallbacks['onHoverNode'] = (id, element) => {
    if (element !== null && (pendingHover.current === id || hover?.id === id)) return;
    clearHoverTimer();
    pendingHover.current = null;
    if (element === null) {
      hoverTimer.current = setTimeout(() => setHover(null), HOVER_CLOSE_MS);
      return;
    }
    pendingHover.current = id;
    hoverTimer.current = setTimeout(() => {
      pendingHover.current = null;
      setHover(anchorFor(id, element, false));
    }, HOVER_OPEN_MS);
  };
  const callbacks = useRef<RenderCallbacks>({ onSelect, onPin, onSelectFinding });
  callbacks.current = {
    onSelect,
    onPin,
    onFocusNode,
    onBlurNode,
    onHoverNode,
    onToggleCluster,
    onFocusCluster,
    onNodeAction,
    onSelectFinding,
  };

  useEffect(() => {
    const svg = svgRef.current;
    const root = rootRef.current;
    if (!svg || !root) return;
    let startTransform: ZoomTransform | null = null;
    const behavior = zoom<SVGSVGElement, unknown>()
      .scaleExtent([MIN_SCALE, MAX_SCALE])
      .on('start', (event) => {
        startTransform = event.transform;
        if (event.sourceEvent) setHover(null);
      })
      .on('zoom', (event) => {
        const t: ZoomTransform = event.transform;
        const level = zoomLevel(t.k);
        const g = select(root).attr('transform', t.toString());
        for (const l of ZOOM_LEVELS) g.classed(`zoom-${l}`, l === level);
        // Canvas mode draws directory summaries below this scale (the titles step aside).
        g.classed('zoom-summary', t.k < SUMMARY_BELOW);
        g.style('--inv-k', String(Math.min(MAX_TITLE_SCALE, inverseScale(t.k))));
        applyLabelScale(root, level === 'far' ? 1 : labelScale(t.k));
        store.set({ ...store.get(), k: t.k, x: t.x, y: t.y });
        if (rendererRef.current === 'canvas') requestDraw();
      })
      .on('end', (event) => {
        // A plain click also starts / ends a zoom gesture; only real movement leaves the fit.
        const t: ZoomTransform = event.transform;
        const moved =
          startTransform === null ||
          t.k !== startTransform.k ||
          t.x !== startTransform.x ||
          t.y !== startTransform.y;
        if (event.sourceEvent && moved) fitted.current = false;
        const { width, height } = svg.getBoundingClientRect();
        viewportCb.current?.(
          fitted.current ? null : toViewport(event.transform, width, height),
          minimapMove.current,
        );
      });
    // Canvas mode: a press on a node drags the node (below), not the camera.
    behavior.filter(
      (event: MouseEvent) =>
        (!event.ctrlKey || event.type === 'wheel') &&
        !event.button &&
        // A press on a node (one finger for touch) drags the node; pinches always zoom.
        (event.type === 'wheel' || touchCount(event) > 1 || hitAt(event) === null),
    );
    select(svg).call(behavior).on('dblclick.zoom', null);
    zoomRef.current = behavior;

    // Canvas mode pointer input: a quadtree over the node boxes answers hits (the SVG proxies
    // take no pointer events). Nodes win over the overlay (annotation arcs, selection edges),
    // as in the SVG renderer where nodes are drawn on top.
    function graphPoint(event: { clientX: number; clientY: number }) {
      const r = (svg as SVGSVGElement).getBoundingClientRect();
      const { k, x, y } = store.get();
      return { x: (event.clientX - r.left - x) / k, y: (event.clientY - r.top - y) / k };
    }
    /** Node under a mouse, pointer or touch event (the touch `identifier` when D3 gives one). */
    function hitAt(event: unknown, identifier?: unknown): string | null {
      const scene = sceneRef.current;
      if (rendererRef.current !== 'canvas' || !scene) return null;
      const point = eventClientPoint(event, identifier);
      if (!point) return null;
      const p = graphPoint(point);
      return hitTest(scene.hit, p.x, p.y);
    }
    const proxyOf = (id: string) =>
      root.querySelector<SVGGElement>(`g.node[data-node-id="${CSS.escape(id)}"]`);
    const setHover = (id: string | null) => {
      const previous = hoverId.current;
      if (previous === id) return;
      hoverId.current = id;
      svg.style.cursor = id ? 'pointer' : '';
      if (previous !== null) callbacks.current.onHoverNode?.(previous, null);
      const proxy = id === null ? null : proxyOf(id);
      if (id !== null && proxy) callbacks.current.onHoverNode?.(id, proxy);
      requestDraw();
    };
    const onPointerMove = (event: PointerEvent) => {
      if (rendererRef.current !== 'canvas') return;
      if (event.buttons !== 0) return;
      setHover(hitAt(event));
    };
    const onPointerLeave = () => {
      if (rendererRef.current === 'canvas') setHover(null);
    };
    const onClick = (event: MouseEvent) => {
      const id = hitAt(event);
      if (id === null) return;
      event.stopPropagation();
      callbacks.current.onSelect(id);
    };
    svg.addEventListener('pointermove', onPointerMove, true);
    svg.addEventListener('pointerleave', onPointerLeave);
    svg.addEventListener('click', onClick, true);

    // Canvas mode drag: moves the drawn node and its edges; release past the click distance pins.
    let dragged: { id: string; x: number; y: number; dx: number; dy: number } | null = null;
    const overlayEdges = (id: string) =>
      select(root)
        .selectAll<SVGGElement, EdgeDatumLike>('g.edge')
        .filter((e) => e.edge.source === id || e.edge.target === id);
    const nodeDrag = drag<SVGSVGElement, unknown>()
      .filter(
        (event: MouseEvent) => rendererRef.current === 'canvas' && !event.ctrlKey && !event.button,
      )
      .subject((event) => {
        const id = hitAt(event.sourceEvent, event.identifier);
        return id === null ? null : { id };
      })
      .on('start', (event) => {
        const id = (event.subject as { id: string }).id;
        const box = sceneRef.current?.byId.get(id)?.box;
        if (!box) return;
        dragged = { id, x: box.x, y: box.y, dx: 0, dy: 0 };
        setHover(null);
        overlayEdges(id).style('display', 'none');
        event.sourceEvent?.stopPropagation();
      })
      .on('drag', (event) => {
        const scene = sceneRef.current;
        if (!dragged || !scene) return;
        const { k } = store.get();
        dragged.dx += event.dx / k;
        dragged.dy += event.dy / k;
        const x = dragged.x + dragged.dx;
        const y = dragged.y + dragged.dy;
        moveSceneNode(scene, dragged.id, x, y);
        proxyOf(dragged.id)?.setAttribute('transform', `translate(${x},${y})`);
        requestDraw();
      })
      .on('end', () => {
        const done = dragged;
        dragged = null;
        if (!done) return;
        overlayEdges(done.id).style('display', null);
        if (shouldPin(done.dx, done.dy)) {
          callbacks.current.onPin(done.id, { x: done.x + done.dx, y: done.y + done.dy });
          return;
        }
        // A click or a sub-threshold drag: back to the laid-out position.
        restore(done);
      });
    /** Puts a dragged node back where the layout has it (scene, proxy, canvas). */
    function restore(done: { id: string; x: number; y: number }) {
      proxyOf(done.id)?.setAttribute('transform', `translate(${done.x},${done.y})`);
      if (lastInput.current) sceneRef.current = buildScene(lastInput.current);
      requestDraw();
    }
    // A second finger during a node drag turns the gesture into a pinch / pan: the drag is
    // cancelled here (node back in place, overlay edges shown again) and d3-zoom, which takes
    // the new touch, owns the rest. Capture phase: before d3-zoom swallows the touch events,
    // so the drag's own end event may never come.
    const onTouchStart = (event: TouchEvent) => {
      if (!dragged || touchCount(event) < 2) return;
      const done = dragged;
      dragged = null;
      overlayEdges(done.id).style('display', null);
      restore(done);
    };
    svg.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    select(svg).call(nodeDrag);
    const resize = new ResizeObserver(() => {
      const { width, height } = svg.getBoundingClientRect();
      const before = store.get();
      store.set({ ...before, width, height });
      requestDraw();
      // In fit mode a resize (a banner or the sidebar tabs appearing) refits, so the whole
      // graph stays in view; a camera the user moved stays where it is.
      const bounds = layoutRef.current ? layoutBounds(layoutRef.current) : null;
      if (!fitted.current || !bounds || width <= 0 || height <= 0) return;
      if (before.width === width && before.height === height) return;
      const t = fitTransform(bounds, width, height);
      select(svg).call(behavior.transform, zoomIdentity.translate(t.x, t.y).scale(t.k));
    });
    resize.observe(svg);
    return () => {
      resize.disconnect();
      select(svg).on('.zoom', null).on('.drag', null);
      svg.removeEventListener('pointermove', onPointerMove, true);
      svg.removeEventListener('pointerleave', onPointerLeave);
      svg.removeEventListener('click', onClick, true);
      svg.removeEventListener('touchstart', onTouchStart, { capture: true });
    };
  }, [store, requestDraw]);

  const {
    nodes,
    edges,
    layout,
    clusters,
    clusterOf,
    matches,
    focusIds,
    selectedId,
    severities,
    flowEdgeIds,
    pinnedIds,
    diagnosticCounts,
    ringSegments,
    annotations,
    selectedFindingId,
    findingBadges,
    staleNodeIds,
    lensDim,
  } = input;
  layoutRef.current = layout;
  useEffect(() => {
    if (!rootRef.current) return;
    const next: RenderInput = {
      nodes,
      edges,
      layout,
      clusters,
      clusterOf,
      matches,
      focusIds,
      selectedId,
      severities,
      flowEdgeIds,
      pinnedIds,
      diagnosticCounts,
      ringSegments,
      annotations,
      selectedFindingId,
      findingBadges,
      staleNodeIds,
      lensDim,
      renderer,
    };
    renderGraph(rootRef.current, next, callbacks);
    lastInput.current = next;
    sceneRef.current = renderer === 'canvas' ? buildScene(next) : null;
    // New or re-joined cluster heads: re-apply the summary classes on the next frame.
    summarizedRef.current = '\u0000';
    labelCache.current.clear();
    if (
      renderer === 'canvas' &&
      hoverId.current !== null &&
      !sceneRef.current?.byId.has(hoverId.current)
    ) {
      hoverId.current = null;
    }
    requestDraw();
  }, [
    renderer,
    requestDraw,
    annotations,
    selectedFindingId,
    findingBadges,
    staleNodeIds,
    lensDim,
    nodes,
    edges,
    layout,
    clusters,
    clusterOf,
    matches,
    focusIds,
    selectedId,
    severities,
    flowEdgeIds,
    pinnedIds,
    diagnosticCounts,
    ringSegments,
  ]);

  // A layout change (collapse, rescan, filter) invalidates the hover anchor.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset only when the layout changes.
  useEffect(() => {
    clearHoverTimer();
    pendingHover.current = null;
    setHover(null);
    // Canvas mode: forget the hovered node too (and its pointer cursor), so the next move over
    // it, even inside the same node, opens the card again.
    if (hoverId.current !== null) {
      hoverId.current = null;
      if (svgRef.current) svgRef.current.style.cursor = '';
      requestDraw();
    }
  }, [layout]);
  useEffect(() => clearHoverTimer, [clearHoverTimer]);
  // The preview describes its node for assistive tech while it is open.
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !hover) return;
    const node = [...root.querySelectorAll<SVGGElement>('g.node[data-node-id]')].find(
      (el) => el.dataset.nodeId === hover.id,
    );
    node?.setAttribute('aria-describedby', HOVER_CARD_ID);
    return () => node?.removeAttribute('aria-describedby');
  }, [hover]);

  const transition = (
    apply: (svg: SVGSVGElement, behavior: ZoomBehavior<SVGSVGElement, unknown>) => void,
  ) => {
    const svg = svgRef.current;
    const behavior = zoomRef.current;
    if (svg && behavior) apply(svg, behavior);
  };
  const moveTo = (transform: ZoomTransform, isFit = false) =>
    transition((svg, behavior) => {
      fitted.current = isFit;
      const duration = motion();
      if (duration > 0) {
        select(svg).transition().duration(duration).call(behavior.transform, transform);
      } else select(svg).call(behavior.transform, transform);
    });

  // biome-ignore lint/correctness/useExhaustiveDependencies: move only when asked (camera.token), not on every layout change.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const { width, height } = svg.getBoundingClientRect();
    const target = camera.target;
    if (target.type === 'view') {
      // A shared link's centre is bounded to the layout, so a hand-edited fragment cannot move
      // the camera far off the graph (or overflow the SVG transform).
      const bounds = layoutBounds(layout);
      const view = bounds ? boundViewport(target.view, bounds) : target.view;
      const k = Math.min(MAX_SCALE, Math.max(MIN_SCALE, view.k));
      moveTo(zoomIdentity.translate(width / 2 - view.cx * k, height / 2 - view.cy * k).scale(k));
      return;
    }
    if (target.type === 'scale') {
      transition((svg, behavior) => {
        fitted.current = false;
        const duration = motion();
        if (duration > 0)
          select(svg).transition().duration(duration).call(behavior.scaleTo, target.k);
        else select(svg).call(behavior.scaleTo, target.k);
      });
      return;
    }
    if (target.type === 'nodes') {
      const boxes = target.ids.flatMap((id) => {
        const owner = layout.hiddenIn[id];
        const box = owner === undefined ? layout.nodes[id] : layout.clusters[owner];
        return box ? [box] : [];
      });
      if (boxes.length === 0) return;
      // Loops, not Math.min(...spread): a finding can cite many nodes.
      let x0 = Number.POSITIVE_INFINITY;
      let y0 = Number.POSITIVE_INFINITY;
      let x1 = Number.NEGATIVE_INFINITY;
      let y1 = Number.NEGATIVE_INFINITY;
      for (const b of boxes) {
        x0 = Math.min(x0, b.x - b.w / 2);
        x1 = Math.max(x1, b.x + b.w / 2);
        y0 = Math.min(y0, b.y - b.h / 2);
        y1 = Math.max(y1, b.y + b.h / 2);
      }
      const fit = fitTransform({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, width, height);
      // Never closer than a node focus, never farther than the overview.
      const k = Math.min(fit.k, NODE_FOCUS_SCALE);
      const cx = (x0 + x1) / 2;
      const cy = (y0 + y1) / 2;
      moveTo(zoomIdentity.translate(width / 2 - cx * k, height / 2 - cy * k).scale(k));
      return;
    }
    if (target.type === 'node') {
      const owner = layout.hiddenIn[target.id];
      const box = owner === undefined ? layout.nodes[target.id] : layout.clusters[owner];
      if (!box) return;
      const k = Math.max(store.get().k, NODE_FOCUS_SCALE);
      moveTo(zoomIdentity.translate(width / 2 - box.x * k, height / 2 - box.y * k).scale(k));
      return;
    }
    const bounds = layoutBounds(layout);
    if (!bounds) return;
    const fit = fitTransform(bounds, width, height);
    moveTo(zoomIdentity.translate(fit.x, fit.y).scale(fit.k), true);
  }, [camera.token]);

  const zoomBy = (factor: number) =>
    transition((svg, behavior) => {
      fitted.current = false;
      const duration = motion();
      if (duration > 0) select(svg).transition().duration(duration).call(behavior.scaleBy, factor);
      else select(svg).call(behavior.scaleBy, factor);
    });
  const fit = () => {
    const svg = svgRef.current;
    const bounds = layoutBounds(layout);
    if (!svg || !bounds) return;
    const { width, height } = svg.getBoundingClientRect();
    const t = fitTransform(bounds, width, height);
    moveTo(zoomIdentity.translate(t.x, t.y).scale(t.k), true);
  };
  const panTo = (x: number, y: number) =>
    transition((svg, behavior) => {
      fitted.current = false;
      minimapMove.current = true;
      try {
        select(svg).call(behavior.translateTo, x, y);
      } finally {
        minimapMove.current = false;
      }
    });
  /** Minimap released: persist the view it ended on. */
  const onPanEnd = () => {
    const svg = svgRef.current;
    if (!svg) return;
    const { k, x, y } = store.get();
    const { width, height } = svg.getBoundingClientRect();
    viewportCb.current?.(toViewport(zoomIdentity.translate(x, y).scale(k), width, height), false);
  };

  return (
    <div ref={containerRef} className="graph-frame">
      {/* Canvas mode: the raster under the SVG overlay; the proxies carry the accessible names. */}
      {renderer === 'canvas' && (
        <div className="graph-raster" aria-hidden="true">
          <canvas ref={rasterRef} />
        </div>
      )}
      {/* biome-ignore lint/a11y/useSemanticElements: an <svg> cannot be a <fieldset>; role=group (not img) keeps the node buttons exposed. */}
      <svg
        ref={svgRef}
        className={`graph-canvas${renderer === 'canvas' ? ' canvas-mode' : ''}`}
        data-renderer={renderer}
        role="group"
        aria-roledescription="graph"
        aria-label="Agent configuration graph. Tab to the graph, arrow keys move between clusters and nodes, Enter selects a node or toggles a cluster."
      >
        <defs>
          {findingBadges && (
            // Only with annotations on: without them the canvas is exactly the pre-H4 one.
            <pattern
              id="stale-hatch"
              className="stale-hatch"
              width="6"
              height="6"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <line x1="0" y1="0" x2="0" y2="6" />
            </pattern>
          )}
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
      <div className="canvas-controls" role="toolbar" aria-label="Zoom">
        <button type="button" onClick={() => zoomBy(1.4)} aria-label="Zoom in" title="Zoom in">
          +
        </button>
        <button
          type="button"
          onClick={() => zoomBy(1 / 1.4)}
          aria-label="Zoom out"
          title="Zoom out"
        >
          −
        </button>
        <button type="button" onClick={fit} aria-label="Fit graph to view" title="Fit">
          ⤢
        </button>
      </div>
      <Minimap layout={layout} store={store} onPan={panTo} onPanEnd={onPanEnd} />
      {hover && renderHoverCard?.(hover, keepOpen)}
    </div>
  );
}
