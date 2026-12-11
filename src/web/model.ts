import {
  type AcceptedCitation,
  type AcceptedFinding,
  type Client,
  type ContextMatrixRow,
  FINDING_KINDS,
  type FindingKind,
  type RubricRule,
  type TriageEntry,
} from '../analysis/schema';
import {
  type AgentEdge,
  type AgentGraph,
  type AgentNode,
  type GraphDiagnostic,
  NODE_KINDS,
  type NodeKind,
  SEVERITIES,
  type Severity,
  type SourceLocation,
} from '../core';
import type { Engine, EngineFilter } from '../scanner/engine';

export { ENGINE_FILTERS, ENGINE_LABELS } from '../scanner/engine';
export type { Engine, EngineFilter };

export interface Filters {
  search: string;
  kinds: ReadonlySet<NodeKind>;
  showInferred: boolean;
  /** When on and a node is selected, dim nodes/edges outside the selection neighborhood. */
  focusSelection: boolean;
  /**
   * Engine chips. `all` shows every engine; otherwise only selected engines plus `shared`
   * nodes (files, `.agents` skills).
   */
  engines: 'all' | ReadonlySet<EngineFilter>;
  /** Diagnostic severities to show; `info` is hidden by default. */
  severities: ReadonlySet<Severity>;
}

export function defaultFilters(): Filters {
  return {
    search: '',
    kinds: new Set(NODE_KINDS),
    showInferred: false,
    focusSelection: true,
    engines: 'all',
    severities: new Set<Severity>(['warning', 'error']),
  };
}

export function nodeEngine(node: AgentNode): Engine {
  const value = node.attributes.engine;
  if (value === 'cursor' || value === 'claude' || value === 'codex' || value === 'shared') {
    return value;
  }
  return 'shared';
}

export function nodeMatchesEngineFilter(node: AgentNode, engines: Filters['engines']): boolean {
  if (engines === 'all') return true;
  const engine = nodeEngine(node);
  if (engine === 'shared') return true;
  return engines.has(engine);
}

export interface VisibleGraph {
  nodeIds: ReadonlySet<string>;
  edgeIds: ReadonlySet<string>;
}

/**
 * Layout cache key: the visible node and edge ids (order-independent). Filters that change
 * no ids (search, focus, severities) keep the key, so the layout is reused.
 */
export function structureKey(visible: VisibleGraph): string {
  return `${[...visible.nodeIds].sort().join('\n')}\u0000${[...visible.edgeIds].sort().join('\n')}`;
}

/** Only these kinds may be hidden with inferred edges; config nodes always show. */
const INFERRED_HIDEABLE_KINDS: ReadonlySet<NodeKind> = new Set(['file', 'script']);

/** `file`/`script` nodes that have edges and all of them are inferred. */
export function inferredOnlyNodeIds(graph: AgentGraph): Set<string> {
  const hasInferred = new Set<string>();
  const hasOther = new Set<string>();
  for (const e of graph.edges) {
    const bucket = e.evidence === 'inferred' ? hasInferred : hasOther;
    bucket.add(e.source);
    bucket.add(e.target);
  }
  return new Set(
    graph.nodes
      .filter(
        (n) => INFERRED_HIDEABLE_KINDS.has(n.kind) && hasInferred.has(n.id) && !hasOther.has(n.id),
      )
      .map((n) => n.id),
  );
}

/**
 * Filter changes that expand or shrink the laid-out graph enough that the
 * camera should re-fit (e.g. revealing inferred-only file/script nodes).
 */
export function filtersChangingFit(prev: Filters, next: Filters): boolean {
  return prev.showInferred !== next.showInferred;
}

