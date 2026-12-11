import { useEffect, useState } from 'react';
import type {
  AcceptedFinding,
  RubricRule,
  StatusResponse,
  TriageAction,
  TriageEntry,
} from '../analysis/schema';
import { MAX_NOTE_CHARS } from '../analysis/schema';
import { toDisplayText } from '../analysis/text-safety';
import { CLIENT_LABELS } from './context-model';
import { KIND_LABELS } from './FindingsPanel';
import { SourceView } from './Inspector';
import { citationFocus, citedRule, hostsAgree, safeHref } from './model';
import { SEVERITY_GLYPH } from './theme';

interface FindingInspectorProps {
  finding: AcceptedFinding;
  triage: TriageEntry | undefined;
  rules: ReadonlyMap<string, RubricRule>;
  names: ReadonlyMap<string, string>;
  status: StatusResponse | null;
  onSelectNode(id: string): void;
  onClose(): void;
  onTriage(action: TriageAction, note?: string): Promise<void>;
  /** Scan revision (the graph object): open sources refetch after a rescan. */
  revision?: unknown;
}

const ROLE_LABELS = { a: 'Side A', b: 'Side B', context: 'Context' } as const;

/** Display form of any finding string (title, rationale, quotes, hosts, models). */
const text = toDisplayText;

/**
 * One AI finding (H4): what, how bad, for which clients, who said so (self-reported, unverified),
 * the rubric rules it cites (statement + source link via `safeHref`), the rationale as plain
 * text, each citation with its exact span highlighted in the source, staleness with the re-run
 * command, and triage (accept / dismiss / note).
 */
/** A stored note as editor text: display-safe per line (notes may keep line breaks). */
export function noteDisplayText(note: string | undefined): string {
  return (note ?? '')
    .split(/\r\n|\r|\n/)
    .map(toDisplayText)
    .join('\n');
}

