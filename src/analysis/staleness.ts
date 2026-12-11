// Analysis status against the current scan (docs/host-ai-plan.md H4 `/api/status`, H5 `status`):
// files added / changed / removed since the manifest, rubric changes, unanalysed files, finding
// counts. Shared by `/api/status` and the `status` CLI. Pure: no node:* imports.
import { type AgentGraph, isSecretBearingPath } from '../core';
import { isCredentialShaped } from './analysis-graph';
import { rubricApplies } from './rubric';
import {
  type AcceptedFinding,
  ANALYSIS_SCHEMA_VERSION,
  MAX_LIST_ENTRIES,
  type Manifest,
  RUBRIC_CHANGES,
  type StatusResponse,
  type TriageEntry,
} from './schema';

/** Node kinds whose files an analysis packs (the H2 inventory's owning kinds). */
const ANALYSED_KINDS = new Set(['instruction', 'rule', 'agent', 'skill', 'mcp-config']);

/** How a user refreshes the analysis; the host model then reads the packet and submits again. */
export const RERUN_COMMANDS = [
  'skills-visualizer analyze prepare --changed-only',
  'skills-visualizer analyze submit .skills-visualizer/findings/inbox/<runId>.json',
] as const;

/** Paths never listed: secret-bearing files and paths the packet would alias as credential-like. */
function hidden(path: string): boolean {
  return isSecretBearingPath(path) || isCredentialShaped(path);
}

function capped(paths: string[]): string[] {
  return paths.sort().slice(0, MAX_LIST_ENTRIES);
}

/** A shipped rubric as `status` compares it (the packet's `RubricRef`). */
export interface ShippedRubric {
  id: string;
  /** Rubric client (`cross-client`, `claude`, …); decides whether it applies to this repo. */
  client: string;
  version: number;
  hash: string;
}

export type RubricChange = NonNullable<StatusResponse['rubricChanged']>[number];

/**
 * Rubrics that differ from the manifest's: a rubric the analysis used now has another version
 * (`version`), the same version with other bytes (`content`), or is no longer shipped
 * (`removed`); a shipped rubric that applies to this repo now was not used (`added`).
 */
export function rubricChanges(
  analysed: Manifest['rubrics'],
  shipped: readonly ShippedRubric[],
  engines: ReadonlySet<string>,
): RubricChange[] {
  const now = new Map(shipped.map((r) => [r.id, r]));
  const changes: RubricChange[] = [];
  for (const before of analysed) {
    const after = now.get(before.id);
    if (!after) changes.push({ id: before.id, change: 'removed', analysed: before.version });
    else if (after.version !== before.version || after.hash !== before.hash) {
      changes.push({
        id: before.id,
        change: after.version !== before.version ? 'version' : 'content',
        analysed: before.version,
        shipped: after.version,
      });
    }
  }
  const used = new Set(analysed.map((r) => r.id));
  for (const r of shipped) {
    if (!used.has(r.id) && rubricApplies(r.client, engines)) {
      changes.push({ id: r.id, change: 'added', shipped: r.version });
    }
  }
  const order = (c: RubricChange) => RUBRIC_CHANGES.indexOf(c.change);
  return changes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : order(a) - order(b)));
}

/**
 * `fresh` / `stale` / `never` for the current graph: files added, changed or removed since the
 * manifest (agent files only: the kinds an analysis packs; secret-bearing and credential-shaped
 * paths never listed), rubric changes (when `rubrics` is given), packed files no read part
 * covered (`unanalyzed`), and finding counts (`findings` must already carry their served
 * state, see `servedFindings`; dismissed comes from triage).
 *
 * Only the scanned repo is compared: `.skills-visualizer/` is an ignored directory, so writes
 * there (packets, findings, triage, reports) never make the analysis stale.
 */