/** Kind / engine filters and the inferred-edge toggle. Search does not hide nodes (see `searchMatches`). */
export function visibleGraph(graph: AgentGraph, filters: Filters): VisibleGraph {
  const hidden = filters.showInferred ? new Set<string>() : inferredOnlyNodeIds(graph);
  const nodeIds = new Set(
    graph.nodes
      .filter(
        (n) =>
          filters.kinds.has(n.kind) &&
          !hidden.has(n.id) &&
          nodeMatchesEngineFilter(n, filters.engines),
      )
      .map((n) => n.id),
  );
  const edgeIds = new Set(
    graph.edges
      .filter(
        (e) =>
          (filters.showInferred || e.evidence !== 'inferred') &&
          nodeIds.has(e.source) &&
          nodeIds.has(e.target),
      )
      .map((e) => e.id),
  );
  return { nodeIds, edgeIds };
}

/**
 * Filters that also show `nodeId` (palette jump to a filtered-out file): adds its kind, widens
 * the engine filter, and shows inferred edges when only those connect it. Same object when it
 * is already visible.
 */
export function revealFilters(graph: AgentGraph, filters: Filters, nodeId: string): Filters {
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node || visibleGraph(graph, filters).nodeIds.has(nodeId)) return filters;
  const next: Filters = { ...filters };
  if (!next.kinds.has(node.kind)) next.kinds = new Set([...next.kinds, node.kind]);
  if (!nodeMatchesEngineFilter(node, next.engines)) next.engines = 'all';
  if (!visibleGraph(graph, next).nodeIds.has(nodeId)) next.showInferred = true;
  return next;
}

/** Case-insensitive match on name, id, and source path; null when the query is blank. */
export function searchMatches(nodes: readonly AgentNode[], query: string): Set<string> | null {
  const needle = query.trim().toLowerCase();
  if (needle === '') return null;
  return new Set(
    nodes
      .filter((n) =>
        [n.name, n.id, n.source?.path ?? ''].some((v) => v.toLowerCase().includes(needle)),
      )
      .map((n) => n.id),
  );
}

/**
 * Selected node plus its neighbors over visible edges.
 * `null` when focus is off or nothing is selected (full graph stays bright).
 * Graph dimming prefers this set over `searchMatches` so the neighborhood stays
 * bright while searching (search still filters the node list).
 */
export function focusNeighborhood(
  graph: AgentGraph,
  selectedId: string | null,
  visibleEdgeIds: ReadonlySet<string>,
  enabled: boolean,
): Set<string> | null {
  if (!enabled || selectedId === null) return null;
  const ids = new Set<string>([selectedId]);
  for (const e of graph.edges) {
    if (!visibleEdgeIds.has(e.id)) continue;
    if (e.source === selectedId) ids.add(e.target);
    if (e.target === selectedId) ids.add(e.source);
  }
  return ids;
}

/** Nodes for the list: visible, matching the search, sorted by kind order then name. */
export function listedNodes(
  graph: AgentGraph,
  visible: VisibleGraph,
  matches: ReadonlySet<string> | null,
): AgentNode[] {
  return graph.nodes
    .filter((n) => visible.nodeIds.has(n.id) && (!matches || matches.has(n.id)))
    .sort(
      (a, b) =>
        NODE_KINDS.indexOf(a.kind) - NODE_KINDS.indexOf(b.kind) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    );
}

/** Next/previous id for keyboard navigation; clamps at both ends. */
export function stepSelection(
  ids: readonly string[],
  current: string | null,
  key: 'ArrowDown' | 'ArrowUp' | 'Home' | 'End',
): string | null {
  if (ids.length === 0) return null;
  const last = ids.length - 1;
  if (key === 'Home') return ids[0] ?? null;
  if (key === 'End') return ids[last] ?? null;
  const index = current === null ? -1 : ids.indexOf(current);
  if (index === -1) return key === 'ArrowDown' ? (ids[0] ?? null) : (ids[last] ?? null);
  const next = key === 'ArrowDown' ? Math.min(last, index + 1) : Math.max(0, index - 1);
  return ids[next] ?? null;
}

