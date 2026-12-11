// Merging accepted findings (docs/host-ai-plan.md H3): into the stored set (carry-forward by stable
// id, `hosts[]` / `runIds[]` union), into the manifest, and into the graph as the `annotation`
// layer. Annotation edges and badges are computed at serve time and never written to `graph.json`.
// Pure: no node:* imports.
import { type AgentEdge, type AgentGraph, isSecretBearingPath, type Severity } from '../core';
import { citedRubricHashes } from './rubric';
import {
  type AcceptedFinding,
  ANALYSIS_SCHEMA_VERSION,
  COVERAGE_VERSION,
  type FindingState,
  MAX_HOSTS,
  MAX_LIST_ENTRIES,
  MAX_REPORTS,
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
 * True when one of the rubric hashes a stored finding was validated under names a rubric version
 * the current packet carries with other bytes. Rubrics the packet does not carry, or old hashes
 * that are unknown, are not evidence of a change (a different set of unchanged cited rubrics
 * keeps the merge).
 */
function citedRubricChanged(
  oldHashes: readonly { id: string; version: number; hash: string }[],
  current: readonly { id: string; version: number; hash: string }[],
): boolean {
  const now = new Map(current.map((r) => [`${r.id}@${r.version}`, r.hash]));
  return oldHashes.some((h) => {
    const hash = now.get(`${h.id}@${h.version}`);
    return hash !== undefined && hash !== h.hash;
  });
}

/** `rubric@version` of a `rubric/rule@version` ref. */
function rubricOf(ref: string): string {
  return `${ref.slice(0, ref.indexOf('/'))}${ref.slice(ref.lastIndexOf('@'))}`;
}

/** A rubric as staleness compares it; `hash` is the sha256 of the rubric file when known. */
export interface RubricVersion {
  id: string;
  version: number;
  hash?: string;
}

/**
 * True when a ref names a rubric version that is not in `rubrics` (shipped now / used by the
 * packet), or (H5) a rubric whose bytes changed without a version bump: the hash the finding was
 * validated under (`rubricHashes`; for findings stored before H5, the hash in `analysed`, the
 * manifest's rubrics) differs from the hash in `rubrics` for the same `id@version`.
 */
function rubricStale(
  finding: AcceptedFinding,
  rubrics: readonly RubricVersion[],
  analysed: readonly RubricVersion[] = [],
): boolean {
  const key = (r: { id: string; version: number }) => `${r.id}@${r.version}`;
  const now = new Map(rubrics.map((r) => [key(r), r.hash]));
  const validated = new Map(analysed.map((r) => [key(r), r.hash]));
  for (const r of finding.rubricHashes ?? []) validated.set(key(r), r.hash);
  return finding.rubricRefs.some((ref) => {
    const rubric = rubricOf(ref);
    if (!now.has(rubric)) return true;
    const shipped = now.get(rubric);
    const before = validated.get(rubric);
    return shipped !== undefined && before !== undefined && shipped !== before;
  });
}

/**
 * State of a stored finding against a packet: `stale` when a cited file is gone or has another
 * hash, `stale-rubric` when a rubric ref names a rubric version the packet no longer uses.
 */
export function findingStateFor(finding: AcceptedFinding, index: PacketIndex): FindingState {
  const files = new Map(index.inventory.map((e) => [e.path, e.contentHash]));
  if (finding.citations.some((c) => files.get(c.path) !== c.contentHash)) return 'stale';
  return rubricStale(finding, index.rubrics) ? 'stale-rubric' : 'current';
}

/** Largest `accepted.json` written (half the state-file read cap, so it always reads back). */
export const MAX_RESULTS_BYTES = 8 * 1024 * 1024;

export interface MergeResult {
  findings: AcceptedFinding[];
  /** New ids in this run that were kept. */
  added: number;
  /** Ids this run reported again (hosts / runIds / reports merged). */
  updated: number;
  /** Earlier findings not reported in this run, kept and still `current`. */
  carriedForward: number;
  /** Earlier findings not reported in this run, kept and now stale. */
  stale: number;
  /** Findings dropped to stay within `MAX_LIST_ENTRIES` / `maxBytes` (stale and oldest first). */
  evicted: number;
}

/** Compact JSON of the stored file (`accepted.json` is written compact so its size is exact). */
export function serializeAccepted(findings: readonly AcceptedFinding[]): string {
  return `${JSON.stringify({ schemaVersion: ANALYSIS_SCHEMA_VERSION, findings })}\n`;
}

const encoder = new TextEncoder();

/**
 * Merges this run's accepted findings into the stored set. A known id keeps its first author's
 * text and citations (the id pins kind, spans, file hashes, refs and pair); this run adds its
 * `runIds`, `hosts` and `reports` (all self-declared by the host: cross-host agreement is a
 * claim, not proof). Earlier findings not reported again are carried forward with a state
 * re-derived from the packet. Then findings are evicted (stale before current, oldest
 * `validatedAt` first) until there are at most `MAX_LIST_ENTRIES` and the serialized file fits
 * `maxBytes`. Sorted by id.
 */
export function mergeFindings(
  previous: readonly AcceptedFinding[],
  incoming: readonly AcceptedFinding[],
  index: PacketIndex,
  maxBytes: number = MAX_RESULTS_BYTES,
  /**
   * The rubrics of the manifest being replaced (H5 migration): a stored finding without
   * `rubricHashes` (written before H5) is stamped with the hashes it was analysed under before
   * that manifest is gone, so a later same-version rubric edit still makes it `stale-rubric`.
   */
  previousRubrics: readonly { id: string; version: number; hash: string }[] = [],
): MergeResult {
  const before = new Map(previous.map((f) => [f.id, f]));
  type Tag = 'added' | 'updated' | 'carried' | 'stale';
  const merged = new Map<string, { finding: AcceptedFinding; tag: Tag }>();
  for (const finding of incoming) {
    const old = before.get(finding.id);
    if (!old) {
      merged.set(finding.id, { finding, tag: 'added' });
      continue;
    }
    // H6: re-reported under other rubric text (same version, other hash, e.g. an edited
    // override): the earlier wording and host agreement were judged against rules that no longer
    // apply, so this run's finding replaces them instead of inheriting them. Each prior cited
    // hash is compared with the current packet's hash for that rubric version; unknown old
    // hashes (stored before H5, no manifest entry) count as unchanged: keep the merge.
    const oldHashes = old.rubricHashes ?? citedRubricHashes(old.rubricRefs, previousRubrics);
    if (citedRubricChanged(oldHashes, index.rubrics)) {
      merged.set(finding.id, { finding, tag: 'updated' });
      continue;
    }
    merged.set(finding.id, {
      tag: 'updated',
      finding: {
        ...old,
        validatedAt: finding.validatedAt,
        // Re-validated now: the rubric hashes of this run replace the old ones.
        ...(finding.rubricHashes ? { rubricHashes: finding.rubricHashes } : {}),
        state: 'current',
        runIds: union(old.runIds, finding.runIds).slice(-MAX_LIST_ENTRIES),
        hosts: union(old.hosts, finding.hosts).slice(0, MAX_HOSTS),
        reports: [...(old.reports ?? []), ...(finding.reports ?? [])].slice(-MAX_REPORTS),
      },
    });
  }
  for (const stored of previous) {
    if (merged.has(stored.id)) continue;
    const hashes = stored.rubricHashes ?? citedRubricHashes(stored.rubricRefs, previousRubrics);
    const old = hashes.length > 0 ? { ...stored, rubricHashes: hashes } : stored;
    const state = findingStateFor(old, index);
    merged.set(old.id, {
      finding: { ...old, state },
      tag: state === 'current' ? 'carried' : 'stale',
    });
  }
  // Eviction order: stale before current, then oldest validation, then id.
  const ranked = [...merged.values()].sort(
    (x, y) =>
      Number(x.finding.state === 'current') - Number(y.finding.state === 'current') ||
      compare(x.finding.validatedAt, y.finding.validatedAt) ||
      compare(x.finding.id, y.finding.id),
  );
  const wrapper = serializeAccepted([]).length;
  let bytes = wrapper;
  const sizes = ranked.map((r) => encoder.encode(JSON.stringify(r.finding)).length + 1);
  for (const size of sizes) bytes += size;
  let evicted = 0;
  while (
    evicted < ranked.length &&
    (ranked.length - evicted > MAX_LIST_ENTRIES || bytes > maxBytes)
  ) {
    bytes -= sizes[evicted] ?? 0;
    evicted++;
  }
  const kept = ranked.slice(evicted);
  const count = (tag: Tag) => kept.filter((r) => r.tag === tag).length;
  return {
    findings: kept.map((r) => r.finding).sort((a, b) => compare(a.id, b.id)),
    added: count('added'),
    updated: count('updated'),
    carriedForward: count('carried'),
    stale: count('stale'),
    evicted,
  };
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
  /**
   * H5: a file is covered by this run only when every layout block (full text, directives
   * excerpt or section; never a pair excerpt) sits in a read part. Packets written before H5
   * have no placements, so they grant no version-2 coverage: their files count as covered only
   * through `coveredBefore` (same rubrics, `COVERAGE_VERSION`, same content hash) and otherwise
   * need a new analysis.
   */
  const readNow = (e: (typeof index.inventory)[number]): boolean => {
    if (e.inclusion === 'omitted' || !e.layoutParts) return false;
    return (
      e.layoutParts.length > 0 && e.layoutParts.every((parts) => parts.some((n) => read.has(n)))
    );
  };
  // Coverage carries over only under the same rubrics (id, version and hash): a file analysed
  // under another rubric has not been analysed under this one.
  const rubricKey = (rs: readonly { id: string; version: number; hash: string }[]) =>
    rs
      .map((r) => `${r.id}@${r.version}#${r.hash}`)
      .sort()
      .join('\n');
  // Coverage computed by older rules (whole file on any part) is not trusted either.
  const sameRubrics =
    previous !== null &&
    previous.coverageVersion === COVERAGE_VERSION &&
    rubricKey(previous.rubrics) === rubricKey(index.rubrics);
  const coveredBefore = new Map(
    (sameRubrics ? previous.files : [])
      .filter((f) => f.covered === true)
      .map((f) => [f.path, f.contentHash]),
  );
  return {
    schemaVersion: ANALYSIS_SCHEMA_VERSION,
    toolVersion: input.toolVersion,
    analyzedAt: input.now,
    packetId: index.packetId,
    runIds: union(samePacket ? previous.runIds : [], [input.runId]).slice(-MAX_LIST_ENTRIES),
    rubrics: index.rubrics.map(({ id, version, hash }) => ({ id, version, hash })),
    configHash: input.configHash,
    coverageVersion: COVERAGE_VERSION,
    files: index.inventory
      .filter((e) => !e.flags.includes('secret-bearing'))
      .map((e) => ({
        path: e.path,
        contentHash: e.contentHash,
        inclusion: e.inclusion,
        covered: readNow(e) || coveredBefore.get(e.path) === e.contentHash,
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
  /** Rubric versions shipped now; when given, `stale-rubric` is recomputed instead of stored. */
  rubrics?: readonly RubricVersion[],
  /**
   * Rubrics of the last analysis (the manifest's); with `rubrics`, a rubric whose hash changed
   * at the same version also makes its findings `stale-rubric` (H5).
   */
  analysed?: readonly RubricVersion[],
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
    const rubricIsStale = rubrics
      ? rubricStale(finding, rubrics, analysed)
      : finding.state === 'stale-rubric';
    const state: FindingState = changed ? 'stale' : rubricIsStale ? 'stale-rubric' : 'current';
    out.push({ ...finding, citations, state });
  }
  return out;
}

const ROLE_ORDER = { a: 0, b: 1, context: 2 } as const;
/** Annotation edges built per request at most (a finding can give up to 15). */
export const MAX_ANNOTATION_EDGES = 5000;

/**
 * `annotation:<a>-><b>#finding-<id>` with both node ids URI-encoded, so an id containing `->`
 * or `#` cannot make two pairs collide.
 */
export function annotationEdgeId(a: string, b: string, findingId: string): string {
  return `annotation:${encodeURIComponent(a)}->${encodeURIComponent(b)}#finding-${findingId}`;
}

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
    if (edges.length >= MAX_ANNOTATION_EDGES) break;
    const cited = citedNodes(finding).filter((c) => present.has(c.nodeId));
    for (let i = 0; i < cited.length; i++) {
      for (let j = i + 1; j < cited.length; j++) {
        if (edges.length >= MAX_ANNOTATION_EDGES) break;
        const a = cited[i];
        const b = cited[j];
        if (!a || !b) continue;
        edges.push({
          id: annotationEdgeId(a.nodeId, b.nodeId, finding.id),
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
