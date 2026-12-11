import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { CLIENTS, type Client, type ContextMatrixResponse } from '../analysis/schema';
import {
  CELL_LABELS,
  cellText,
  divergent,
  divergentNames,
  filterMatrix,
  gridStep,
  loads,
  type MatrixSort,
  type MatrixSortKey,
  nextSort,
  sortMatrix,
} from './client-matrix';
import { CLIENT_LABELS, formatBytes } from './context-model';

interface ClientMatrixProps {
  matrix: ContextMatrixResponse | null;
  error: string | null;
  search: string;
  selectedId: string | null;
  onSelect(nodeId: string): void;
}

const COLUMNS: { key: MatrixSortKey; label: string; client?: Client }[] = [
  { key: 'path', label: 'File' },
  { key: 'kind', label: 'Kind' },
  { key: 'size', label: 'Size' },
  ...CLIENTS.map((c) => ({ key: c, label: CLIENT_LABELS[c], client: c })),
];

const KIND_TEXT: Record<string, string> = {
  instruction: 'instruction',
  import: '@import',
  override: 'override',
  rule: 'rule',
  skill: 'skill',
};

function cellId(row: number, col: number): string {
  return `matrix-cell-${row}-${col}`;
}

/**
 * Client matrix (UI3): rows = agent files, columns = Claude / Codex / Cursor, cells = how that
 * client loads the file over every stack directory. Sortable headers; the body is a grid with one
 * tab stop (arrows, Home / End, Ctrl+Home / End, Page Up / Down); Enter or a click selects the
 * file's node in every view.
 */