export function diagnosticsForNode(
  graph: AgentGraph,
  node: AgentNode,
  severities: ReadonlySet<Severity>,
): GraphDiagnostic[] {
  return graph.diagnostics.filter(
    (d) =>
      severities.has(d.severity) &&
      (d.nodeId === node.id ||
        (d.nodeId === undefined && d.path !== undefined && d.path === node.source?.path)),
  );
}

export function filterDiagnostics(
  diagnostics: readonly GraphDiagnostic[],
  severities: ReadonlySet<Severity>,
): GraphDiagnostic[] {
  return diagnostics.filter((d) => severities.has(d.severity));
}

const SEVERITY_RANK: Record<Severity, number> = { info: 0, warning: 1, error: 2 };

/** Worst visible severity per node id. */
export function nodeSeverities(
  graph: AgentGraph,
  severities: ReadonlySet<Severity>,
): Map<string, Severity> {
  const byPath = new Map<string, string>();
  for (const node of graph.nodes) {
    if (node.source && !byPath.has(node.source.path)) byPath.set(node.source.path, node.id);
  }
  const worst = new Map<string, Severity>();
  for (const d of filterDiagnostics(graph.diagnostics, severities)) {
    const id = d.nodeId ?? (d.path === undefined ? undefined : byPath.get(d.path));
    if (id === undefined) continue;
    const current = worst.get(id);
    if (!current || SEVERITY_RANK[d.severity] > SEVERITY_RANK[current]) worst.set(id, d.severity);
  }
  return worst;
}

