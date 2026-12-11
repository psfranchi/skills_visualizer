// The graph as written to `.skills-visualizer/` for analysis: an allowlist of structural fields
// with every repo-derived string redacted. Raw frontmatter, descriptions, and other attributes
// never leave the scanner here. Diagnostic messages are dropped: they can quote repo text (globs,
// link targets, names) that no detector recognises as a secret. Pure: no node:* imports.
import { type AgentGraph, sha256Hex } from '../core';
import { redactText } from './redact-text';

export interface AnalysisGraph {
  schemaVersion: 1;
  generatedBy: { adapter: string; version: string };
  nodes: {
    id: string;
    kind: string;
    name: string;
    engine: string;
    path?: string;
    contentHash?: string;
  }[];
  edges: {
    id: string;
    source: string;
    target: string;
    relation: string;
    evidence: string;
    linkKind?: string;
  }[];
  diagnostics: {
    code: string;
    severity: string;
    path?: string;
    nodeId?: string;
    line?: number;
  }[];
}

function safe(value: string): string {
  return redactText(value).text.replace(/[\r\n]+/g, ' ');
}

/**
 * True when a node id or path looks like it carries a credential (redaction would change it):
 * the packet aliases such values, and `/api/status` leaves them out.
 */
export function isCredentialShaped(value: string): boolean {
  return safe(value) !== value;
}

/**
 * Stable, unique public names for node ids and paths. A value that redaction would change (it
 * looks like it carries a credential) gets `redacted:<hash>` / `redacted-path/<hash>`; every
 * other value is kept. Built once and shared by the analysis graph and the packet inventory, so
 * edges and inventory rows keep pointing at the same node.
 */
export interface Aliases {
  id(value: string): string;
  path(value: string): string;
}

export async function buildAliases(graph: AgentGraph): Promise<Aliases> {
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const n of graph.nodes) {
    ids.add(n.id);
    const path = n.source?.path ?? n.attributes.path;
    if (typeof path === 'string') paths.add(path);
  }
  for (const e of graph.edges) {
    ids.add(e.source);
    ids.add(e.target);
  }
  for (const d of graph.diagnostics) {
    if (d.nodeId !== undefined) ids.add(d.nodeId);
    if (d.path !== undefined) paths.add(d.path);
  }
  const build = async (values: Set<string>, prefix: string) => {
    const map = new Map<string, string>();
    const used = new Set<string>();
    for (const value of [...values].sort()) {
      if (safe(value) === value) {
        map.set(value, value);
        used.add(value);
      }
    }
    for (const value of [...values].sort()) {
      if (map.has(value)) continue;
      const digest = (await sha256Hex(new TextEncoder().encode(value))).slice(0, 16);
      let alias = `${prefix}${digest}`;
      for (let n = 2; used.has(alias); n++) alias = `${prefix}${digest}-${n}`;
      map.set(value, alias);
      used.add(alias);
    }
    return map;
  };
  const idMap = await build(ids, 'redacted:');
  const pathMap = await build(paths, 'redacted-path/');
  return {
    id: (value) => idMap.get(value) ?? (safe(value) === value ? value : 'redacted:unknown'),
    path: (value) =>
      pathMap.get(value) ?? (safe(value) === value ? value : 'redacted-path/unknown'),
  };
}

export function analysisGraph(graph: AgentGraph, aliases: Aliases): AnalysisGraph {
  const edgeId = (e: AgentGraph['edges'][number]) => {
    if (
      safe(e.id) === e.id &&
      aliases.id(e.source) === e.source &&
      aliases.id(e.target) === e.target
    ) {
      return e.id;
    }
    const ordinal = /#(\d+)$/.exec(e.id)?.[1] ?? '0';
    return `${e.relation}:${aliases.id(e.source)}->${aliases.id(e.target)}#${ordinal}`;
  };
  return {
    schemaVersion: 1,
    generatedBy: graph.generatedBy,
    nodes: graph.nodes.map((n) => {
      const path =
        n.source?.path ?? (typeof n.attributes.path === 'string' ? n.attributes.path : undefined);
      const engine = typeof n.attributes.engine === 'string' ? n.attributes.engine : 'shared';
      return {
        id: aliases.id(n.id),
        kind: n.kind,
        name: safe(n.name),
        engine: safe(engine),
        ...(path === undefined ? {} : { path: aliases.path(path) }),
        ...(n.source ? { contentHash: n.source.contentHash } : {}),
      };
    }),
    edges: graph.edges.map((e) => ({
      id: edgeId(e),
      source: aliases.id(e.source),
      target: aliases.id(e.target),
      relation: e.relation,
      evidence: e.evidence,
      ...(e.linkKind ? { linkKind: e.linkKind } : {}),
    })),
    diagnostics: graph.diagnostics.map((d) => ({
      code: safe(d.code),
      severity: d.severity,
      ...(d.path === undefined ? {} : { path: aliases.path(d.path) }),
      ...(d.nodeId === undefined ? {} : { nodeId: aliases.id(d.nodeId) }),
      ...(d.span ? { line: d.span.line } : {}),
    })),
  };
}
