// Analysis status against the served scan (docs/host-ai-plan.md H4 minimal `/api/status`; H5
// extends this module with rubric changes, `unanalyzed` coverage and the `status` CLI).
// Pure: no node:* imports.
import { type AgentGraph, isSecretBearingPath } from '../core';
import { isCredentialShaped } from './analysis-graph';
import {
  type AcceptedFinding,
  ANALYSIS_SCHEMA_VERSION,
  MAX_LIST_ENTRIES,
  type Manifest,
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

/**
 * `fresh` / `stale` / `never` for the served graph: files added, changed or removed since the
 * manifest (agent files only: the kinds an analysis packs; secret-bearing paths never listed),
 * and finding counts (stale = state not `current`; dismissed from triage).
 */
export function analysisStatus(input: {
  manifest: Manifest | null;
  graph: AgentGraph;
  findings: readonly AcceptedFinding[];
  triage: readonly TriageEntry[];
}): StatusResponse {
  const { manifest, graph, findings } = input;
  const dismissed = new Set(
    input.triage.filter((e) => e.state === 'dismissed').map((e) => e.findingId),
  );
  const findingCounts = {
    total: findings.length,
    stale: findings.filter((f) => f.state !== 'current').length,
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
      runs: 0,
      added: [],
      changed: [],
      removed: [],
      counts: { added: 0, changed: 0, removed: 0 },
    };
  }
  const now = new Map<string, string>();
  /** Paths an analysis would pack as agent files (only these count as `added`). */
  const agentFiles = new Set<string>();
  for (const node of graph.nodes) {
    const source = node.source;
    if (!source || hidden(source.path) || isCredentialShaped(node.id)) continue;
    if (!now.has(source.path)) now.set(source.path, source.contentHash);
    if (ANALYSED_KINDS.has(node.kind)) agentFiles.add(source.path);
  }
  const before = new Map(
    manifest.files.filter((f) => !hidden(f.path)).map((f) => [f.path, f.contentHash]),
  );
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
  const stale = added.length + changed.length + removed.length > 0 || findingCounts.stale > 0;
  return {
    ...base,
    state: stale ? 'stale' : 'fresh',
    analyzedAt: manifest.analyzedAt,
    packetId: manifest.packetId,
    runs: manifest.runIds.length,
    added: capped(added),
    changed: capped(changed),
    removed: capped(removed),
    counts: { added: added.length, changed: changed.length, removed: removed.length },
  };
}
