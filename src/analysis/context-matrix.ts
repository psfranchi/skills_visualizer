// Client matrix (UI3): which client loads which agent file, aggregated over every directory whose
// stack can differ (`contextDirs`). Pure: graph + `FileSource` only. Built from the same
// `effectiveContext` stacks as `GET /api/context`, so the matrix never states more than a stack.
import { type AgentNode, isSecretBearingPath, type RepoPath } from '../core';
import {
  type ContextInputs,
  contextDirs,
  effectiveContext,
  MAX_STACK_DIRS,
  stackOrderVerified,
} from './context-stack';
import {
  ANALYSIS_SCHEMA_VERSION,
  CLIENTS,
  type Client,
  type ContextLayer,
  type ContextLayerKind,
  type ContextMatrixCell,
  type ContextMatrixResponse,
  ContextMatrixResponseSchema,
  type ContextMatrixRow,
  MAX_LIST_ENTRIES,
} from './schema';

/** Load strength: a stronger load wins when a file appears in several stacks. */
const RANK = { none: 0, excluded: 1, conditional: 2, always: 3 } as const;

/** Graph node kinds that can be context layers; unloaded ones still get a (`none`) row. */
const LAYER_NODE_KINDS: Partial<Record<AgentNode['kind'], ContextLayerKind>> = {
  instruction: 'instruction',
  rule: 'rule',
  skill: 'skill',
};

function emptyCell(): ContextMatrixCell {
  return { load: 'none', verified: false, dirs: 0 };
}

interface Draft {
  path: string;
  nodeId?: string;
  kind: ContextLayerKind;
  bytes?: number;
  cells: Record<Client, ContextMatrixCell>;
}

/**
 * Folds one layer seen in one directory's stack into the file's cell for that client. The
 * strongest load wins; `verified` holds only when **every** directory at that load is documented
 * (a partly documented load reads as unverified), and `dirs` counts directories at that load.
 */
export function foldLayer(cell: ContextMatrixCell, layer: ContextLayer): ContextMatrixCell {
  const rank = RANK[layer.load];
  const current = RANK[cell.load];
  if (rank > current) {
    return {
      load: layer.load,
      verified: layer.verified,
      dirs: 1,
      ...(!layer.verified && layer.note ? { note: layer.note } : {}),
    };
  }
  if (rank < current) return cell;
  const note = cell.note ?? (!layer.verified ? layer.note : undefined);
  return {
    load: cell.load,
    verified: cell.verified && layer.verified,
    dirs: cell.dirs + 1,
    ...(note ? { note } : {}),
  };
}

/** Listed size, else the read length (cached by the inputs); never for secret-bearing paths. */
async function sizeOf(inputs: ContextInputs, path: RepoPath): Promise<number | undefined> {
  if (isSecretBearingPath(path) || !inputs.exists(path)) return undefined;
  const listed = await inputs.size(path);
  if (listed !== null) return listed;
  const bytes = await inputs.read(path);
  return bytes ? bytes.length : undefined;
}

/**
 * Per agent file and client: the strongest load over all stack directories, whether it is
 * documented, and in how many directories it loads. Rows are sorted by path; files the graph
 * knows as instructions, rules or skills that no client loads are kept (all `none`).
 */
export async function contextMatrix(inputs: ContextInputs): Promise<ContextMatrixResponse> {
  const dirs = contextDirs(inputs);
  const rows = new Map<string, Draft>();
  const draft = (path: string, kind: ContextLayerKind, nodeId?: string): Draft => {
    let row = rows.get(path);
    if (!row) {
      row = {
        path,
        kind,
        ...(nodeId ? { nodeId } : {}),
        cells: { claude: emptyCell(), codex: emptyCell(), cursor: emptyCell() },
      };
      rows.set(path, row);
    }
    if (!row.nodeId && nodeId) row.nodeId = nodeId;
    return row;
  };
  for (const dir of dirs) {
    for (const client of CLIENTS) {
      const { layers } = await effectiveContext(inputs, { client, dir });
      for (const layer of layers) {
        const row = draft(layer.path, layer.kind, layer.nodeId);
        // An import of a file that is an instruction elsewhere keeps the stronger kind.
        if (row.kind === 'import' && layer.kind !== 'import') row.kind = layer.kind;
        row.cells[client] = foldLayer(row.cells[client], layer);
        if (layer.bytes !== undefined && row.bytes === undefined) row.bytes = layer.bytes;
      }
    }
  }
  for (const node of inputs.graph.nodes) {
    const kind = LAYER_NODE_KINDS[node.kind];
    const path = node.source?.path;
    if (!kind || !path || isSecretBearingPath(path)) continue;
    if (!rows.has(path)) draft(path, kind, node.id);
  }
  const all = [...rows.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const sorted = all.slice(0, MAX_LIST_ENTRIES);
  const truncated = all.length > sorted.length || dirs.length >= MAX_STACK_DIRS;
  const out: ContextMatrixRow[] = [];
  for (const row of sorted) {
    const bytes = row.bytes ?? (await sizeOf(inputs, row.path as RepoPath));
    out.push({ ...row, ...(bytes === undefined ? {} : { bytes }) });
  }
  return ContextMatrixResponseSchema.parse({
    schemaVersion: ANALYSIS_SCHEMA_VERSION,
    dirs,
    rows: out,
    orderVerified: {
      claude: stackOrderVerified('claude'),
      codex: stackOrderVerified('codex'),
      cursor: stackOrderVerified('cursor'),
    },
    truncated,
  } satisfies ContextMatrixResponse);
}
