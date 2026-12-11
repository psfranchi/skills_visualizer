import { NODE_KINDS, type NodeKind, SEVERITIES, type Severity } from '../core';
import { defaultFilters, ENGINE_FILTERS, type EngineFilter, type Filters } from './model';

/**
 * Shareable view state in the URL fragment (`#sel=…&kind=…&z=…`). The fragment never reaches
 * the server (the auth token exchange uses the query string and redirects to `/`), and only
 * values that differ from the defaults are written, so a plain URL is the default view.
 */
export interface UrlViewport {
  k: number;
  cx: number;
  cy: number;
}

export interface UrlState {
  /** Only `graph` today; context stack / client matrix come in UI3. */
  view: 'graph';
  selected: string | null;
  filters: Filters;
  /** Collapsed cluster ids (`cluster:<dir>`). */
  collapsed: string[];
  zoom: UrlViewport | null;
}

export const VIEWS = ['graph'] as const;

/** Longest fragment parsed; longer (hand-made) fragments fall back to the default view. */
export const MAX_FRAGMENT_CHARS = 8192;
/** Most collapsed clusters read from one fragment. */
export const MAX_COLLAPSED = 256;
/** Longest selection id / search text read from a fragment. */
export const MAX_FIELD_CHARS = 1024;
/** Zoom centres beyond this many graph units are rejected (they overflow SVG transforms). */
export const MAX_COORDINATE = 1e6;
/** Zoom scale range accepted from a fragment. */
export const MIN_URL_SCALE = 0.01;
export const MAX_URL_SCALE = 100;

export function defaultUrlState(): UrlState {
  return { view: 'graph', selected: null, filters: defaultFilters(), collapsed: [], zoom: null };
}

function sameSet<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  return a.size === b.size && [...a].every((v) => b.has(v));
}

function round(value: number, digits: number): string {
  const f = 10 ** digits;
  return String(Math.round(value * f) / f);
}

function ordered<T extends string>(values: Iterable<T>, order: readonly T[]): T[] {
  const set = new Set(values);
  return order.filter((v) => set.has(v));
}

/** Fragment text (without `#`), stable for equal states. */
export function encodeUrlState(state: UrlState): string {
  const d = defaultFilters();
  const f = state.filters;
  const params = new URLSearchParams();
  if (state.view !== 'graph') params.set('view', state.view);
  if (state.selected) params.set('sel', state.selected);
  if (f.search !== '') params.set('q', f.search);
  if (!sameSet(f.kinds, d.kinds)) params.set('kind', ordered(f.kinds, NODE_KINDS).join(',') || '-');
  if (f.engines !== 'all') params.set('eng', ordered(f.engines, ENGINE_FILTERS).join(',') || '-');
  if (!sameSet(f.severities, d.severities)) {
    params.set('sev', ordered(f.severities, SEVERITIES).join(',') || '-');
  }
  if (f.showInferred !== d.showInferred) params.set('inf', f.showInferred ? '1' : '0');
  if (f.focusSelection !== d.focusSelection) params.set('focus', f.focusSelection ? '1' : '0');
  for (const id of [...state.collapsed].sort()) params.append('col', id);
  if (state.zoom) {
    const { k, cx, cy } = state.zoom;
    params.set('z', `${round(k, 3)},${round(cx, 0)},${round(cy, 0)}`);
  }
  return params.toString();
}

function enumList<T extends string>(raw: string | null, allowed: readonly T[]): Set<T> | null {
  if (raw === null) return null;
  if (raw === '-') return new Set();
  const values = raw.split(',').filter((v): v is T => (allowed as readonly string[]).includes(v));
  return new Set(values);
}

function flag(raw: string | null, fallback: boolean): boolean {
  if (raw === '1') return true;
  if (raw === '0') return false;
  return fallback;
}

function parseZoom(raw: string | null): UrlViewport | null {
  if (raw === null) return null;
  const parts = raw.split(',').map(Number);
  if (parts.length !== 3 || !parts.every(Number.isFinite)) return null;
  const [k, cx, cy] = parts as [number, number, number];
  if (k < MIN_URL_SCALE || k > MAX_URL_SCALE) return null;
  if (Math.abs(cx) > MAX_COORDINATE || Math.abs(cy) > MAX_COORDINATE) return null;
  return { k, cx, cy };
}

/** Parses a fragment (with or without `#`); unknown or invalid values fall back to defaults. */
export function decodeUrlState(hash: string): UrlState {
  const text = hash.startsWith('#') ? hash.slice(1) : hash;
  if (text.length > MAX_FRAGMENT_CHARS) return defaultUrlState();
  const params = new URLSearchParams(text);
  const d = defaultFilters();
  const kinds = enumList<NodeKind>(params.get('kind'), NODE_KINDS);
  const engines = enumList<EngineFilter>(params.get('eng'), ENGINE_FILTERS);
  const severities = enumList<Severity>(params.get('sev'), SEVERITIES);
  const selected = params.get('sel');
  const search = params.get('q') ?? '';
  return {
    view: 'graph',
    selected:
      selected === null || selected === '' || selected.length > MAX_FIELD_CHARS ? null : selected,
    filters: {
      search: search.length > MAX_FIELD_CHARS ? '' : search,
      kinds: kinds ?? d.kinds,
      engines:
        engines === null || engines.size === ENGINE_FILTERS.length
          ? 'all'
          : (engines as Set<EngineFilter>),
      severities: severities ?? d.severities,
      showInferred: flag(params.get('inf'), d.showInferred),
      focusSelection: flag(params.get('focus'), d.focusSelection),
    },
    collapsed: [
      ...new Set(
        params
          .getAll('col')
          .slice(0, MAX_COLLAPSED)
          .filter((c) => c.startsWith('cluster:') && c.length <= MAX_FIELD_CHARS),
      ),
    ].sort(),
    zoom: parseZoom(params.get('z')),
  };
}

/**
 * History entry policy: a change of selection, filters (other than the search text), view or
 * collapsed clusters is a new entry (back / forward walk through them); typing a search or
 * zooming only replaces the current entry.
 */
/**
 * Keeps a zoom centre inside the layout (plus a margin of one layout size) so a hand-edited
 * fragment can never move the camera far off the graph.
 */
export function boundViewport(
  view: UrlViewport,
  bounds: { x: number; y: number; w: number; h: number },
): UrlViewport {
  const w = Math.max(bounds.w, 1);
  const h = Math.max(bounds.h, 1);
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  return {
    k: clamp(view.k, MIN_URL_SCALE, MAX_URL_SCALE),
    cx: clamp(view.cx, bounds.x - w, bounds.x + 2 * w),
    cy: clamp(view.cy, bounds.y - h, bounds.y + 2 * h),
  };
}

export function historyKey(state: UrlState): string {
  return encodeUrlState({ ...state, filters: { ...state.filters, search: '' }, zoom: null });
}
