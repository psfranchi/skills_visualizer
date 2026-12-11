// Merging accepted findings (docs/host-ai-plan.md H3): into the stored set (carry-forward by stable
// id, `hosts[]` / `runIds[]` union), into the manifest, and into the graph as the `annotation`
// layer. Annotation edges and badges are computed at serve time and never written to `graph.json`.
// Pure: no node:* imports.
import { type AgentEdge, type AgentGraph, isSecretBearingPath, type Severity } from '../core';
import {
  type AcceptedFinding,
  ANALYSIS_SCHEMA_VERSION,
  type FindingState,
  MAX_HOSTS,
  MAX_LIST_ENTRIES,
  type Manifest,
  type NodeBadge,
  type PacketIndex,
} from './schema';

export const ANNOTATION_LABEL = 'AI annotation (host model, unverified judgement)';
/** `provenance.adapter` of annotation edges. */
export const ANNOTATION_ADAPTER = 'host-ai';

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function union<T>(a: readonly T[], b: readonly T[]): T[] {
  return [...new Set([...a, ...b])];
}

/**
 * State of a stored finding against a packet: `stale` when a cited file is gone or has another
 * hash, `stale-rubric` when a rubric ref names a rubric version the packet no longer uses.
 */
export function findingStateFor(finding: AcceptedFinding, index: PacketIndex): FindingState {
  const files = new Map(index.inventory.map((e) => [e.path, e.contentHash]));
  if (finding.citations.some((c) => files.get(c.path) !== c.contentHash)) return 'stale';
  const rubrics = new Set(index.rubrics.map((r) => `${r.id}@${r.version}`));
  const rubricOf = (ref: string) =>
    `${ref.slice(0, ref.indexOf('/'))}${ref.slice(ref.lastIndexOf('@'))}`;
  if (finding.rubricRefs.some((ref) => !rubrics.has(rubricOf(ref)))) return 'stale-rubric';
  return 'current';
}

export interface MergeResult {
  findings: AcceptedFinding[];
  /** New ids in this run. */
  added: number;
  /** Ids this run reported again (hosts / runIds merged). */
  updated: number;
  /** Earlier findings not reported in this run that are still `current`. */
  carriedForward: number;
  /** Earlier findings not reported in this run that are now stale. */
  stale: number;
}

/**
 * Merges this run's accepted findings into the stored set. A finding with a known id takes the
 * new text and citations and adds this run's `runIds` / `hosts` (same finding from several
 * hosts = cross-host agreement). Earlier findings not reported again are carried forward with a
 * state re-derived from the packet. Sorted by id; capped at `MAX_LIST_ENTRIES` (stale first out).
 */
export function mergeFindings(
  previous: readonly AcceptedFinding[],
  incoming: readonly AcceptedFinding[],
  index: PacketIndex,
): MergeResult {
  const before = new Map(previous.map((f) => [f.id, f]));
  const merged = new Map<string, AcceptedFinding>();
  let added = 0;
  let updated = 0;
  for (const finding of incoming) {
    const old = before.get(finding.id);
    if (!old) {
      added++;
      merged.set(finding.id, finding);
      continue;
    }
    updated++;
    merged.set(finding.id, {
      ...finding,
      runIds: union(old.runIds, finding.runIds).slice(-MAX_LIST_ENTRIES),
      hosts: union(old.hosts, finding.hosts).slice(0, MAX_HOSTS),
    });
  }
  let carriedForward = 0;
  let stale = 0;
  for (const old of previous) {
    if (merged.has(old.id)) continue;
    const state = findingStateFor(old, index);
    if (state === 'current') carriedForward++;
    else stale++;
    merged.set(old.id, { ...old, state });
  }
  const findings = [...merged.values()].sort((a, b) => compare(a.id, b.id));
  if (findings.length > MAX_LIST_ENTRIES) {
    const current = findings.filter((f) => f.state === 'current');
    const rest = findings.filter((f) => f.state !== 'current');
    findings.splice(0, findings.length, ...[...current, ...rest].slice(0, MAX_LIST_ENTRIES));
    findings.sort((a, b) => compare(a.id, b.id));
  }
  return { findings, added, updated, carriedForward, stale };
}

export interface ManifestInput {
  index: PacketIndex;
  previous: Manifest | null;
  runId: string;
  partsRead: readonly number[];
  toolVersion: string;
  configHash: string;
  now: string;
}

/**
 * The manifest after a submit. Same packet as before → run ids and covered parts accumulate.
 * `covered` per file: packed in a read part of this packet, or covered earlier at the same hash
 * (so `--changed-only` keeps treating unchanged, omitted files as analysed). Secret-bearing
 * inventory rows are left out.
 */