export function FindingInspector(props: FindingInspectorProps) {
  const { finding, triage, status } = props;
  const [citation, setCitation] = useState(0);
  const [note, setNote] = useState(noteDisplayText(triage?.note));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset per finding.
  useEffect(() => {
    setCitation(0);
    setNote(noteDisplayText(triage?.note));
    setError(null);
  }, [finding.id]);

  const run = (action: TriageAction, value?: string) => {
    setSaving(true);
    setError(null);
    props
      .onTriage(action, value)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Saving triage failed'))
      .finally(() => setSaving(false));
  };

  const stale = finding.state !== 'current';
  const focus = finding.citations[citation] ?? finding.citations[0];
  const reports = finding.reports ?? [];
  const state = triage?.state ?? 'open';
  return (
    <aside className="inspector finding-inspector" aria-label="Finding inspector">
      <p className="finding-back">
        <button type="button" className="link small" onClick={props.onClose}>
          ← Back to the node inspector
        </button>
      </p>
      <p className="ai-label">
        <span className="ai-glyph" aria-hidden="true">
          AI
        </span>{' '}
        AI annotation (host model, unverified judgement)
      </p>
      <h2 className="finding-heading">{text(finding.title)}</h2>
      <p className="finding-badges">
        <span className={`severity-chip ink-${finding.severity}`} aria-hidden="true">
          {SEVERITY_GLYPH[finding.severity]}
        </span>{' '}
        <strong>{finding.severity}</strong> · {KIND_LABELS[finding.kind]} · confidence{' '}
        {finding.confidence.toFixed(2)}
        {stale && (
          <span className="tag stale">
            {finding.state === 'stale-rubric' ? 'rubric changed' : 'stale'}
          </span>
        )}
        {state !== 'open' && <span className={`tag ${state}`}>{state}</span>}
      </p>
      <dl className="attributes finding-facts">
        <div>
          <dt>Clients</dt>
          <dd>{finding.clients.map((c) => CLIENT_LABELS[c]).join(', ')}</dd>
        </div>
        <div>
          <dt>Hosts</dt>
          <dd>
            {finding.hosts.map(text).join(', ')}{' '}
            <span className="muted">
              (self-reported, unverified{hostsAgree(finding) ? '; hosts agree' : ''})
            </span>
          </dd>
        </div>
      </dl>

      <h3>Rationale</h3>
      <p className="finding-rationale">{text(finding.rationale) || '—'}</p>

      <h3>
        Citations <span className="count">{finding.citations.length}</span>
      </h3>
      <ol className="finding-citations">
        {finding.citations.map((c, i) => (
          <li
            key={`${c.path}:${c.start.offset}:${c.role}`}
            className={i === citation ? 'focused' : undefined}
          >
            <span className="citation-role">{ROLE_LABELS[c.role]}</span>{' '}
            <button type="button" className="link" onClick={() => props.onSelectNode(c.nodeId)}>
              {props.names.get(c.nodeId) ?? c.path}
            </button>{' '}
            <code className="muted">
              {c.path}:{c.start.line}
            </code>
            <blockquote className="citation-quote">{text(c.quote)}</blockquote>
            <button
              type="button"
              className="link small"
              aria-pressed={i === citation}
              onClick={() => setCitation(i)}
            >
              {i === citation ? 'Shown in source below' : 'Show in source'}
            </button>
          </li>
        ))}
      </ol>

      <h3>Source</h3>
      {focus && (
        <SourceView
          key={`${finding.id}:${citation}`}
          focus={citationFocus(focus)}
          staleText="file changed since the analysis; the span is not shown"
          preferSource
          revision={props.revision}
        />
      )}

      {stale && (
        <section className="finding-stale" aria-label="Staleness">
          <h3>Stale</h3>
          <p>
            {finding.state === 'stale-rubric'
              ? 'A cited rubric changed since this finding was validated.'
              : 'A cited file changed (or was removed) since this finding was validated; the highlighted span may no longer match.'}{' '}
            Re-run the analysis:
          </p>
          <pre className="rerun">
            {(status?.rerun ?? ['skills-visualizer analyze prepare --changed-only']).join('\n')}
          </pre>
          <p className="muted">
            Then ask your AI client to analyze the packet again; it submits a new run.
          </p>
        </section>
      )}

      <section className="finding-triage" aria-label="Triage">
        <h3>Triage</h3>
        <div className="triage-actions">
          <button
            type="button"
            disabled={saving || state === 'accepted'}
            onClick={() => run('accept')}
          >
            Accept
          </button>
          <button
            type="button"
            disabled={saving || state === 'dismissed'}
            onClick={() => run('dismiss')}
          >
            Dismiss
          </button>
          {state !== 'open' && (
            <button type="button" disabled={saving} onClick={() => run('reopen')}>
              Reopen
            </button>
          )}
        </div>
        <label className="triage-note">
          Note
          <textarea
            value={note}
            maxLength={MAX_NOTE_CHARS}
            rows={3}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        <button
          type="button"
          disabled={saving || note.trim() === noteDisplayText(triage?.note).trim()}
          onClick={() => run('note', note)}
        >
          Save note
        </button>
        {state === 'dismissed' && (
          <p className="muted">
            Dismissed findings stay hidden on re-run while their id is unchanged.
          </p>
        )}
        {error && <p className="error">{error}</p>}
      </section>

      {finding.rubricRefs.length > 0 && (
        <>
          <h3>Rubric rules</h3>
          <ul className="finding-rules">
            {finding.rubricRefs.map((ref) => {
              const cited = citedRule(finding, ref, props.rules);
              const rule = 'rule' in cited ? cited.rule : undefined;
              const href = rule?.source ? safeHref(rule.source) : null;
              return (
                <li key={ref}>
                  <code>{ref}</code>
                  {rule?.overridden && (
                    <span className="muted"> (overridden by repository config, not shipped)</span>
                  )}
                  {rule ? (
                    <>
                      <div className="rule-statement">{rule.statement}</div>
                      {href ? (
                        <a href={href} target="_blank" rel="noopener noreferrer">
                          Source
                        </a>
                      ) : (
                        rule.source && <span className="muted">Source: {rule.source}</span>
                      )}
                    </>
                  ) : (
                    <div className="muted">
                      {'missing' in cited && cited.missing === 'unavailable'
                        ? 'Original rule text unavailable (the finding does not record its rubric hash).'
                        : 'This rule changed or was removed since the finding was validated.'}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}

      <h3>Runs</h3>
      <dl className="attributes finding-facts">
        <div>
          <dt>Runs</dt>
          <dd>
            {reports.length > 0 ? (
              <ul className="attr-list">
                {reports.map((r) => (
                  <li key={`${r.runId}-${r.at}`}>
                    <code>{r.runId}</code> · {text(r.host)}
                    {r.model && (
                      <>
                        {' '}
                        · model {text(r.model)}{' '}
                        <span className="muted">(self-reported, unverified)</span>
                      </>
                    )}{' '}
                    · <time dateTime={r.at}>{r.at.slice(0, 16).replace('T', ' ')}</time>
                  </li>
                ))}
              </ul>
            ) : (
              finding.runIds.map((id) => <code key={id}>{id} </code>)
            )}
          </dd>
        </div>
      </dl>
    </aside>
  );
}
