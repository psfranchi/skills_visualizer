import { CLIENTS, type Client, FINDING_KINDS, type FindingKind } from '../analysis/schema';
import { NODE_KINDS, type NodeKind, SEVERITIES, type Severity } from '../core';
import {
  defaultFilters,
  defaultFindingFilters,
  ENGINE_FILTERS,
  type EngineFilter,
  type Filters,
  type FindingFilters,
  type Lens,
} from './model';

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

/** Linked views: the graph, the context stack of one client and directory, the client matrix. */
export const VIEWS = ['graph', 'context', 'matrix'] as const;
export type View = (typeof VIEWS)[number];
export const VIEW_LABELS: Record<View, string> = {
  graph: 'Graph',
  context: 'Context stack',
  matrix: 'Client matrix',
};

export interface UrlState {
  view: View;
  /** Client of the context stack view (`cl`, default Claude). */
  client: Client;
  /** Directory of the context stack view (`dir`, default the root `.`). */
  dir: string;
  selected: string | null;
  filters: Filters;
  /** Collapsed cluster ids (`cluster:<dir>`). */
  collapsed: string[];
  zoom: UrlViewport | null;
  /** AI annotation layer on (`annotations=on`; off by default). */
  annotations: boolean;
  /** Client lens (`lens=claude|codex|cursor`; none by default). */
  lens: Lens;
  /** Selected finding id (`fnd`, 64 hex). */
  finding: string | null;
  /** Finding filters (`fsev`, `fkind`, `agree`, `dism=1`). */
  findingFilters: FindingFilters;
}

/**
 * Decoder limits. The app never writes past them (search input is capped at
 * {@link MAX_FIELD_CHARS}; {@link compactCollapsed} keeps the collapsed list within budget), so
 * every state it writes reads back; longer, hand-made fragments fall back to the default view.
 */
export const MAX_FRAGMENT_CHARS = 65536;
/** Most collapsed clusters read from one fragment. */
export const MAX_COLLAPSED = 4096;
/** Longest selection id / search text / cluster id read from a fragment (a long path). */
export const MAX_FIELD_CHARS = 4096;
/** `col=*`: every cluster is collapsed ("collapse all"), whatever the tree holds. */
export const ALL_CLUSTERS = '*';
/** Encoded characters the collapsed list may use (the rest is left for the other fields). */
const COLLAPSED_BUDGET = MAX_FRAGMENT_CHARS - 2 * 3 * MAX_FIELD_CHARS - 1024;
/** Zoom centres beyond this many graph units are rejected (they overflow SVG transforms). */
export const MAX_COORDINATE = 1e6;
/** Zoom scale range accepted from a fragment. */
export const MIN_URL_SCALE = 0.01;
export const MAX_URL_SCALE = 100;

export function defaultUrlState(): UrlState {
  return {
    view: 'graph',
    client: 'claude',
    dir: '.',
    selected: null,
    filters: defaultFilters(),
    collapsed: [],
    zoom: null,
    annotations: false,
    lens: null,
    finding: null,
    findingFilters: defaultFindingFilters(),
  };
}

const AGREEMENTS = ['all', 'agreed', 'single'] as const;
const FINDING_ID = /^[0-9a-f]{64}$/;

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
  if (state.client !== 'claude') params.set('cl', state.client);
  if (state.dir !== '.') params.set('dir', state.dir);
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
  if (state.annotations) params.set('annotations', 'on');
  if (state.lens !== null) params.set('lens', state.lens);
  if (state.finding) params.set('fnd', state.finding);
  const ff = state.findingFilters;
  const df = defaultFindingFilters();
  if (!sameSet(ff.severities, df.severities)) {
    params.set('fsev', ordered(ff.severities, SEVERITIES).join(',') || '-');
  }
  if (!sameSet(ff.kinds, df.kinds)) {
    params.set('fkind', ordered(ff.kinds, FINDING_KINDS).join(',') || '-');
  }
  if (ff.agreement !== 'all') params.set('agree', ff.agreement);
  if (ff.showDismissed) params.set('dism', '1');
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

