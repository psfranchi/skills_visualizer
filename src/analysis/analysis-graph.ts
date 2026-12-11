// The graph as written to `.skills-visualizer/` for analysis: an allowlist of structural fields
// with every repo-derived string redacted. Raw frontmatter, descriptions, and other attributes
// never leave the scanner here. Diagnostic messages are dropped: they can quote repo text (globs,
// link targets, names) that no detector recognises as a secret. Pure: no node:* imports.
import type { AgentGraph } from '../core';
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

export function analysisGraph(graph: AgentGraph): AnalysisGraph {
  return {
    schemaVersion: 1,
    generatedBy: graph.generatedBy,
    nodes: graph.nodes.map((n) => {
      const path =
        n.source?.path ?? (typeof n.attributes.path === 'string' ? n.attributes.path : undefined);
      const engine = typeof n.attributes.engine === 'string' ? n.attributes.engine : 'shared';
      return {
        id: safe(n.id),
        kind: n.kind,
        name: safe(n.name),
        engine: safe(engine),
        ...(path === undefined ? {} : { path: safe(path) }),
        ...(n.source ? { contentHash: n.source.contentHash } : {}),
      };
    }),
    edges: graph.edges.map((e) => ({
      id: safe(e.id),
      source: safe(e.source),
      target: safe(e.target),
      relation: e.relation,
      evidence: e.evidence,
      ...(e.linkKind ? { linkKind: e.linkKind } : {}),
    })),
    diagnostics: graph.diagnostics.map((d) => ({
      code: safe(d.code),
      severity: d.severity,
      ...(d.path === undefined ? {} : { path: safe(d.path) }),
      ...(d.nodeId === undefined ? {} : { nodeId: safe(d.nodeId) }),
      ...(d.span ? { line: d.span.line } : {}),
    })),
  };
}
