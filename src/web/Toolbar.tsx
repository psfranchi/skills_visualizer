import { CLIENTS } from '../analysis/schema';
import { NODE_KINDS, type NodeKind, SEVERITIES, type Severity } from '../core';
import { CLIENT_LABELS } from './context-model';
import { ENGINE_FILTERS, ENGINE_LABELS, type EngineFilter, type Filters, type Lens } from './model';
import { nextThemePreference, THEME_LABELS, type ThemePreference } from './theme';
import { MAX_FIELD_CHARS, VIEW_LABELS, VIEWS, type View } from './url-state';

interface ToolbarProps {
  title: string;
  view: View;
  onView(view: View): void;
  filters: Filters;
  kindCounts: ReadonlyMap<NodeKind, number>;
  /** Inferred edges in the full graph (for the toggle label). */
  inferredEdgeCount: number;
  busy: boolean;
  onFilters(filters: Filters): void;
  onFit(): void;
  onResetLayout(): void;
  onRescan(): void;
  onOpenPalette(): void;
  /** Opens the export dialog (SVG, PNG, graph JSON). */
  onExport(): void;
  theme: ThemePreference;
  onCycleTheme(): void;
  /** AI annotation layer (H4): off by default. */
  annotations: boolean;
  onAnnotations(on: boolean): void;
  /** Stored findings (shown on the toggle), null while unknown. */
  findingCount: number | null;
  lens: Lens;
  onLens(lens: Lens): void;
  /** Open the lens client's context stack. */
  onLensStack(): void;
}

function toggle<T>(set: ReadonlySet<T>, value: T): Set<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

function setEngine(filters: Filters, engine: EngineFilter | 'all', on: boolean): Filters {
  if (engine === 'all') return { ...filters, engines: 'all' };
  const current =
    filters.engines === 'all' ? new Set<EngineFilter>(ENGINE_FILTERS) : new Set(filters.engines);
  if (on) current.add(engine);
  else current.delete(engine);
  if (current.size === ENGINE_FILTERS.length) return { ...filters, engines: 'all' };
  return { ...filters, engines: current };
}

