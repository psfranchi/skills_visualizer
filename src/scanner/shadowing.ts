import { type GraphDiagnostic, type GraphFragment, ROOT_DIR } from '../core';
import { ENGINE_FILTERS, ENGINE_LABELS, enginesLoadingRoot, ROOT_PRECEDENCE } from './engine';

type Named = { id: string; root: string; path: string; engine: string };

function collect(
  fragments: readonly GraphFragment[],
  kind: 'agent' | 'skill',
): Map<string, Named[]> {
  const byName = new Map<string, Named[]>();
  for (const node of fragments.flatMap((f) => f.nodes)) {
    if (node.kind !== kind || node.attributes.scope !== ROOT_DIR) continue;
    const entry: Named = {
      id: node.id,
      root: String(node.attributes.root ?? ''),
      path: String(node.attributes.path ?? ''),
      engine: String(node.attributes.engine ?? 'shared'),
    };
    byName.set(node.name, [...(byName.get(node.name) ?? []), entry]);
  }
  return byName;
}

function rank(items: readonly Named[]): Named[] {
  const order = (root: string) => ROOT_PRECEDENCE.indexOf(root as (typeof ROOT_PRECEDENCE)[number]);
  return [...items].sort((a, b) => order(a.root) - order(b.root) || (a.path < b.path ? -1 : 1));
}

function shadowDiagnostics(
  byName: Map<string, Named[]>,
  kind: 'agent' | 'skill',
  code: string,
): GraphDiagnostic[] {
  const diagnostics: GraphDiagnostic[] = [];
  for (const [name, items] of byName) {
    if (items.length < 2) continue;
    // Only a collision when one engine actually loads both definitions.
    const lost = new Map<string, { loser: Named; winner: Named; engines: string[] }>();
    for (const engine of ENGINE_FILTERS) {
      const loaded = items.filter((item) => enginesLoadingRoot(item.root).includes(engine));
      const [winner, ...losers] = rank(loaded);
      if (!winner) continue;
      for (const loser of losers) {
        const key = `${loser.id}\0${winner.id}`;
        const entry = lost.get(key) ?? { loser, winner, engines: [] };
        entry.engines.push(ENGINE_LABELS[engine]);
        lost.set(key, entry);
      }
    }
    for (const { loser, winner, engines } of lost.values()) {
      diagnostics.push({
        code,
        message: `${kind === 'agent' ? 'Agent' : 'Skill'} "${name}" (${loser.engine}) is shadowed by ${winner.id} (${winner.engine}; ${winner.root || 'unknown'} wins name conflicts in ${engines.join(', ')}).`,
        severity: 'warning',
        path: loser.path,
        nodeId: loser.id,
      });
    }
  }
  return diagnostics;
}

/** Name collisions for agents and skills between roots that the same engine loads. */
export function nameShadowing(fragments: readonly GraphFragment[]): GraphDiagnostic[] {
  return [
    ...shadowDiagnostics(collect(fragments, 'agent'), 'agent', 'agent-shadowed'),
    ...shadowDiagnostics(collect(fragments, 'skill'), 'skill', 'skill-shadowed'),
  ];
}