export function ClientMatrix({ matrix, error, search, selectedId, onSelect }: ClientMatrixProps) {
  const [sort, setSort] = useState<MatrixSort>({ key: 'path', dir: 'asc' });
  const [onlyDivergent, setOnlyDivergent] = useState(false);
  const [focus, setFocus] = useState({ row: 0, col: 0 });
  const tableRef = useRef<HTMLTableElement>(null);
  const focusOnUpdate = useRef(false);
  const rows = useMemo(
    () => (matrix ? sortMatrix(filterMatrix(matrix.rows, search, onlyDivergent), sort) : []),
    [matrix, search, onlyDivergent, sort],
  );
  const stats = useMemo(() => {
    const all = matrix?.rows ?? [];
    return {
      total: all.length,
      divergent: all.filter(divergent).length,
      divergentNames: divergentNames(all),
      everywhere: all.filter((r) => CLIENTS.every((c) => loads(r.cells[c]))).length,
      nowhere: all.filter((r) => CLIENTS.every((c) => !loads(r.cells[c]))).length,
    };
  }, [matrix]);

  // The selected node's row becomes the tab stop (linked views).
  useEffect(() => {
    const at = rows.findIndex((r) => r.nodeId !== undefined && r.nodeId === selectedId);
    if (at >= 0) setFocus((f) => (f.row === at ? f : { row: at, col: f.col }));
  }, [rows, selectedId]);
  const row = Math.min(focus.row, Math.max(0, rows.length - 1));

  useEffect(() => {
    if (!focusOnUpdate.current) return;
    focusOnUpdate.current = false;
    tableRef.current?.querySelector<HTMLElement>(`#${cellId(row, focus.col)}`)?.focus();
  });

  const onKeyDown = (event: KeyboardEvent<HTMLTableSectionElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const nodeId = rows[row]?.nodeId;
      if (nodeId) onSelect(nodeId);
      return;
    }
    const next = gridStep(
      { row, col: focus.col },
      event.key,
      { rows: rows.length, cols: COLUMNS.length },
      event.ctrlKey || event.metaKey,
    );
    if (!next) return;
    event.preventDefault();
    focusOnUpdate.current = true;
    setFocus(next);
  };

  if (error) {
    return (
      <section className="matrix-view" aria-label="Client matrix">
        <p className="error" role="alert">
          {error}
        </p>
      </section>
    );
  }
  if (!matrix) {
    return (
      <section className="matrix-view" aria-label="Client matrix">
        <p className="muted view-empty">Loading client matrix…</p>
      </section>
    );
  }

  return (
    <section className="matrix-view" aria-label="Client matrix">
      <header className="view-controls">
        <dl className="stat-row compact" aria-label="Matrix summary">
          <div className="stat">
            <dt>Agent files</dt>
            <dd>
              <strong className="stat-value">{stats.total}</strong>
            </dd>
          </div>
          <div
            className="stat"
            title="Files some clients load and others do not. Each client reads its own folder (.claude, .cursor, .agents), so same-named skill copies count once per file; “by name” merges the copies."
          >
            <dt>Clients disagree</dt>
            <dd>
              <strong className="stat-value">{stats.divergent}</strong>
              <span className="muted">files · {stats.divergentNames} by name</span>
            </dd>
          </div>
          <div className="stat">
            <dt>All three load</dt>
            <dd>
              <strong className="stat-value">{stats.everywhere}</strong>
            </dd>
          </div>
          <div className="stat">
            <dt>No client loads</dt>
            <dd>
              <strong className="stat-value">{stats.nowhere}</strong>
            </dd>
          </div>
        </dl>
        <label className="chip">
          <input
            type="checkbox"
            checked={onlyDivergent}
            onChange={(e) => setOnlyDivergent(e.target.checked)}
          />
          Only files the clients disagree on
        </label>
        <ul className="matrix-key" aria-label="Cell key">
          <li>
            <span className="cell-mark load-always verified" aria-hidden="true" /> always
          </li>
          <li>
            <span className="cell-mark load-conditional verified" aria-hidden="true" /> on trigger
          </li>
          <li>
            <span className="cell-mark load-excluded" aria-hidden="true" /> excluded
          </li>
          <li>
            <span className="cell-mark load-always unverified" aria-hidden="true" /> unverified (not
            stated in the docs)
          </li>
        </ul>
      </header>
      {matrix.truncated && (
        <p className="dir-note" role="status">
          Partial matrix: the repository has more agent files or stack directories than the viewer
          computes ({matrix.rows.length} files over {matrix.dirs.length} directories shown).
        </p>
      )}
      {search.trim() !== '' && (
        <p className="muted matrix-filter-note">
          Filtered by the search “{search.trim()}”: {rows.length} of {stats.total} files.
        </p>
      )}
      <div className="matrix-scroll">
        <table
          ref={tableRef}
          className="matrix"
          // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: WAI-ARIA grid pattern on a data table (roving cell focus).
          role="grid"
          aria-label="Client matrix"
          aria-rowcount={rows.length + 1}
        >
          <thead>
            <tr>
              {COLUMNS.map((col) => (
                <th
                  key={col.key}
                  scope="col"
                  className={`col-${col.key}${col.client ? ' col-client' : ''}`}
                  aria-sort={
                    sort.key === col.key
                      ? sort.dir === 'asc'
                        ? 'ascending'
                        : 'descending'
                      : 'none'
                  }
                >
                  <button type="button" onClick={() => setSort((s) => nextSort(s, col.key))}>
                    {col.client && (
                      <span className={`engine-swatch engine-${col.client}`} aria-hidden="true" />
                    )}
                    {col.label}
                    <span className="sort-mark" aria-hidden="true">
                      {sort.key === col.key ? (sort.dir === 'asc' ? '▲' : '▼') : ''}
                    </span>
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody onKeyDown={onKeyDown}>
            {rows.map((r, i) => {
              const selected = r.nodeId !== undefined && r.nodeId === selectedId;
              const cellProps = (col: number) => ({
                id: cellId(i, col),
                tabIndex: i === row && col === focus.col ? 0 : -1,
                onFocus: () => {
                  if (focus.row !== i || focus.col !== col) setFocus({ row: i, col });
                },
              });
              return (
                <tr
                  key={r.path}
                  aria-selected={selected}
                  className={`${selected ? 'selected' : ''}${divergent(r) ? ' divergent' : ''}${r.nodeId ? '' : ' no-node'}`}
                  onClick={() => r.nodeId && onSelect(r.nodeId)}
                >
                  <th scope="row" className="col-path" {...cellProps(0)} title={r.path}>
                    {r.path}
                  </th>
                  <td className="col-kind" {...cellProps(1)}>
                    {KIND_TEXT[r.kind] ?? r.kind}
                  </td>
                  <td className="col-size" {...cellProps(2)}>
                    {r.bytes === undefined ? '—' : formatBytes(r.bytes)}
                  </td>
                  {CLIENTS.map((c, j) => {
                    const cell = r.cells[c];
                    const text = cellText(CLIENT_LABELS[c], cell);
                    return (
                      <td
                        key={c}
                        className={`col-client load-${cell.load}${cell.verified ? ' verified' : ' unverified'}`}
                        {...cellProps(3 + j)}
                        aria-label={text}
                        title={text}
                      >
                        {cell.load === 'none' ? (
                          <span className="muted">{CELL_LABELS.none}</span>
                        ) : (
                          <>
                            <span
                              className={`cell-mark engine-${c} load-${cell.load} ${cell.verified ? 'verified' : 'unverified'}`}
                              aria-hidden="true"
                            />
                            <span className="cell-word">{CELL_LABELS[cell.load]}</span>
                            {cell.dirs > 1 && (
                              <span className="cell-dirs muted">{cell.dirs} dirs</span>
                            )}
                            {!cell.verified && <span className="unverified-tag">unverified</span>}
                          </>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
        {rows.length === 0 && <p className="muted view-empty">No agent files match.</p>}
      </div>
    </section>
  );
}
