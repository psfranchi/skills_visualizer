import { type PointerEvent, useMemo, useState, useSyncExternalStore } from 'react';
import type { ClusteredLayout } from '../layout';
import { layoutBounds } from './graph-render';
import { minimapFrame, minimapViewport, viewportCoversGraph } from './minimap-model';

/** Live zoom transform + canvas size, shared with the minimap without re-rendering the graph. */
export interface ViewState {
  k: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ViewStore {
  get(): ViewState;
  set(next: ViewState): void;
  subscribe(listener: () => void): () => void;
}

export function viewStore(): ViewStore {
  let state: ViewState = { k: 1, x: 0, y: 0, width: 0, height: 0 };
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(next) {
      state = next;
      for (const l of listeners) l();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const WIDTH = 196;
const HEIGHT = 128;

interface MinimapProps {
  layout: ClusteredLayout;
  store: ViewStore;
  /** Centre the main view on a graph point. */
  onPan(x: number, y: number): void;
  /** The pointer was released after panning (persist the view now). */
  onPanEnd?(): void;
}

/**
 * Overview of the whole graph with the visible area outlined; click or drag to pan. Pointer
 * only (aria-hidden): keyboard users have the zoom buttons and arrow-key navigation.
 */
export function Minimap({ layout, store, onPan, onPanEnd }: MinimapProps) {
  const view = useSyncExternalStore(store.subscribe, store.get);
  // Collapsible, so it never has to cover the graph corner it sits on.
  const [open, setOpen] = useState(true);
  const frame = useMemo(() => {
    const bounds = layoutBounds(layout);
    return bounds ? minimapFrame(bounds, WIDTH, HEIGHT) : null;
  }, [layout]);
  if (!frame) return null;
  const toMini = (x: number, y: number) => ({
    x: frame.ox + (x - frame.bounds.x) * frame.s,
    y: frame.oy + (y - frame.bounds.y) * frame.s,
  });
  const viewport = minimapViewport(view, frame);
  // At "fit" the whole graph is on screen: the minimap would only cover part of it.
  if (!viewport || viewportCoversGraph(viewport, frame)) return null;
  const pan = (event: PointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const mx = event.clientX - rect.left;
    const my = event.clientY - rect.top;
    onPan(frame.bounds.x + (mx - frame.ox) / frame.s, frame.bounds.y + (my - frame.oy) / frame.s);
  };
  const clusters = Object.values(layout.clusters);
  // One toggle stays mounted in both states, so keyboard focus stays on it.
  return (
    <div className={open ? 'minimap-box' : 'minimap-box collapsed'}>
      <button
        type="button"
        className="minimap-toggle"
        aria-expanded={open}
        aria-label={open ? 'Hide the overview' : 'Show the overview'}
        title={open ? 'Hide the overview' : 'Show the overview'}
        onClick={() => setOpen(!open)}
      >
        {open ? '×' : 'Overview'}
      </button>
      {open && (
        <svg
          className="minimap"
          width={WIDTH}
          height={HEIGHT}
          aria-hidden="true"
          onPointerDown={(event) => {
            event.currentTarget.setPointerCapture(event.pointerId);
            pan(event);
          }}
          onPointerMove={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) pan(event);
          }}
          onLostPointerCapture={() => onPanEnd?.()}
        >
          {clusters.map((c) => {
            const p = toMini(c.x - c.w / 2, c.y - c.h / 2);
            return (
              <rect
                key={c.id}
                className={`minimap-cluster depth-${Math.min(c.depth, 3)}`}
                x={p.x}
                y={p.y}
                width={c.w * frame.s}
                height={c.h * frame.s}
                rx={2}
              />
            );
          })}
          {Object.entries(layout.nodes).map(([id, b]) => {
            const p = toMini(b.x - b.w / 2, b.y - b.h / 2);
            return (
              <rect
                key={id}
                className="minimap-node"
                x={p.x}
                y={p.y}
                width={Math.max(1.5, b.w * frame.s)}
                height={Math.max(1.5, b.h * frame.s)}
              />
            );
          })}
          <rect
            className="minimap-viewport"
            x={viewport.x}
            y={viewport.y}
            width={viewport.w}
            height={viewport.h}
          />
        </svg>
      )}
    </div>
  );
}
