// View model of the client matrix (UI3) and of the multi-client engine rings: which client
// loads which agent file. Pure, unit-tested; the data is `GET /api/context/matrix`.
import {
  CLIENTS,
  type Client,
  type ContextMatrixCell,
  type ContextMatrixRow,
} from '../analysis/schema';

export type MatrixSortKey = 'path' | 'kind' | 'size' | 'divergence' | Client;
export type SortDirection = 'asc' | 'desc';

export interface MatrixSort {
  key: MatrixSortKey;
  dir: SortDirection;
}

/** What a cell shows: the load word, or `none`, and whether the fact is documented. */
export type CellState = 'always' | 'conditional' | 'excluded' | 'none';

export const CELL_LABELS: Record<CellState, string> = {
  always: 'always',
  conditional: 'on trigger',
  excluded: 'excluded',
  none: '—',
};

/** Ordering of cells (strongest first when sorting descending): load, then verified. */
export function cellRank(cell: ContextMatrixCell): number {
  const load = { none: 0, excluded: 1, conditional: 2, always: 3 }[cell.load];
  return load * 2 + (cell.load !== 'none' && cell.verified ? 1 : 0);
}

/** Whether the file loads in that client at all (always or on a trigger). */
export function loads(cell: ContextMatrixCell): boolean {
  return cell.load === 'always' || cell.load === 'conditional';
}

/** Number of distinct cell states across the clients (1 = every client agrees). */
export function divergence(row: ContextMatrixRow): number {
  return new Set(CLIENTS.map((c) => `${row.cells[c].load}:${row.cells[c].verified}`)).size;
}