export function Toolbar({
  title,
  view,
  onView,
  filters,
  kindCounts,
  inferredEdgeCount,
  busy,
  onFilters,
  onFit,
  onResetLayout,
  onRescan,
  onOpenPalette,
  onExport,
  theme,
  onCycleTheme,
  annotations,
  onAnnotations,
  findingCount,
  lens,
  onLens,
  onLensStack,
}: ToolbarProps) {
  const kinds = NODE_KINDS.filter((kind) => (kindCounts.get(kind) ?? 0) > 0);
  const engineOn = (engine: EngineFilter) =>
    filters.engines === 'all' || filters.engines.has(engine);
  return (
    <header className="toolbar">
      <h1 className="toolbar-title">{title}</h1>
      <div className="segmented view-switch" role="radiogroup" aria-label="View">
        {VIEWS.map((v) => (
          // biome-ignore lint/a11y/useSemanticElements: a segmented control of buttons, announced as radios.
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={v === view}
            className={v === view ? 'on' : undefined}
            onClick={() => onView(v)}
          >
            {VIEW_LABELS[v]}
          </button>
        ))}
      </div>
      <label className="chip ai-toggle" title="AI annotation (host model, unverified judgement)">
        <input
          type="checkbox"
          checked={annotations}
          onChange={(event) => onAnnotations(event.target.checked)}
        />
        <span className="ai-glyph" aria-hidden="true">
          AI
        </span>
        AI annotations
        {findingCount !== null && <span className="count">({findingCount})</span>}
      </label>
      <div className="segmented lens-switch" role="radiogroup" aria-label="Client lens">
        {/* biome-ignore lint/a11y/useSemanticElements: a segmented control of buttons, announced as radios. */}
        <button
          type="button"
          role="radio"
          aria-checked={lens === null}
          className={lens === null ? 'on' : undefined}
          onClick={() => onLens(null)}
          title="No client lens"
        >
          All clients
        </button>
        {CLIENTS.map((client) => (
          // biome-ignore lint/a11y/useSemanticElements: a segmented control of buttons, announced as radios.
          <button
            key={client}
            type="button"
            role="radio"
            aria-checked={lens === client}
            className={lens === client ? `on lens-${client}` : `lens-${client}`}
            onClick={() => onLens(client)}
            title={`Lens: dim what ${CLIENT_LABELS[client]} does not read; show its findings`}
          >
            <span className={`engine-swatch engine-${client}`} aria-hidden="true" />
            {CLIENT_LABELS[client]}
          </button>
        ))}
      </div>
      {lens !== null && view !== 'context' && (
        <button type="button" className="link small lens-stack-link" onClick={onLensStack}>
          {CLIENT_LABELS[lens]} context stack →
        </button>
      )}
      <input
        type="search"
        className="toolbar-search"
        placeholder="Search nodes…"
        aria-label="Search nodes"
        value={filters.search}
        maxLength={MAX_FIELD_CHARS}
        onChange={(event) => onFilters({ ...filters, search: event.target.value })}
      />
      {view === 'graph' && (
        <>
          <fieldset className="toolbar-group">
            <legend>Engine</legend>
            <label className="chip engine-all">
              <input
                type="checkbox"
                checked={filters.engines === 'all'}
                onChange={() => onFilters({ ...filters, engines: 'all' })}
              />
              All
            </label>
            {ENGINE_FILTERS.map((engine) => (
              <label key={engine} className={`chip engine-${engine}`}>
                <span className={`engine-swatch engine-${engine}`} aria-hidden="true" />
                <input
                  type="checkbox"
                  checked={engineOn(engine)}
                  onChange={(event) => onFilters(setEngine(filters, engine, event.target.checked))}
                />
                {ENGINE_LABELS[engine]}
              </label>
            ))}
          </fieldset>
          <fieldset className="toolbar-group">
            <legend>Kinds</legend>
            {kinds.map((kind) => (
              <label key={kind} className={`chip kind-${kind}`}>
                <input
                  type="checkbox"
                  checked={filters.kinds.has(kind)}
                  onChange={() => onFilters({ ...filters, kinds: toggle(filters.kinds, kind) })}
                />
                {kind} <span className="count">{kindCounts.get(kind)}</span>
              </label>
            ))}
          </fieldset>
          <fieldset className="toolbar-group">
            <legend>Diagnostics</legend>
            {SEVERITIES.map((severity: Severity) => (
              <label key={severity} className={`chip severity-${severity}`}>
                <input
                  type="checkbox"
                  checked={filters.severities.has(severity)}
                  onChange={() =>
                    onFilters({ ...filters, severities: toggle(filters.severities, severity) })
                  }
                />
                {severity}
              </label>
            ))}
          </fieldset>
          <label className="chip">
            <input
              type="checkbox"
              checked={filters.showInferred}
              onChange={(event) => onFilters({ ...filters, showInferred: event.target.checked })}
            />
            Show inferred edges <span className="count">({inferredEdgeCount})</span>
          </label>
          <label className="chip">
            <input
              type="checkbox"
              checked={filters.focusSelection}
              onChange={(event) => onFilters({ ...filters, focusSelection: event.target.checked })}
            />
            Focus selection
          </label>
        </>
      )}
      <div className="toolbar-actions">
        <button
          type="button"
          className="palette-button"
          onClick={onOpenPalette}
          title="Command palette (/ or Ctrl-K)"
          aria-keyshortcuts="/ Control+K Meta+K"
        >
          Commands <kbd>/</kbd>
        </button>
        {view === 'graph' && (
          <>
            <button type="button" onClick={onFit}>
              Fit
            </button>
            <button type="button" onClick={onResetLayout}>
              Reset layout
            </button>
            <button type="button" onClick={onExport}>
              Export
            </button>
          </>
        )}
        <button type="button" onClick={onRescan} disabled={busy}>
          {busy ? 'Scanning…' : 'Rescan'}
        </button>
        <button
          type="button"
          className="theme-toggle"
          onClick={onCycleTheme}
          title={`${THEME_LABELS[theme]} (click for ${THEME_LABELS[nextThemePreference(theme)].toLowerCase()})`}
        >
          {THEME_LABELS[theme]}
        </button>
      </div>
    </header>
  );
}
