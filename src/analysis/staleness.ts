// Analysis status against the current scan (docs/host-ai-plan.md H4 `/api/status`, H5 `status`):
// files added / changed / removed since the manifest, rubric changes, unanalysed files, finding
// counts. Shared by `/api/status` and the `status` CLI. Pure: no node:* imports.
import { type AgentGraph, isSecretBearingPath } from '../core';
import { isCredentialShaped } from './analysis-graph';
import { inventoryNodes, isPackableOwner, wouldPack } from './packet';
import { rubricApplies, rubricClients } from './rubric';
import {
  type AcceptedFinding,
  ANALYSIS_SCHEMA_VERSION,
  COVERAGE_VERSION,
  MAX_LIST_ENTRIES,
  MAX_RUBRIC_CHANGES,
  type Manifest,
  RUBRIC_CHANGES,
  RUBRIC_ID,
  type StatusResponse,
  type TriageEntry,
} from './schema';
import { toDisplayText } from './text-safety';

export { statusSummary } from './status-text';

/** How a user refreshes the analysis; the host model then reads the packet and submits again. */
export const RERUN_COMMANDS = [
  'skills-visualizer analyze prepare --changed-only',
  'skills-visualizer analyze submit .skills-visualizer/findings/inbox/<runId>.json',
] as const;

/**
 * Paths never listed: secret-bearing files and paths the packet would alias as credential-like,
 * checked on the stored form and on the displayed form (invisible characters removed), so a
 * credential split by zero-width characters is caught too.
 */
function hidden(path: string): boolean {
  const shown = toDisplayText(path);
  return (
    isSecretBearingPath(path) ||
    isCredentialShaped(path) ||
    isSecretBearingPath(shown) ||
    isCredentialShaped(shown)
  );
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
  changes.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : order(a) - order(b)));
  // A restored or hand-edited manifest can hold any id: serve only the shipped id grammar.
  let n = 0;
  return changes.map((c) =>
    RUBRIC_ID.test(c.id) && !isCredentialShaped(c.id) ? c : { ...c, id: `redacted-rubric-${++n}` },
  );
}

/**
 * `fresh` / `stale` / `never` for the current graph against the **latest** analysis: files added,
 * changed or removed since the manifest (`added` only for files `analyze prepare` would pack;
 * secret-bearing and credential-shaped paths never listed), rubric changes (when `rubrics` is
 * given), packed files no read part covered (`unanalyzed`). Finding counts (`findings` must
 * already carry their served state, see `servedFindings`) are reported but do not decide the
 * state: a finding from an earlier analysis that cites an old file version stays `stale` in the
 * store after a complete re-analysis, and must not keep the repo stale forever.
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
  /** The stored results exist but cannot be read: state `unreadable` (H5). */
  unreadable?: boolean;
  /** New files `analyze prepare` would omit (see `unpackedNewFiles`); never listed as `added`. */
  unpacked?: ReadonlySet<string>;
  /** H6: the source's listed paths, so a Codex `AGENTS.override.md` makes the codex rubric apply. */
  paths?: readonly string[];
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
      state: input.unreadable ? 'unreadable' : 'never',
      upToDate: false,
      runs: 0,
      added: [],
      changed: [],
      removed: [],
      unanalyzed: [],
      counts: { added: 0, changed: 0, removed: 0, unanalyzed: 0, rubricChanged: 0 },
      rubricChanged: [],
    };
  }
  const now = new Map<string, string>();
  const engines = rubricClients(
    graph.nodes.map((n) => ({ engine: n.attributes.engine, path: n.source?.path })),
    input.paths ?? [],
  );
  for (const node of graph.nodes) {
    const source = node.source;
    if (!source || hidden(source.path) || isCredentialShaped(node.id)) continue;
    if (!now.has(source.path)) now.set(source.path, source.contentHash);
  }
  /** Paths `analyze prepare` would pack (same owner and eligibility rules as the inventory). */
  const packable = new Set(
    inventoryNodes(graph)
      .filter(({ node, path }) => isPackableOwner(node, path))
      .map(({ path }) => path as string),
  );
  const rows = manifest.files.filter((f) => !hidden(f.path));
  const before = new Map(rows.map((f) => [f.path, f.contentHash]));
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [path, hash] of now) {
    const old = before.get(path);
    if (old === undefined) {
      if (packable.has(path) && !input.unpacked?.has(path)) added.push(path);
    } else if (old !== hash) changed.push(path);
  }
  for (const path of before.keys()) if (!now.has(path)) removed.push(path);
  // Packed (not omitted) at the hash still on disk, but not covered by the parts the host read.
  // Changed and removed files are already counted above.
  const unanalyzed = rows
    .filter(
      (f) =>
        // Coverage from before H5 rules is not trusted (`coverageVersion`).
        (f.covered !== true || manifest.coverageVersion !== COVERAGE_VERSION) &&
        f.inclusion !== 'omitted' &&
        now.get(f.path) === f.contentHash,
    )
    .map((f) => f.path);
  const rubricChanged = input.rubrics
    ? rubricChanges(manifest.rubrics, input.rubrics, engines)
    : [];
  const stale = added.length + changed.length + removed.length + rubricChanged.length > 0;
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
      rubricChanged: rubricChanged.length,
    },
    rubricChanged: rubricChanged.slice(0, MAX_RUBRIC_CHANGES),
  };
}

/**
 * Files not in the manifest that `analyze prepare` would still omit (prose-only linked Markdown,
 * binary or unreadable files), so `status` does not call them `added`. Reads only those new
 * files (at most `MAX_LIST_ENTRIES`), never hidden paths.
 */
export async function unpackedNewFiles(
  graph: AgentGraph,
  manifest: Manifest | null,
  read: (path: string) => Promise<Uint8Array | null>,
): Promise<Set<string>> {
  const unpacked = new Set<string>();
  if (!manifest) return unpacked;
  const known = new Set(manifest.files.map((f) => f.path));
  let reads = 0;
  for (const { node, path } of inventoryNodes(graph)) {
    if (known.has(path) || hidden(path) || !isPackableOwner(node, path)) continue;
    if (++reads > MAX_LIST_ENTRIES) break;
    const bytes = await read(path);
    if (!bytes || !wouldPack(node, path, bytes)) unpacked.add(path);
  }
  return unpacked;
}