/** Number of diagnostics per node id at the shown severities (same attribution as `nodeSeverities`). */
export function nodeDiagnosticCounts(
  graph: AgentGraph,
  severities: ReadonlySet<Severity>,
): Map<string, number> {
  const byPath = new Map<string, string>();
  for (const node of graph.nodes) {
    if (node.source && !byPath.has(node.source.path)) byPath.set(node.source.path, node.id);
  }
  const counts = new Map<string, number>();
  for (const d of filterDiagnostics(graph.diagnostics, severities)) {
    const id = d.nodeId ?? (d.path === undefined ? undefined : byPath.get(d.path));
    if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

export function incidentEdges(
  graph: AgentGraph,
  id: string,
  visibleEdgeIds: ReadonlySet<string> | null,
): { incoming: AgentEdge[]; outgoing: AgentEdge[] } {
  const shown = (e: AgentEdge) => !visibleEdgeIds || visibleEdgeIds.has(e.id);
  return {
    incoming: graph.edges.filter((e) => e.target === id && shown(e)),
    outgoing: graph.edges.filter((e) => e.source === id && shown(e)),
  };
}

/**
 * The rule text a finding cited (H6), keyed `ref#hash` with the hash the finding was validated
 * under. Without a known hash the original text cannot be matched (`unavailable`); with one that
 * no served rule carries, the rule changed or was removed since (`changed`).
 */
export function citedRule(
  finding: Pick<AcceptedFinding, 'rubricHashes'>,
  ref: string,
  rules: ReadonlyMap<string, RubricRule>,
): { rule: RubricRule } | { missing: 'unavailable' | 'changed' } {
  const rubricId = ref.slice(0, ref.indexOf('/'));
  const hash = finding.rubricHashes?.find((h) => h.id === rubricId)?.hash;
  if (!hash) return { missing: 'unavailable' };
  const rule = rules.get(`${ref}#${hash}`);
  return rule ? { rule } : { missing: 'changed' };
}

/** Only `http:` / `https:` URLs become links; everything else renders as text. */
export function safeHref(value: string): string | null {
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

export interface HighlightParts {
  before: string;
  match: string;
  after: string;
}

/** Splits `text` around `[start, end)` (clamped); null when there is no usable range. */
export function splitHighlight(
  text: string,
  start: number | undefined,
  end: number | undefined,
): HighlightParts | null {
  if (start === undefined) return null;
  const from = Math.max(0, Math.min(text.length, start));
  const to = Math.max(from, Math.min(text.length, end ?? start));
  if (to === from) return null;
  return { before: text.slice(0, from), match: text.slice(from, to), after: text.slice(to) };
}

export type SourceDisplay =
  | { kind: 'stale' }
  | { kind: 'redacted' }
  | { kind: 'highlight'; parts: HighlightParts | null };

/** Offsets are only valid for the exact bytes that were scanned and for unredacted text. */
export function sourceDisplay(
  file: { text: string; hash: string; redacted: boolean },
  focus: SourceLocation,
): SourceDisplay {
  if (file.hash !== focus.contentHash) return { kind: 'stale' };
  if (file.redacted) return { kind: 'redacted' };
  return {
    kind: 'highlight',
    parts: splitHighlight(file.text, focus.start?.offset, focus.end?.offset),
  };
}

// --- AI findings (H4 / UI4) ---------------------------------------------------------

/** Finding filters: severity, kind, cross-host agreement, and whether dismissed ones show. */
export interface FindingFilters {
  severities: ReadonlySet<Severity>;
  kinds: ReadonlySet<FindingKind>;
  /** `agreed`: reported by two or more (self-declared) hosts; `single`: by one. */
  agreement: 'all' | 'agreed' | 'single';
  showDismissed: boolean;
}

export function defaultFindingFilters(): FindingFilters {
  return {
    severities: new Set(SEVERITIES),
    kinds: new Set(FINDING_KINDS),
    agreement: 'all',
    showDismissed: false,
  };
}

/** Client lens: null = every client. */
export type Lens = Client | null;

/** Two or more distinct hosts reported the finding (self-reported, never verified). */
export function hostsAgree(finding: Pick<AcceptedFinding, 'hosts'>): boolean {
  return new Set(finding.hosts).size >= 2;
}

/**
 * Findings to show: matching the filters, affecting the lens client (`clients`), and not
 * dismissed unless asked. Order is kept.
 */
export function visibleFindings(
  findings: readonly AcceptedFinding[],
  options: {
    filters: FindingFilters;
    lens: Lens;
    triage?: ReadonlyMap<string, Pick<TriageEntry, 'state'>>;
  },
): AcceptedFinding[] {
  const { filters, lens, triage } = options;
  return findings.filter((f) => {
    if (!filters.severities.has(f.severity) || !filters.kinds.has(f.kind)) return false;
    if (filters.agreement === 'agreed' && !hostsAgree(f)) return false;
    if (filters.agreement === 'single' && hostsAgree(f)) return false;
    if (lens !== null && !f.clients.includes(lens)) return false;
    if (!filters.showDismissed && triage?.get(f.id)?.state === 'dismissed') return false;
    return true;
  });
}

/**
 * Matrix rows the lens may use: only those of a matrix computed for the shown graph version.
 * While a refresh after a rescan is pending, or failed, this is null (no definite dimming).
 */
export function currentMatrixRows<G>(
  matrix: { rows: ContextMatrixRow[] } | null,
  matrixGraph: G | null,
  graph: G,
): ContextMatrixRow[] | null {
  return matrix && matrixGraph === graph ? matrix.rows : null;
}

/** Lens dimming: nodes the lens client does not read, and nodes it may not read (unverified). */
export interface LensDim {
  out: Set<string>;
  uncertain: Set<string>;
}

/**
 * Lens dimming, or null without a lens. Agent files use the client matrix (H2.5): `none` for
 * that client, or a verified `excluded`, is out; an unverified `excluded` is only `uncertain`
 * (the docs do not say it is skipped). Other nodes with a source are out only when their
 * adapter engine is another client (e.g. a `.cursor/` MCP config under the Claude lens);
 * shared nodes and directories stay in. While the matrix is not loaded (`rows` null) nothing is
 * dimmed: no guess from engines alone.
 */
export function lensFilter(
  graph: AgentGraph,
  rows: readonly ContextMatrixRow[] | null,
  lens: Lens,
): LensDim | null {
  if (lens === null) return null;
  const dim: LensDim = { out: new Set(), uncertain: new Set() };
  if (rows === null) return dim;
  const byNode = new Map<string, ContextMatrixRow>();
  const byPath = new Map<string, ContextMatrixRow>();
  for (const row of rows) {
    if (row.nodeId) byNode.set(row.nodeId, row);
    byPath.set(row.path, row);
  }
  for (const node of graph.nodes) {
    const row = byNode.get(node.id) ?? (node.source ? byPath.get(node.source.path) : undefined);
    if (row) {
      const cell = row.cells[lens];
      if (cell.load === 'none' || (cell.load === 'excluded' && cell.verified)) dim.out.add(node.id);
      else if (cell.load === 'excluded') dim.uncertain.add(node.id);
      continue;
    }
    if (node.kind === 'directory' || !node.source) continue;
    const engine = nodeEngine(node);
    if (engine !== 'shared' && engine !== lens) dim.out.add(node.id);
  }
  return dim;
}

/** Badge of one node over the shown findings. */
export interface FindingBadge {
  total: number;
  worst: Severity;
  /** Shown findings on this node whose state is not `current`. */
  stale: number;
  findingIds: string[];
}

/** Per-node badges for the shown findings (cited nodes; a node counts each finding once). */
export function nodeBadges(findings: readonly AcceptedFinding[]): Map<string, FindingBadge> {
  const out = new Map<string, FindingBadge>();
  for (const f of findings) {
    for (const nodeId of new Set(f.citations.map((c) => c.nodeId))) {
      const badge = out.get(nodeId) ?? { total: 0, worst: f.severity, stale: 0, findingIds: [] };
      badge.total++;
      if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[badge.worst]) badge.worst = f.severity;
      if (f.state !== 'current') badge.stale++;
      badge.findingIds.push(f.id);
      out.set(nodeId, badge);
    }
  }
  return out;
}

/** Distinct cited node ids of a finding, in citation order. */
export function citedNodeIds(finding: Pick<AcceptedFinding, 'citations'>): string[] {
  return [...new Set(finding.citations.map((c) => c.nodeId))];
}

export type FindingSortKey = 'severity' | 'kind' | 'client' | 'stale' | 'hosts';
export interface FindingSort {
  key: FindingSortKey;
  dir: 'asc' | 'desc';
}

function sortValue(f: AcceptedFinding, key: FindingSortKey): number | string {
  switch (key) {
    case 'severity':
      return SEVERITY_RANK[f.severity];
    case 'kind':
      return f.kind;
    case 'client':
      return [...f.clients].sort().join(',');
    case 'stale':
      return f.state === 'current' ? 0 : 1;
    case 'hosts':
      return new Set(f.hosts).size;
  }
}

/**
 * Sorted copy: by the key (severity / stale / hosts descending means worst / stale / most hosts
 * first), then severity (worst first), then title and id, so the order is stable.
 */
export function sortFindings(
  findings: readonly AcceptedFinding[],
  sort: FindingSort,
): AcceptedFinding[] {
  const sign = sort.dir === 'asc' ? 1 : -1;
  const cmp = (a: number | string, b: number | string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...findings].sort(
    (a, b) =>
      sign * cmp(sortValue(a, sort.key), sortValue(b, sort.key)) ||
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      a.title.localeCompare(b.title) ||
      cmp(a.id, b.id),
  );
}

/** Clicking a header: same key flips the direction; a new key starts descending (worst first) or ascending for text. */
export function nextFindingSort(current: FindingSort, key: FindingSortKey): FindingSort {
  if (current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' };
  return { key, dir: key === 'kind' || key === 'client' ? 'asc' : 'desc' };
}

/** Citation offsets as a source focus (same convention as scanner spans). */
export function citationFocus(citation: AcceptedCitation): SourceLocation {
  return {
    path: citation.path,
    contentHash: citation.contentHash,
    start: citation.start,
    end: citation.end,
    adapter: 'host-ai',
  };
}