export function buildManifest(input: ManifestInput): Manifest {
  const { index, previous } = input;
  const samePacket = previous?.packetId === index.packetId;
  const partsCovered = union(samePacket ? previous.partsCovered : [], input.partsRead).sort(
    (a, b) => a - b,
  );
  const read = new Set(partsCovered);
  const readPaths = new Set(index.parts.filter((p) => read.has(p.n)).flatMap((p) => p.paths));
  const coveredBefore = new Map(
    (previous?.files ?? []).filter((f) => f.covered === true).map((f) => [f.path, f.contentHash]),
  );
  return {
    schemaVersion: ANALYSIS_SCHEMA_VERSION,
    toolVersion: input.toolVersion,
    analyzedAt: input.now,
    packetId: index.packetId,
    runIds: union(samePacket ? previous.runIds : [], [input.runId]).slice(-MAX_LIST_ENTRIES),
    rubrics: index.rubrics.map(({ id, version, hash }) => ({ id, version, hash })),
    configHash: input.configHash,
    files: index.inventory
      .filter((e) => !e.flags.includes('secret-bearing'))
      .map((e) => ({
        path: e.path,
        contentHash: e.contentHash,
        inclusion: e.inclusion,
        covered:
          (e.inclusion !== 'omitted' && readPaths.has(e.path)) ||
          coveredBefore.get(e.path) === e.contentHash,
      })),
    partsCovered,
  };
}

// --- Serve time ----------------------------------------------------------------------

/**
 * Findings as the viewer gets them: citations on secret-bearing paths dropped (defence in depth;
 * the validator never accepts them), findings left without citations dropped, and `state`
 * re-derived from the graph being served (a cited node gone or hashed differently → `stale`).
 */
export function servedFindings(
  findings: readonly AcceptedFinding[],
  graph: AgentGraph,
): AcceptedFinding[] {
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  const out: AcceptedFinding[] = [];
  for (const finding of findings) {
    const citations = finding.citations.filter((c) => !isSecretBearingPath(c.path));
    if (citations.length === 0) continue;
    const changed = citations.some((c) => {
      const source = nodes.get(c.nodeId)?.source;
      return source?.path !== c.path || source.contentHash !== c.contentHash;
    });
    const state: FindingState = changed
      ? 'stale'
      : finding.state === 'stale-rubric'
        ? 'stale-rubric'
        : 'current';
    out.push({ ...finding, citations, state });
  }
  return out;
}

const ROLE_ORDER = { a: 0, b: 1, context: 2 } as const;

/** Distinct cited nodes of a finding: role `a` first, then `b`, then context; else citation order. */
function citedNodes(finding: AcceptedFinding): AcceptedFinding['citations'] {
  const ordered = finding.citations
    .map((c, i) => ({ c, i }))
    .sort((x, y) => ROLE_ORDER[x.c.role] - ROLE_ORDER[y.c.role] || x.i - y.i)
    .map(({ c }) => c);
  const seen = new Set<string>();
  return ordered.filter((c) => !seen.has(c.nodeId) && seen.add(c.nodeId));
}

/**
 * One `annotation` edge per finding per distinct pair of cited nodes that exist in the graph:
 * id `annotation:<a>-><b>#finding-<id>`, relation / evidence `annotation`, linkKind `ai-finding`,
 * provenance = the source-side citation. A finding citing a single node gets no edge (badge only).
 */
export function annotationEdges(
  findings: readonly AcceptedFinding[],
  graph: AgentGraph,
): AgentEdge[] {
  const present = new Set(graph.nodes.map((n) => n.id));
  const edges: AgentEdge[] = [];
  for (const finding of findings) {
    const cited = citedNodes(finding).filter((c) => present.has(c.nodeId));
    for (let i = 0; i < cited.length; i++) {
      for (let j = i + 1; j < cited.length; j++) {
        const a = cited[i];
        const b = cited[j];
        if (!a || !b) continue;
        edges.push({
          id: `annotation:${a.nodeId}->${b.nodeId}#finding-${finding.id}`,
          source: a.nodeId,
          target: b.nodeId,
          relation: 'annotation',
          evidence: 'annotation',
          linkKind: 'ai-finding',
          provenance: {
            path: a.path,
            start: a.start,
            end: a.end,
            contentHash: a.contentHash,
            adapter: ANNOTATION_ADAPTER,
          },
          explanation: `${ANNOTATION_LABEL}: ${finding.severity} ${finding.kind}`,
          confidence: finding.confidence,
          supportedOperations: [],
        });
      }
    }
  }
  return edges;
}

/** The served graph plus annotation edges (a copy; the scanned graph is never changed). */
export function withAnnotations(
  graph: AgentGraph,
  findings: readonly AcceptedFinding[],
): AgentGraph {
  return { ...graph, edges: [...graph.edges, ...annotationEdges(findings, graph)] };
}

/** Badge data per cited node present in the graph, sorted by node id. */
export function nodeBadges(findings: readonly AcceptedFinding[], graph: AgentGraph): NodeBadge[] {
  const present = new Set(graph.nodes.map((n) => n.id));
  const badges = new Map<string, NodeBadge>();
  for (const finding of findings) {
    for (const nodeId of new Set(finding.citations.map((c) => c.nodeId))) {
      if (!present.has(nodeId)) continue;
      let badge = badges.get(nodeId);
      if (!badge) {
        badge = { nodeId, total: 0, error: 0, warning: 0, info: 0, stale: 0, findingIds: [] };
        badges.set(nodeId, badge);
      }
      badge.total++;
      badge[finding.severity satisfies Severity]++;
      if (finding.state !== 'current') badge.stale++;
      if (badge.findingIds.length < MAX_LIST_ENTRIES) badge.findingIds.push(finding.id);
    }
  }
  return [...badges.values()].sort((a, b) => compare(a.nodeId, b.nodeId));
}