/**
 * Finding filters (H4): `-` (what the app writes for an empty set) is the only way to say
 * "none"; a list in which no value is allowed is malformed and falls back to the default (null),
 * so a bad hand-made fragment never silently hides every finding.
 */
function findingEnumList<T extends string>(
  raw: string | null,
  allowed: readonly T[],
): Set<T> | null {
  const values = enumList(raw, allowed);
  return values && (raw === '-' || values.size > 0) ? values : null;
}

function flag(raw: string | null, fallback: boolean): boolean {
  if (raw === '1') return true;
  if (raw === '0') return false;
  return fallback;
}

/** A normalized repo-relative directory (`.` or `a/b`), within the field limit; else rejected. */
export function isRepoDir(dir: string): boolean {
  if (dir === '.') return true;
  if (dir.length === 0 || dir.length > MAX_FIELD_CHARS) return false;
  if (dir.startsWith('/') || dir.endsWith('/') || dir.includes('\\') || dir.includes('\0')) {
    return false;
  }
  return dir.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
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
  const view = params.get('view');
  const client = params.get('cl');
  const dir = params.get('dir');
  const lens = params.get('lens');
  const finding = params.get('fnd');
  const agree = params.get('agree');
  const df = defaultFindingFilters();
  return {
    annotations: params.get('annotations') === 'on',
    lens: (CLIENTS as readonly string[]).includes(lens ?? '') ? (lens as Client) : null,
    finding: finding !== null && FINDING_ID.test(finding) ? finding : null,
    findingFilters: {
      severities: findingEnumList<Severity>(params.get('fsev'), SEVERITIES) ?? df.severities,
      kinds: findingEnumList<FindingKind>(params.get('fkind'), FINDING_KINDS) ?? df.kinds,
      agreement: (AGREEMENTS as readonly string[]).includes(agree ?? '')
        ? (agree as FindingFilters['agreement'])
        : 'all',
      showDismissed: flag(params.get('dism'), false),
    },
    view: (VIEWS as readonly string[]).includes(view ?? '') ? (view as View) : 'graph',
    client: (CLIENTS as readonly string[]).includes(client ?? '') ? (client as Client) : 'claude',
    dir: dir !== null && isRepoDir(dir) ? dir : '.',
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
          .filter(
            (c) => c === ALL_CLUSTERS || (c.startsWith('cluster:') && c.length <= MAX_FIELD_CHARS),
          ),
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

function encodedLength(ids: readonly string[]): number {
  const params = new URLSearchParams();
  for (const id of ids) params.append('col', id);
  return params.toString().length;
}

/**
 * Collapsed clusters as the URL keeps them, always within the decoder limits: `*` when every
 * cluster is collapsed; else the ids, sorted. Over budget, clusters inside another collapsed
 * cluster are dropped first (they are hidden anyway), then the list is cut.
 */
export function compactCollapsed(
  collapsed: ReadonlySet<string>,
  allIds: readonly string[],
  parentOf: (id: string) => string | null,
): string[] {
  if (allIds.length > 0 && allIds.every((id) => collapsed.has(id))) return [ALL_CLUSTERS];
  let ids = [...collapsed].filter((id) => id.length <= MAX_FIELD_CHARS).sort();
  const fits = (list: readonly string[]) =>
    list.length <= MAX_COLLAPSED && encodedLength(list) <= COLLAPSED_BUDGET;
  if (fits(ids)) return ids;
  const hiddenByAncestor = (id: string) => {
    for (let p = parentOf(id); p !== null; p = parentOf(p)) if (collapsed.has(p)) return true;
    return false;
  };
  ids = ids.filter((id) => !hiddenByAncestor(id));
  while (ids.length > 0 && !fits(ids)) ids = ids.slice(0, Math.floor(ids.length * 0.9));
  return ids;
}

export function historyKey(state: UrlState): string {
  return encodeUrlState({ ...state, filters: { ...state.filters, search: '' }, zoom: null });
}
