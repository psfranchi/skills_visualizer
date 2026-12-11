import type { AgentEdge, AgentGraph, LinkKind } from '../core';
import { classifyEdge } from './edge-labels';

/**
 * Link kinds that mean "the source makes the client load / apply the target". Inferred
 * backtick paths, generic references and AI annotations are guesses or commentary, never a
 * load relationship.
 */
export const LOAD_LINK_KINDS: ReadonlySet<LinkKind> = new Set([
  'markdown-link',
  'mention',
  'contains',
  'glob-apply',
  'applies-scope',
]);

export function isLoadEdge(edge: AgentEdge): boolean {
  if (edge.evidence !== 'explicit' && edge.evidence !== 'derived') return false;
  return LOAD_LINK_KINDS.has(classifyEdge(edge));
}

export interface InstructionPath {
  /** Selected node first, nearest instruction last (the inspector's reading order). */
  nodeIds: string[];
  /** Edge ids in the same order; each is traversed target → source (against its arrow). */
  edgeIds: string[];
}

/**
 * Path to the nearest instruction file that loads the selected node: BFS backwards over
 * visible, directed load edges (explicit / derived, load link kinds only). Null when the node
 * is an instruction itself or no instruction reaches it.
 */
export function instructionLoadPath(
  graph: Pick<AgentGraph, 'nodes' | 'edges'>,
  selectedId: string | null,
  visibleEdgeIds: ReadonlySet<string>,
): InstructionPath | null {
  if (selectedId === null) return null;
  const kinds = new Map(graph.nodes.map((n) => [n.id, n.kind]));
  if (!kinds.has(selectedId) || kinds.get(selectedId) === 'instruction') return null;
  const incoming = new Map<string, AgentEdge[]>();
  for (const edge of graph.edges) {
    if (!visibleEdgeIds.has(edge.id) || !isLoadEdge(edge) || edge.source === edge.target) continue;
    const list = incoming.get(edge.target) ?? [];
    list.push(edge);
    incoming.set(edge.target, list);
  }
  const via = new Map<string, AgentEdge | null>([[selectedId, null]]);
  const queue = [selectedId];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i] as string;
    for (const edge of incoming.get(current) ?? []) {
      if (via.has(edge.source)) continue;
      via.set(edge.source, edge);
      if (kinds.get(edge.source) === 'instruction') {
        const nodeIds: string[] = [];
        const edgeIds: string[] = [];
        let step: string | undefined = edge.source;
        while (step !== undefined) {
          nodeIds.push(step);
          const e = via.get(step);
          if (!e) break;
          edgeIds.push(e.id);
          step = e.target;
        }
        return { nodeIds: nodeIds.reverse(), edgeIds: edgeIds.reverse() };
      }
      queue.push(edge.source);
    }
  }
  return null;
}
