import dagre from '@dagrejs/dagre';
import type { Position } from '../core';
import { type ClusterTree, clusterIdsTopDown, collapsedOwner } from './clusters';
import {
  type Box,
  type EdgeRoute,
  type LayoutGraph,
  type LayoutOptions,
  type LayoutResult,
  nodeSize,
  selfLoopRoute,
  straightRoute,
} from './dagre';

/**
 * Clustered layout (UI2). Dagre's compound mode keeps members without edges in one rank, which
 * stacks a repository of mostly unconnected skills into one tall column (the UI1 weakness). So
 * each cluster is laid out on its own, bottom-up:
 *
 * - members joined by edges inside the cluster form connected components, each laid out by Dagre
 *   (left → right);
 * - members without edges there form a compact grid;
 * - components, the grid and sub-cluster boxes are shelf-packed toward a landscape aspect.
 *
 * Edges between clusters are drawn straight between the shapes. A collapsed cluster is one box;
 * edges to its members end on that box, edges inside it are hidden.
 */
export interface ClusterBox extends Box {
  id: string;
  label: string;
  depth: number;
  collapsed: boolean;
  /** Nodes inside (all depths). */
  size: number;
}

export interface ClusteredLayout extends LayoutResult {
  clusters: Record<string, ClusterBox>;
  /** Nodes hidden in a collapsed cluster → that (outermost collapsed) cluster id. */
  hiddenIn: Record<string, string>;
}

export interface ClusteredLayoutOptions extends LayoutOptions {
  collapsed?: ReadonlySet<string>;
  /**
   * Incremental layout (UI5): group layouts kept across calls, keyed by a structural hash of
   * each group (its items with their sizes, the edges among them, the grid aspect). A filter
   * change or rescan then re-lays out only the clusters whose structure changed (and their
   * ancestors, whose items' sizes changed).
   */
  cache?: LayoutCache;
}

/** Group layouts reused across {@link layoutClustered} calls (see `ClusteredLayoutOptions.cache`). */
export interface LayoutCache {
  readonly entries: Map<string, Placed>;
  readonly limit: number;
  /** Lookups since creation: a hit reused a group layout, a miss computed one. */
  readonly stats: { hits: number; misses: number };
}

/**
 * Most group layouts a cache keeps (least recently used are dropped first). One layout of a
 * 2,000-node repository stores about 4,000 (each cluster once per tried grid aspect), so this
 * holds several filter / collapse states of it.
 */
export const LAYOUT_CACHE_LIMIT = 32_768;

export function createLayoutCache(limit = LAYOUT_CACHE_LIMIT): LayoutCache {
  return { entries: new Map(), limit, stats: { hits: 0, misses: 0 } };
}

/**
 * 53-bit string hash (cyrb53): structural keys can be long (every member id), so the cache
 * stores this instead. Collisions are negligible at the cache's size.
 */
