import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { type AcceptedFinding, FINDING_KINDS, type TriageEntry } from '../analysis/schema';
import { toDisplayText } from '../analysis/text-safety';
import { SEVERITIES } from '../core';
import { CLIENT_LABELS } from './context-model';
import {
  type FindingFilters,
  type FindingSort,
  type FindingSortKey,
  hostsAgree,
  nextFindingSort,
  sortFindings,
  stepSelection,
} from './model';
import { SEVERITY_GLYPH } from './theme';

interface FindingsPanelProps {
  /** Findings after filters and lens. */
  findings: readonly AcceptedFinding[];
  /** All served findings (for the "N of M" count). */
  total: number;
  triage: ReadonlyMap<string, TriageEntry>;
  selectedId: string | null;
  filters: FindingFilters;
  onFilters(filters: FindingFilters): void;
  onSelect(findingId: string): void;
  /** Lens client name, when a lens filters the list. */
  lensLabel: string | null;
  error: string | null;
}

const NAV_KEYS = new Set(['ArrowDown', 'ArrowUp', 'Home', 'End']);
const SORT_LABELS: Record<FindingSortKey, string> = {
  severity: 'Severity',
  kind: 'Kind',
  client: 'Client',
  stale: 'Stale',
  hosts: 'Hosts',
};
export const KIND_LABELS: Record<AcceptedFinding['kind'], string> = {
  conflict: 'conflict',
  contradiction: 'contradiction',
  duplicate: 'duplicate',
  'activation-ambiguity': 'activation ambiguity',
  'client-divergence': 'client divergence',
  'unclear-activation': 'unclear activation',
  'dangling-intent': 'dangling intent',
};

function optionId(id: string): string {
  return `finding-option-${id}`;
}

function toggle<T>(set: ReadonlySet<T>, value: T): Set<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

/**
 * AI findings list (H4): sortable, filterable, a keyboard listbox like the node list (arrows,
 * Home / End). Every finding string is plain text (`toDisplayText`, React text children).
 */