export function analysisStatus(input: {
  manifest: Manifest | null;
  graph: AgentGraph;
  findings: readonly AcceptedFinding[];
  triage: readonly TriageEntry[];
  /** Rubrics shipped now; when absent (hosted modes), rubric changes are not reported. */
  rubrics?: readonly ShippedRubric[];
}): StatusResponse {
  const { manifest, graph, findings } = input;
  const dismissed = new Set(
    input.triage.filter((e) => e.state === 'dismissed').map((e) => e.findingId),
  );
  const findingCounts = {
    total: findings.length,
    stale: findings.filter((f) => f.state !== 'current').length,
    staleRubric: findings.filter((f) => f.state === 'stale-rubric').length,
    dismissed: findings.filter((f) => dismissed.has(f.id)).length,
  };
  const base = {
    schemaVersion: ANALYSIS_SCHEMA_VERSION,
    rerun: [...RERUN_COMMANDS],
    findings: findingCounts,
  };
  if (!manifest) {
    return {
      ...base,
      state: 'never',
      upToDate: false,
      runs: 0,
      added: [],
      changed: [],
      removed: [],
      unanalyzed: [],
      counts: { added: 0, changed: 0, removed: 0, unanalyzed: 0 },
      rubricChanged: [],
    };
  }
  const now = new Map<string, string>();
  /** Paths an analysis would pack as agent files (only these count as `added` / `unanalyzed`). */
  const agentFiles = new Set<string>();
  const engines = new Set<string>();
  for (const node of graph.nodes) {
    const engine = node.attributes.engine;
    if (typeof engine === 'string') engines.add(engine);
    const source = node.source;
    if (!source || hidden(source.path) || isCredentialShaped(node.id)) continue;
    if (!now.has(source.path)) now.set(source.path, source.contentHash);
    if (ANALYSED_KINDS.has(node.kind)) agentFiles.add(source.path);
  }
  const rows = manifest.files.filter((f) => !hidden(f.path));
  const before = new Map(rows.map((f) => [f.path, f.contentHash]));
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [path, hash] of now) {
    const old = before.get(path);
    if (old === undefined) {
      if (agentFiles.has(path)) added.push(path);
    } else if (old !== hash) changed.push(path);
  }
  for (const path of before.keys()) if (!now.has(path)) removed.push(path);
  // Packed (not omitted) at the hash still on disk, but in no part the host read. Changed and
  // removed files are already counted above; omitted ones (scripts, binary) cannot be analysed.
  const unanalyzed = rows
    .filter(
      (f) =>
        f.covered === false &&
        f.inclusion !== 'omitted' &&
        agentFiles.has(f.path) &&
        now.get(f.path) === f.contentHash,
    )
    .map((f) => f.path);
  const rubricChanged = input.rubrics
    ? rubricChanges(manifest.rubrics, input.rubrics, engines)
    : [];
  const stale =
    added.length + changed.length + removed.length + rubricChanged.length > 0 ||
    findingCounts.stale > 0;
  return {
    ...base,
    state: stale ? 'stale' : 'fresh',
    upToDate: !stale && unanalyzed.length === 0,
    analyzedAt: manifest.analyzedAt,
    packetId: manifest.packetId,
    runs: manifest.runIds.length,
    added: capped(added),
    changed: capped(changed),
    removed: capped(removed),
    unanalyzed: capped(unanalyzed),
    counts: {
      added: added.length,
      changed: changed.length,
      removed: removed.length,
      unanalyzed: unanalyzed.length,
    },
    rubricChanged,
  };
}

/** One line per fact, for the `status` CLI and the viewer banner. */
export function statusSummary(status: StatusResponse): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (status.state === 'never') return 'No analysis yet.';
  const files = status.counts.changed + status.counts.added + status.counts.removed;
  const parts: string[] = [];
  if (files > 0) parts.push(`${plural(files, 'file')} changed since analysis`);
  if (status.findings.stale > 0) parts.push(`${plural(status.findings.stale, 'finding')} stale`);
  const rubrics = status.rubricChanged?.length ?? 0;
  if (rubrics > 0) parts.push(`${plural(rubrics, 'rubric')} changed`);
  const unanalyzed = status.counts.unanalyzed ?? 0;
  if (unanalyzed > 0) parts.push(`${plural(unanalyzed, 'file')} not analysed yet`);
  return parts.length > 0 ? `${parts.join(', ')}.` : 'Analysis is up to date.';
}