/** Whether clients disagree on loading the file (one loads it, another does not). */
export function divergent(row: ContextMatrixRow): boolean {
  const states = CLIENTS.map((c) => loads(row.cells[c]));
  return states.some(Boolean) && !states.every(Boolean);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Sorted copy. Ties fall back to the path (always ascending), so the order is stable whatever
 * the direction.
 */
export function sortMatrix(
  rows: readonly ContextMatrixRow[],
  sort: MatrixSort,
): ContextMatrixRow[] {
  const sign = sort.dir === 'asc' ? 1 : -1;
  const primary = (a: ContextMatrixRow, b: ContextMatrixRow): number => {
    switch (sort.key) {
      case 'path':
        return compareText(a.path, b.path);
      case 'kind':
        return compareText(a.kind, b.kind);
      case 'size':
        return (a.bytes ?? -1) - (b.bytes ?? -1);
      case 'divergence':
        return Number(divergent(a)) - Number(divergent(b)) || divergence(a) - divergence(b);
      default:
        return cellRank(a.cells[sort.key]) - cellRank(b.cells[sort.key]);
    }
  };
  return [...rows].sort(
    (a, b) => sign * primary(a, b) || (sort.key === 'path' ? 0 : compareText(a.path, b.path)),
  );
}

/** Next sort when a column header is activated: same key flips, a new key starts descending (asc for text). */
export function nextSort(current: MatrixSort, key: MatrixSortKey): MatrixSort {
  if (current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' };
  return { key, dir: key === 'path' || key === 'kind' ? 'asc' : 'desc' };
}

/**
 * Name a file is known by across tool folders: a skill's folder name (`skill:add-test`, so the
 * `.claude`, `.cursor` and `.agents` copies group together), else its path.
 */
export function fileIdentity(row: Pick<ContextMatrixRow, 'kind' | 'path'>): string {
  if (row.kind === 'skill') {
    const parts = row.path.split('/');
    return `skill:${parts[parts.length - 2] ?? row.path}`;
  }
  return row.path;
}

/**
 * Names (see {@link fileIdentity}) whose copies, taken together, are loaded by some clients but
 * not others: the disagreement that remains once same-named copies per client are merged.
 */
export function divergentNames(rows: readonly ContextMatrixRow[]): number {
  const byName = new Map<string, Set<Client>>();
  const names = new Set<string>();
  for (const row of rows) {
    const name = fileIdentity(row);
    names.add(name);
    const clients = byName.get(name) ?? new Set<Client>();
    for (const c of CLIENTS) if (loads(row.cells[c])) clients.add(c);
    byName.set(name, clients);
  }
  let count = 0;
  for (const name of names) {
    const size = byName.get(name)?.size ?? 0;
    if (size > 0 && size < CLIENTS.length) count++;
  }
  return count;
}

/** Matrix rows matching a search text (path, case-insensitive). */
export function filterMatrix(
  rows: readonly ContextMatrixRow[],
  search: string,
  onlyDivergent: boolean,
): ContextMatrixRow[] {
  const q = search.trim().toLowerCase();
  return rows.filter(
    (r) => (q === '' || r.path.toLowerCase().includes(q)) && (!onlyDivergent || divergent(r)),
  );
}

/** Accessible text of a cell, e.g. `Claude: always, unverified (note)`. */
export function cellText(clientLabel: string, cell: ContextMatrixCell): string {
  if (cell.load === 'none') return `${clientLabel}: not loaded`;
  const parts = [`${clientLabel}: ${CELL_LABELS[cell.load]}`];
  if (!cell.verified) parts.push('unverified');
  const where = cell.dirs === 1 ? 'in 1 directory' : `in ${cell.dirs} directories`;
  if (cell.load !== 'excluded') parts.push(where);
  return parts.join(', ') + (cell.note ? `. ${cell.note}` : '');
}

/** Roving focus inside the grid: next [row, col] for a navigation key, or null for other keys. */
export function gridStep(
  at: { row: number; col: number },
  key: string,
  size: { rows: number; cols: number },
  ctrl = false,
): { row: number; col: number } | null {
  if (size.rows === 0 || size.cols === 0) return null;
  const clampRow = (r: number) => Math.min(size.rows - 1, Math.max(0, r));
  const clampCol = (c: number) => Math.min(size.cols - 1, Math.max(0, c));
  switch (key) {
    case 'ArrowDown':
      return { row: clampRow(at.row + 1), col: at.col };
    case 'ArrowUp':
      return { row: clampRow(at.row - 1), col: at.col };
    case 'ArrowRight':
      return { row: at.row, col: clampCol(at.col + 1) };
    case 'ArrowLeft':
      return { row: at.row, col: clampCol(at.col - 1) };
    case 'Home':
      return ctrl ? { row: 0, col: 0 } : { row: at.row, col: 0 };
    case 'End':
      return ctrl
        ? { row: size.rows - 1, col: size.cols - 1 }
        : { row: at.row, col: size.cols - 1 };
    case 'PageDown':
      return { row: clampRow(at.row + 10), col: at.col };
    case 'PageUp':
      return { row: clampRow(at.row - 10), col: at.col };
    default:
      return null;
  }
}

// --- Multi-client engine rings ----------------------------------------------------------

export type RingState = 'verified' | 'unverified' | 'excluded' | 'none';

export interface RingSegment {
  client: Client;
  state: RingState;
  /** Load in that client (`none` when it does not load the file). */
  load: CellState;
}

/**
 * Ring segments per node id: one fixed slot per client (Claude, Codex, Cursor), so a slot's
 * position names the client as well as its colour. Nodes some client loads or excludes get
 * segments (excluded = on disk but replaced, empty or over a cap); the rest keep the single
 * adapter-engine ring.
 */
export function ringSegments(rows: readonly ContextMatrixRow[]): Map<string, RingSegment[]> {
  const out = new Map<string, RingSegment[]>();
  for (const row of rows) {
    if (!row.nodeId) continue;
    const segments = CLIENTS.map((client): RingSegment => {
      const cell = row.cells[client];
      return {
        client,
        load: cell.load,
        state:
          cell.load === 'excluded'
            ? 'excluded'
            : !loads(cell)
              ? 'none'
              : cell.verified
                ? 'verified'
                : 'unverified',
      };
    });
    if (segments.some((s) => s.state !== 'none')) out.set(row.nodeId, segments);
  }
  return out;
}

/** Gap between ring slots, in px along the ring. */
export const RING_GAP_PX = 1.6;

/** SVG arc of slot `i` of `n` around (cx, cy), starting at 12 o'clock, clockwise. */
export function ringArc(cx: number, cy: number, r: number, i: number, n: number): string {
  const gap = Math.min(RING_GAP_PX / r, (Math.PI * 2) / n / 3);
  const span = (Math.PI * 2) / n;
  const a0 = -Math.PI / 2 + i * span + gap / 2;
  const a1 = a0 + span - gap;
  const p = (a: number) => `${round(cx + r * Math.cos(a))},${round(cy + r * Math.sin(a))}`;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${p(a0)} A${round(r)},${round(r)} 0 ${large} 1 ${p(a1)}`;
}

function round(v: number): number {
  return Math.round(v * 100) / 100;
}

/** "Loaded by" line for titles and hover cards, e.g. `Claude (always), Codex (on trigger, unverified)`. */
export function loadedByText(
  segments: readonly RingSegment[] | undefined,
  labels: Record<Client, string>,
): string | null {
  if (!segments) return null;
  const parts = segments
    .filter((s) => s.state !== 'none')
    .map(
      (s) =>
        `${labels[s.client]} (${CELL_LABELS[s.load]}${s.state === 'unverified' ? ', unverified' : ''})`,
    );
  return parts.length > 0 ? parts.join(', ') : null;
}