export function structuralHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}:${text.length}`;
}

/** Inner padding of a cluster box; the header band holds the title and toggle. */
export const CLUSTER_PAD = 12;
/** Tall enough for a zoomed-out (screen-constant, larger) title without touching sub-clusters. */
export const CLUSTER_HEADER = 40;
export const COLLAPSED_HEIGHT = 58;
/** Space under each node row for close-zoom cards (description, globs, badges). */
export const CARD_BAND = 30;
const GRID_GAP_X = 18;
/** Bottom padding: room for the last row's cards (badges + two lines). */
const CLUSTER_BOTTOM = CARD_BAND;
/** Vertical gap between packed rows of blocks: room for the cards above. */
const BLOCK_GAP_Y = CARD_BAND + 2;
const BLOCK_GAP = 26;
const TOP_MARGIN = 20;
/** Aspect (width / height) the packing aims at: a landscape canvas beside two side panels. */
const TARGET_ASPECT = 1.4;

/**
 * Size of the box of aspect `aspect` that a `w` × `h` layout needs: what a fit-to-view zoom
 * scales by, so minimising it maximises the fitted zoom.
 */
function fitCost(w: number, h: number, aspect = TARGET_ASPECT): number {
  return Math.max(w / aspect, h);
}

export function collapsedSize(label: string): { width: number; height: number } {
  return { width: Math.min(300, Math.max(176, label.length * 8 + 96)), height: COLLAPSED_HEIGHT };
}

interface Item {
  id: string;
  cluster: boolean;
  w: number;
  h: number;
}

export interface Placed {
  /** Item centres relative to the block's top-left. */
  centres: Map<string, Position>;
  w: number;
  h: number;
  /** Dagre routes between node items, relative to the block's top-left, keyed by edge id. */
  routes: Map<string, Position[]>;
}

/** Most column counts {@link gridColumns} measures (each measurement is linear in the items). */
export const GRID_CANDIDATES = 48;

/**
 * Column counts worth measuring: all of them for small grids; for large ones a window around the
 * count a grid of average-sized items would use, sampled to at most {@link GRID_CANDIDATES}.
 */
function columnCandidates(items: readonly { w: number; h: number }[], aspect: number): number[] {
  const n = items.length;
  if (n <= GRID_CANDIDATES) return Array.from({ length: n }, (_, i) => i + 1);
  const avgW = items.reduce((sum, i) => sum + i.w, 0) / n + GRID_GAP_X;
  const avgH = items.reduce((sum, i) => sum + i.h, 0) / n + CARD_BAND;
  const estimate = Math.sqrt((n * aspect * avgH) / avgW);
  const lo = Math.max(1, Math.floor(estimate / 2));
  const hi = Math.min(n, Math.ceil(estimate * 2));
  const step = Math.max(1, (hi - lo) / (GRID_CANDIDATES - 1));
  const out = new Set<number>();
  for (let c = lo; c <= hi; c += step) out.add(Math.round(c));
  out.add(hi);
  return [...out].sort((a, b) => a - b);
}

/** Column count whose grid fits a box of `aspect` best (column widths / row heights vary). */
export function gridColumns(items: readonly { w: number; h: number }[], aspect = TARGET_ASPECT) {
  let best = 1;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const cols of columnCandidates(items, aspect)) {
    const { w, h } = gridSize(items, cols);
    const score = fitCost(w, h, aspect);
    if (score < bestScore - 1e-9) {
      best = cols;
      bestScore = score;
    }
  }
  return best;
}

function gridDims(items: readonly { w: number; h: number }[], cols: number) {
  const widths: number[] = [];
  const heights: number[] = [];
  items.forEach((item, i) => {
    const c = i % cols;
    const r = Math.floor(i / cols);
    widths[c] = Math.max(widths[c] ?? 0, item.w);
    heights[r] = Math.max(heights[r] ?? 0, item.h);
  });
  return { widths, heights };
}

function gridSize(items: readonly { w: number; h: number }[], cols: number) {
  const { widths, heights } = gridDims(items, cols);
  const w = widths.reduce((a, b) => a + b, 0) + GRID_GAP_X * (widths.length - 1);
  const h = heights.reduce((a, b) => a + b, 0) + CARD_BAND * (heights.length - 1);
  return { w, h };
}

/**
 * Aspects tried for the member grids. Wider grids fill the parent's rows better, taller ones its
 * columns; which wins depends on the repository, so the layout tries each and keeps the one that
 * fits the canvas aspect best (cheap: Dagre components are cached across tries).
 */
const GRID_ASPECTS = [1.4, 2, 2.6, 3.2, 4] as const;

/** Row-major grid; each cell's item is centred horizontally on its column, top-aligned in its row. */
function gridBlock(items: readonly Item[], aspect: number): Placed {
  const cols = gridColumns(items, aspect);
  const { widths, heights } = gridDims(items, cols);
  const xs: number[] = [];
  let x = 0;
  for (const w of widths) {
    xs.push(x);
    x += w + GRID_GAP_X;
  }
  const ys: number[] = [];
  let y = 0;
  for (const h of heights) {
    ys.push(y);
    y += h + CARD_BAND;
  }
  const centres = new Map<string, Position>();
  items.forEach((item, i) => {
    const c = i % cols;
    const r = Math.floor(i / cols);
    centres.set(item.id, {
      x: (xs[c] as number) + (widths[c] as number) / 2,
      y: (ys[r] as number) + item.h / 2,
    });
  });
  const size = gridSize(items, cols);
  return { centres, w: size.w, h: size.h, routes: new Map() };
}

/** Dagre (left → right) for one connected component; falls back to a grid if Dagre throws. */
function dagreBlock(items: readonly Item[], edges: readonly LevelEdge[], aspect: number): Placed {
  const g = new dagre.graphlib.Graph({ multigraph: true });
  g.setGraph({
    rankdir: 'LR',
    nodesep: CARD_BAND,
    ranksep: 80,
    edgesep: 12,
    marginx: 0,
    marginy: 0,
  });
  g.setDefaultEdgeLabel(() => ({}));
  for (const item of items) g.setNode(item.id, { width: item.w, height: item.h });
  for (const edge of edges) g.setEdge(edge.source, edge.target, {}, edge.id);
  try {
    dagre.layout(g);
  } catch {
    return gridBlock(items, aspect);
  }
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    const n = g.node(item.id);
    minX = Math.min(minX, (n.x ?? 0) - item.w / 2);
    minY = Math.min(minY, (n.y ?? 0) - item.h / 2);
    maxX = Math.max(maxX, (n.x ?? 0) + item.w / 2);
    maxY = Math.max(maxY, (n.y ?? 0) + item.h / 2);
  }
  const centres = new Map<string, Position>();
  for (const item of items) {
    const n = g.node(item.id);
    centres.set(item.id, { x: (n.x ?? 0) - minX, y: (n.y ?? 0) - minY });
  }
  const routes = new Map<string, Position[]>();
  for (const edge of edges) {
    const points = (g.edge(edge.source, edge.target, edge.id)?.points ?? []) as Position[];
    if (points.length >= 2) {
      routes.set(
        edge.id,
        points.map((p) => ({ x: p.x - minX, y: p.y - minY })),
      );
    }
  }
  return { centres, w: maxX - minX, h: maxY - minY, routes };
}

interface Packing {
  offsets: Position[];
  w: number;
  h: number;
}

/** Shelf packing in `order`, wrapping rows at `limit`. */
function shelf(blocks: readonly Placed[], order: readonly number[], limit: number): Packing {
  const offsets: Position[] = new Array(blocks.length);
  let x = 0;
  let y = 0;
  let rowH = 0;
  let w = 0;
  for (const i of order) {
    const block = blocks[i] as Placed;
    if (x > 0 && x + block.w > limit) {
      y += rowH + BLOCK_GAP_Y;
      x = 0;
      rowH = 0;
    }
    offsets[i] = { x, y };
    x += block.w + BLOCK_GAP;
    rowH = Math.max(rowH, block.h);
    w = Math.max(w, x - BLOCK_GAP);
  }
  return { offsets, w, h: y + rowH };
}

/**
 * Shelf packing that keeps the given order or sorts by height (whichever fits better), trying a
 * range of row widths and keeping the one with the smallest {@link fitCost}.
 */
function packBlocks(blocks: readonly Placed[]): Packing {
  if (blocks.length === 0) return { offsets: [], w: 0, h: 0 };
  let widest = 0;
  for (const b of blocks) widest = Math.max(widest, b.w);
  const total = blocks.reduce((sum, b) => sum + b.w + BLOCK_GAP, 0);
  const given = blocks.map((_, i) => i);
  const byHeight = [...given].sort(
    (a, b) => (blocks[b] as Placed).h - (blocks[a] as Placed).h || a - b,
  );
  let best: Packing | null = null;
  let bestCost = Number.POSITIVE_INFINITY;
  const steps = 16;
  for (const order of [given, byHeight]) {
    for (let s = 0; s <= steps; s++) {
      const limit = widest + ((total - widest) * s) / steps;
      const packed = shelf(blocks, order, limit);
      // Prefer the given (alphabetical) order unless sorting saves more than 3 %.
      const cost = fitCost(packed.w, packed.h) * (order === given ? 1 : 1.03);
      if (cost < bestCost - 1e-9) {
        best = packed;
        bestCost = cost;
      }
    }
  }
  return best as Packing;
}

interface LevelEdge {
  id: string;
  source: string;
  target: string;
}

/** Connected components of `items` over `edges` (both endpoints among the items). */
function components(items: readonly Item[], edges: readonly LevelEdge[]): Item[][] {
  const parent = new Map(items.map((i) => [i.id, i.id]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) as string;
    parent.set(id, root);
    return root;
  };
  for (const e of edges) parent.set(find(e.source), find(e.target));
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const root = find(item.id);
    groups.set(root, [...(groups.get(root) ?? []), item]);
  }
  return [...groups.values()];
}

/** Level edges indexed by source, with their position in the full list (Dagre input order). */
type EdgeIndex = ReadonlyMap<string, readonly (LevelEdge & { order: number })[]>;

function indexEdges(edges: readonly LevelEdge[]): EdgeIndex {
  const index = new Map<string, (LevelEdge & { order: number })[]>();
  edges.forEach((e, order) => {
    const list = index.get(e.source);
    if (list) list.push({ ...e, order });
    else index.set(e.source, [{ ...e, order }]);
  });
  return index;
}

/** Edges with both ends among `ids`, in the order of the full edge list. */
function edgesAmong(ids: ReadonlySet<string>, index: EdgeIndex): LevelEdge[] {
  const found: (LevelEdge & { order: number })[] = [];
  for (const id of ids) {
    for (const e of index.get(id) ?? []) if (ids.has(e.target)) found.push(e);
  }
  return found
    .sort((a, b) => a.order - b.order)
    .map(({ id, source, target }) => ({ id, source, target }));
}

/**
 * Lays out the items of one group (a cluster's content or the top level). Node items joined by
 * edges go to Dagre per component; lone nodes form a grid; sub-clusters are blocks of their own.
 * The result depends only on the items (ids, kinds, sizes, order), the edges among the node
 * items and the aspect, so it is cached under a hash of exactly those.
 */
function layoutGroup(
  items: readonly Item[],
  edgeIndex: EdgeIndex,
  aspect: number,
  cache: LayoutCache,
): Placed {
  const nodes = items.filter((i) => !i.cluster);
  const nodeIds = new Set(nodes.map((n) => n.id));
  const levelEdges = edgesAmong(nodeIds, edgeIndex);
  const key = structuralHash(
    `g${aspect}|${items.map((i) => `${i.cluster ? 'c' : 'n'}${i.id}\0${i.w}x${i.h}`).join('\n')}` +
      `|${levelEdges.map((e) => `${e.id}\0${e.source}\0${e.target}`).join('\n')}`,
  );
  const cached = cache.entries.get(key);
  if (cached) {
    cache.stats.hits++;
    // Most recently used last: eviction drops from the front.
    cache.entries.delete(key);
    cache.entries.set(key, cached);
    return cached;
  }
  cache.stats.misses++;
  const placed = layoutGroupUncached(items, nodes, levelEdges, aspect, cache);
  cache.entries.set(key, placed);
  while (cache.entries.size > cache.limit) {
    const oldest = cache.entries.keys().next().value;
    if (oldest === undefined) break;
    cache.entries.delete(oldest);
  }
  return placed;
}

function layoutGroupUncached(
  items: readonly Item[],
  nodes: readonly Item[],
  levelEdges: readonly LevelEdge[],
  aspect: number,
  cache: LayoutCache,
): Placed {
  const comps = components(nodes, levelEdges);
  const connected = comps.filter((c) => c.length > 1).sort((a, b) => b.length - a.length);
  const lone = comps.filter((c) => c.length === 1).flat();
  const blocks: Placed[] = [];
  for (const comp of connected) {
    const ids = new Set(comp.map((i) => i.id));
    const compEdges = levelEdges.filter((e) => ids.has(e.source));
    // Dagre blocks are shared across groups and aspects (Dagre ignores the aspect).
    const key = structuralHash(
      `d|${comp.map((i) => `${i.id}\0${i.w}x${i.h}`).join('\n')}` +
        `|${compEdges.map((e) => `${e.id}\0${e.source}\0${e.target}`).join('\n')}`,
    );
    let block = cache.entries.get(key);
    if (!block) {
      block = dagreBlock(comp, compEdges, aspect);
      cache.entries.set(key, block);
    }
    blocks.push(block);
  }
  if (lone.length > 0) {
    // Keep the caller's order (kind, then name) inside the grid.
    const order = new Map(nodes.map((n, i) => [n.id, i]));
    blocks.push(
      gridBlock(
        lone.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0)),
        aspect,
      ),
    );
  }
  for (const item of items) {
    if (!item.cluster) continue;
    blocks.push({
      centres: new Map([[item.id, { x: item.w / 2, y: item.h / 2 }]]),
      w: item.w,
      h: item.h,
      routes: new Map(),
    });
  }
  const packed = packBlocks(blocks);
  const centres = new Map<string, Position>();
  const routes = new Map<string, Position[]>();
  blocks.forEach((block, i) => {
    const o = packed.offsets[i] as Position;
    for (const [id, c] of block.centres) centres.set(id, { x: c.x + o.x, y: c.y + o.y });
    for (const [id, pts] of block.routes) {
      routes.set(
        id,
        pts.map((p) => ({ x: p.x + o.x, y: p.y + o.y })),
      );
    }
  });
  return { centres, w: packed.w, h: packed.h, routes };
}

interface Margins {
  l: number;
  t: number;
  r: number;
  b: number;
}

const NO_MARGINS: Margins = { l: 0, t: 0, r: 0, b: 0 };
const SIDES = ['l', 't', 'r', 'b'] as const;
/** Re-layouts that reserve room for pinned members outside their cluster. */
const PIN_PASSES = 3;

function boxesOverlap(a: Box, b: Box): boolean {
  return Math.abs(a.x - b.x) * 2 < a.w + b.w - 0.5 && Math.abs(a.y - b.y) * 2 < a.h + b.h - 0.5;
}

function pairKey(source: string, target: string): string {
  return `${source}\0${target}`;
}

/**
 * Clustered layout of the visible graph. `tree` must be built from the same visible nodes.
 * Pinned nodes keep their position (their clusters grow to include them); edges touching a pin
 * are drawn straight.
 */
export function layoutClustered(
  graph: LayoutGraph,
  tree: ClusterTree,
  options: ClusteredLayoutOptions = {},
): ClusteredLayout {
  const { visibleIds, visibleEdgeIds, pinned = {}, collapsed = new Set<string>() } = options;
  const nodes = graph.nodes.filter((n) => !visibleIds || visibleIds.has(n.id));
  const ids = new Set(nodes.map((n) => n.id));
  const nameOf = new Map(nodes.map((n) => [n.id, n.name]));
  const edges = graph.edges.filter(
    (e) => ids.has(e.source) && ids.has(e.target) && (!visibleEdgeIds || visibleEdgeIds.has(e.id)),
  );

  /** First edge per (source, target) between distinct nodes: the only ones given to Dagre. */
  const representative = new Map<string, string>();
  const levelEdges: LevelEdge[] = [];
  for (const e of edges) {
    if (e.source === e.target) continue;
    const key = pairKey(e.source, e.target);
    if (representative.has(key)) continue;
    representative.set(key, e.id);
    levelEdges.push({ id: e.id, source: e.source, target: e.target });
  }

  const nodeItem = (id: string): Item => {
    const size = nodeSize(nameOf.get(id) ?? id);
    return { id, cluster: false, w: size.width, h: size.height };
  };

  // Without a caller's cache, one per call still shares Dagre blocks across the aspects tried.
  const cache = options.cache ?? createLayoutCache();
  const edgeIndex = indexEdges(levelEdges);
  /**
   * Local layout of each expanded cluster (content relative to its top-left), bottom-up.
   * `margins` reserves room around a cluster's content for pinned members dragged outside it.
   */
  const measureAll = (aspect: number, margins: ReadonlyMap<string, Margins>) => {
    const contents = new Map<string, Placed>();
    const sizes = new Map<string, { w: number; h: number }>();
    const measure = (id: string): Item => {
      const c = tree.clusters[id];
      if (!c) return { id, cluster: true, w: 0, h: 0 };
      if (collapsed.has(id)) {
        const s = collapsedSize(c.label);
        sizes.set(id, { w: s.width, h: s.height });
        return { id, cluster: true, w: s.width, h: s.height };
      }
      const items = [
        ...c.members.filter((m) => ids.has(m)).map(nodeItem),
        ...c.children.map(measure),
      ];
      const placed = layoutGroup(items, edgeIndex, aspect, cache);
      contents.set(id, placed);
      const m = margins.get(id) ?? NO_MARGINS;
      const w = Math.max(placed.w, c.label.length * 7.5 + 80) + CLUSTER_PAD * 2 + m.l + m.r;
      // The bottom row's close-zoom cards hang below it: keep them inside the box.
      const h = placed.h + CLUSTER_HEADER + CLUSTER_BOTTOM + m.t + m.b;
      sizes.set(id, { w, h });
      return { id, cluster: true, w, h };
    };
    const topItems = [
      ...tree.loose.filter((m) => ids.has(m)).map(nodeItem),
      ...tree.roots.map(measure),
    ];
    const top = layoutGroup(topItems, edgeIndex, aspect, cache);
    return { contents, sizes, top };
  };

  const arrange = (margins: ReadonlyMap<string, Margins>) => {
    let best = measureAll(GRID_ASPECTS[0], margins);
    for (const aspect of GRID_ASPECTS.slice(1)) {
      const next = measureAll(aspect, margins);
      if (fitCost(next.top.w, next.top.h) < fitCost(best.top.w, best.top.h) - 1e-9) best = next;
    }
    const { contents, sizes, top } = best;
    const boxes: Record<string, Box> = {};
    const clusters: Record<string, ClusterBox> = {};
    const dagreRoutes = new Map<string, Position[]>();

    const place = (group: Placed, ox: number, oy: number) => {
      for (const [id, pts] of group.routes) {
        dagreRoutes.set(
          id,
          pts.map((p) => ({ x: p.x + ox, y: p.y + oy })),
        );
      }
      for (const [id, centre] of group.centres) {
        const x = centre.x + ox;
        const y = centre.y + oy;
        const c = tree.clusters[id];
        if (!c) {
          const size = nodeSize(nameOf.get(id) ?? id);
          boxes[id] = { x, y, w: size.width, h: size.height };
          continue;
        }
        const size = sizes.get(id) as { w: number; h: number };
        const isCollapsed = collapsed.has(id);
        clusters[id] = {
          id,
          label: c.label,
          depth: c.depth,
          collapsed: isCollapsed,
          size: c.size,
          x,
          y,
          w: size.w,
          h: size.h,
        };
        const content = contents.get(id);
        const m = margins.get(id) ?? NO_MARGINS;
        if (!isCollapsed && content) {
          place(content, x - size.w / 2 + CLUSTER_PAD + m.l, y - size.h / 2 + CLUSTER_HEADER + m.t);
        }
      }
    };
    place(top, TOP_MARGIN, TOP_MARGIN);

    const hiddenIn: Record<string, string> = {};
    for (const node of nodes) {
      const owner = collapsedOwner(tree, node.id, collapsed);
      if (owner !== null) {
        hiddenIn[node.id] = owner;
        delete boxes[node.id];
        continue;
      }
      const pin = pinned[node.id];
      const box = boxes[node.id];
      if (pin && box) boxes[node.id] = { ...box, x: pin.x, y: pin.y };
    }

    // Room each expanded cluster needs beyond its box to cover pinned members (children first).
    const growth = new Map<string, Margins>();
    const grown = new Map<string, Box>();
    for (const id of clusterIdsTopDown(tree).reverse()) {
      const box = clusters[id];
      const c = tree.clusters[id];
      if (!box || !c || box.collapsed) continue;
      const bx0 = box.x - box.w / 2;
      const by0 = box.y - box.h / 2;
      const bx1 = box.x + box.w / 2;
      const by1 = box.y + box.h / 2;
      let [x0, y0, x1, y1] = [bx0, by0, bx1, by1];
      const cover = (b: Box) => {
        x0 = Math.min(x0, b.x - b.w / 2 - CLUSTER_PAD);
        y0 = Math.min(y0, b.y - b.h / 2 - CLUSTER_HEADER);
        x1 = Math.max(x1, b.x + b.w / 2 + CLUSTER_PAD);
        y1 = Math.max(y1, b.y + b.h / 2 + CLUSTER_PAD);
      };
      for (const m of c.members) {
        const b = boxes[m];
        if (b && pinned[m]) cover(b);
      }
      for (const child of c.children) {
        const b = grown.get(child) ?? clusters[child];
        if (b) cover(b);
      }
      const g = { l: bx0 - x0, t: by0 - y0, r: x1 - bx1, b: y1 - by1 };
      if (g.l + g.t + g.r + g.b > 0.5) {
        growth.set(id, g);
        grown.set(id, { x: (x0 + x1) / 2, y: (y0 + y1) / 2, w: x1 - x0, h: y1 - y0 });
      }
    }
    return { boxes, clusters, dagreRoutes, hiddenIn, growth, grown };
  };

  // Pinned members outside their cluster make it grow. The growth is reserved in the packing
  // (so siblings make room) and the layout re-run, a few times at most: moving clusters moves
  // where the (absolute) pins fall relative to them.
  let margins = new Map<string, Margins>();
  let result = arrange(margins);
  // A reservation that did not shrink a side's deficit (e.g. a pin left of a cluster packed at
  // the left edge: the box only moves right) is taken back and that side is not tried again.
  let previous = new Map<string, Margins>();
  const added = new Map<string, Margins>();
  const frozen = new Set<string>();
  for (let pass = 0; pass < PIN_PASSES && result.growth.size > 0; pass++) {
    const next = new Map(margins);
    let changed = false;
    for (const [id, g] of result.growth) {
      const m = { ...(next.get(id) ?? NO_MARGINS) };
      const a = { ...(added.get(id) ?? NO_MARGINS) };
      const p = previous.get(id);
      for (const side of SIDES) {
        const key = `${id}\0${side}`;
        if (frozen.has(key)) continue;
        if (p && a[side] > 0 && g[side] >= p[side] - 0.5) {
          m[side] -= a[side];
          a[side] = 0;
          frozen.add(key);
          changed = true;
        } else if (g[side] > 0.5) {
          m[side] += g[side];
          a[side] = g[side];
          changed = true;
        }
      }
      next.set(id, m);
      added.set(id, a);
    }
    if (!changed) break;
    previous = result.growth;
    margins = next;
    result = arrange(margins);
  }
  const { boxes, clusters, dagreRoutes, hiddenIn } = result;
  // Growth still left after the passes is applied only where it overlaps no sibling (top-down,
  // so a cluster that cannot grow keeps its descendants at their packed boxes too).
  const kept = new Set<string>();
  for (const id of clusterIdsTopDown(tree)) {
    const box = result.grown.get(id);
    const c = tree.clusters[id];
    if (!box || !c) continue;
    if (c.parent !== null && !kept.has(c.parent) && result.grown.has(c.parent)) continue;
    const siblings = c.parent === null ? tree.roots : (tree.clusters[c.parent]?.children ?? []);
    const clear = siblings.every((s) => {
      if (s === id) return true;
      const other = kept.has(s) ? (result.grown.get(s) as Box) : clusters[s];
      return !other || !boxesOverlap(box, other);
    });
    const members = c.parent === null ? tree.loose : (tree.clusters[c.parent]?.members ?? []);
    const clearOfMembers = members.every((m) => {
      const b = boxes[m];
      return !b || pinned[m] !== undefined || !boxesOverlap(box, b);
    });
    if (!clear || !clearOfMembers) continue;
    kept.add(id);
    clusters[id] = { ...(clusters[id] as ClusterBox), ...box };
  }
  const routes: Record<string, EdgeRoute> = {};

  const endpoint = (id: string): Box | undefined => {
    const owner = hiddenIn[id];
    return owner === undefined ? boxes[id] : clusters[owner];
  };
  const loops = new Map<string, number>();
  for (const edge of edges) {
    const sourceOwner = hiddenIn[edge.source];
    if (sourceOwner !== undefined && sourceOwner === hiddenIn[edge.target]) continue;
    const source = endpoint(edge.source);
    const target = endpoint(edge.target);
    if (!source || !target) continue;
    if (edge.source === edge.target) {
      const index = loops.get(edge.source) ?? 0;
      loops.set(edge.source, index + 1);
      routes[edge.id] = selfLoopRoute(source, index);
      continue;
    }
    const rep = representative.get(pairKey(edge.source, edge.target));
    const points = rep === undefined ? undefined : dagreRoutes.get(rep);
    const straight =
      !points ||
      pinned[edge.source] !== undefined ||
      pinned[edge.target] !== undefined ||
      hiddenIn[edge.source] !== undefined ||
      hiddenIn[edge.target] !== undefined;
    routes[edge.id] = straight
      ? straightRoute(source, target)
      : { points: points.map((p) => ({ ...p })) };
  }
  return { nodes: boxes, edges: routes, clusters, hiddenIn };
}