export function FindingsPanel(props: FindingsPanelProps) {
  const { findings, filters, onFilters, selectedId, triage } = props;
  const [sort, setSort] = useState<FindingSort>({ key: 'severity', dir: 'desc' });
  const sorted = useMemo(() => sortFindings(findings, sort), [findings, sort]);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!selectedId) return;
    listRef.current
      ?.querySelector(`#${CSS.escape(optionId(selectedId))}`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!NAV_KEYS.has(event.key)) return;
    event.preventDefault();
    const next = stepSelection(
      sorted.map((f) => f.id),
      selectedId,
      event.key as 'ArrowDown' | 'ArrowUp' | 'Home' | 'End',
    );
    if (next) props.onSelect(next);
  };

  const active = sorted.some((f) => f.id === selectedId) ? selectedId : null;
  return (
    <nav className="findings-panel" aria-label="AI findings">
      <h2>
        AI findings{' '}
        <span className="count">
          {findings.length === props.total
            ? findings.length
            : `${findings.length} of ${props.total}`}
        </span>
      </h2>
      <p className="findings-caveat muted">
        Host-model judgement; only the quotes were checked.
        {props.lensLabel && ` Showing findings for ${props.lensLabel}.`}
      </p>
      <div className="findings-filters">
        <fieldset className="finding-severities">
          <legend className="visually-hidden">Severity</legend>
          {[...SEVERITIES].reverse().map((severity) => (
            <label key={severity} className={`chip severity-${severity}`}>
              <input
                type="checkbox"
                checked={filters.severities.has(severity)}
                onChange={() =>
                  onFilters({ ...filters, severities: toggle(filters.severities, severity) })
                }
              />
              <span className={`severity-chip ink-${severity}`} aria-hidden="true">
                {SEVERITY_GLYPH[severity]}
              </span>
              {severity}
            </label>
          ))}
        </fieldset>
        <label className="finding-agreement">
          <span className="visually-hidden">Host agreement</span>
          <select
            value={filters.agreement}
            onChange={(event) =>
              onFilters({
                ...filters,
                agreement: event.target.value as FindingFilters['agreement'],
              })
            }
          >
            <option value="all">Any hosts</option>
            <option value="agreed">Hosts agree</option>
            <option value="single">Single host</option>
          </select>
        </label>
        <details className="finding-kinds">
          <summary>
            Kinds{' '}
            <span className="count">
              {filters.kinds.size === FINDING_KINDS.length ? 'all' : filters.kinds.size}
            </span>
          </summary>
          <fieldset>
            <legend className="visually-hidden">Finding kinds</legend>
            {FINDING_KINDS.map((kind) => (
              <label key={kind} className="chip">
                <input
                  type="checkbox"
                  checked={filters.kinds.has(kind)}
                  onChange={() => onFilters({ ...filters, kinds: toggle(filters.kinds, kind) })}
                />
                {KIND_LABELS[kind]}
              </label>
            ))}
          </fieldset>
        </details>
        <label className="chip">
          <input
            type="checkbox"
            checked={filters.showDismissed}
            onChange={(event) => onFilters({ ...filters, showDismissed: event.target.checked })}
          />
          Show dismissed
        </label>
      </div>
      <div className="findings-sort" role="toolbar" aria-label="Sort findings">
        <span className="muted">Sort</span>
        {(Object.keys(SORT_LABELS) as FindingSortKey[]).map((key) => (
          <button
            key={key}
            type="button"
            className={sort.key === key ? 'on' : undefined}
            aria-pressed={sort.key === key}
            onClick={() => setSort(nextFindingSort(sort, key))}
            title={`Sort by ${SORT_LABELS[key].toLowerCase()}`}
          >
            {SORT_LABELS[key]}
            {sort.key === key && (sort.dir === 'asc' ? ' ↑' : ' ↓')}
          </button>
        ))}
      </div>
      {props.error && <p className="error findings-error">{props.error}</p>}
      {sorted.length === 0 ? (
        <p className="muted findings-empty">
          {props.total === 0
            ? 'No AI findings yet. Run the skills-visualizer skill in your AI client to analyze this repo.'
            : 'No findings match the filters.'}
        </p>
      ) : (
        <div
          ref={listRef}
          className="options"
          role="listbox"
          aria-label="AI findings"
          tabIndex={0}
          aria-activedescendant={active ? optionId(active) : undefined}
          onKeyDown={onKeyDown}
        >
          {sorted.map((f) => {
            const entry = triage.get(f.id);
            const stale = f.state !== 'current';
            return (
              // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard handled by the listbox (aria-activedescendant).
              <div
                key={f.id}
                id={optionId(f.id)}
                role="option"
                tabIndex={-1}
                aria-selected={f.id === selectedId}
                className={[
                  'finding-option',
                  `severity-${f.severity}`,
                  f.id === selectedId ? 'selected' : '',
                  stale ? 'stale' : '',
                  entry?.state === 'dismissed' ? 'dismissed' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => props.onSelect(f.id)}
              >
                <span className={`severity-chip ink-${f.severity}`} title={f.severity}>
                  {SEVERITY_GLYPH[f.severity]}
                  <span className="visually-hidden"> {f.severity}</span>
                </span>
                <span className="finding-title">{toDisplayText(f.title)}</span>
                <span className="finding-meta">
                  <span className="finding-kind">{KIND_LABELS[f.kind]}</span>
                  {' · '}
                  {f.clients.map((c) => CLIENT_LABELS[c]).join(', ')}
                  {hostsAgree(f) && (
                    <span className="tag agree" title="Reported by several hosts (self-reported)">
                      {new Set(f.hosts).size} hosts
                    </span>
                  )}
                  {stale && (
                    <span className="tag stale" title="A cited file or rubric changed">
                      {f.state === 'stale-rubric' ? 'rubric changed' : 'stale'}
                    </span>
                  )}
                  {entry?.state === 'dismissed' && <span className="tag">dismissed</span>}
                  {entry?.state === 'accepted' && <span className="tag accepted">accepted</span>}
                  {entry?.note && (
                    <span className="tag" title="Has a note">
                      note
                    </span>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </nav>
  );
}
