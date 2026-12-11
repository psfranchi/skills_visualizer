import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import {
  type AcceptedFinding,
  CLIENTS,
  type Client,
  type ContextLayer,
  type ContextResponse,
} from '../analysis/schema';
import { toDisplayText } from '../analysis/text-safety';
import type { GraphDiagnostic } from '../core';
import { activationLabel } from './activation';
import {
  arcPath,
  BAND,
  type Band,
  CLIENT_LABELS,
  conflictArcs,
  findingArcs,
  formatBytes,
  formatTokens,
  LOAD_LABELS,
  layoutStack,
  SCALE_BYTES,
  SCALE_PX,
  type SizeLookup,
  stackSummary,
} from './context-model';
import { SEVERITY_GLYPH } from './theme';

interface ContextStackViewProps {
  client: Client;
  dir: string;
  dirChoices: readonly string[];
  /** The directory (e.g. from a typed URL) is not one the scanned repo has files under. */
  dirUnknown: boolean;
  response: ContextResponse | null;
  error: string | null;
  sizeOf: SizeLookup;
  diagnostics: readonly GraphDiagnostic[];
  selectedId: string | null;
  /** Directory of the selected node, offered as a quick pick. */
  selectionDir: string | null;
  onClient(client: Client): void;
  onDir(dir: string): void;
  onSelect(nodeId: string): void;
  /** Shown host-AI findings (H4, annotations on); drawn as dotted arcs between their layers. */
  findings?: readonly AcceptedFinding[];
  selectedFindingId?: string | null;
  onSelectFinding?(findingId: string): void;
}

/** Left gutter for conflict arcs (px); bars start at its right edge. */
const GUTTER = 72;

const KIND_TEXT: Record<ContextLayer['kind'], string> = {
  instruction: 'instruction',
  import: '@import',
  override: 'override',
  rule: 'rule',
  skill: 'skill',
};

function bandTitle(band: Band, client: Client): string {
  const size =
    band.bytes === null
      ? 'size unknown'
      : `${formatBytes(band.bytes)}, ${formatTokens(band.bytes)}`;
  if (band.item.type === 'group') {
    const unverified = band.item.layers.filter((l) => !l.verified).length;
    return [
      `${band.item.label} (${LOAD_LABELS[band.item.layers[0]?.load ?? 'conditional']} in ${CLIENT_LABELS[client]})`,
      `${size}${band.partial ? ' (some sizes unknown)' : ''}`,
      unverified > 0 ? `${unverified} unverified` : null,
      band.item.layers[0]?.note ?? null,
      'Enter to expand',
    ]
      .filter(Boolean)
      .join('\n');
  }
  const layer = band.item.layer;
  return [
    layer.path,
    `${KIND_TEXT[layer.kind]} · ${activationLabel(layer.activation) ?? layer.activation} · ${LOAD_LABELS[layer.load]}`,
    size,
    layer.importedFrom ? `imported from ${layer.importedFrom}` : null,
    layer.verified ? `documented: ${layer.docRef}` : `unverified: ${layer.note ?? layer.docRef}`,
  ]
    .filter(Boolean)
    .join('\n');
}

function bandClass(band: Band, selectedId: string | null): string {
  const layers = band.item.type === 'layer' ? [band.item.layer] : band.item.layers;
  const load = layers[0]?.load ?? 'always';
  // Same rule as the "unverified" tag: any undocumented layer in the band.
  const unverified = layers.some((l) => !l.verified);
  const parts = ['band', `load-${load}`, unverified ? 'unverified' : 'verified'];
  if (band.item.type === 'group') parts.push('group');
  if (band.cut) parts.push('cut');
  if (band.item.type === 'layer' && band.item.layer.nodeId === selectedId && selectedId !== null) {
    parts.push('selected');
  }
  if (band.item.type === 'group' && layers.some((l) => l.nodeId === selectedId)) {
    parts.push('contains-selected');
  }
  return parts.join(' ');
}

/**
 * Context stack (UI3, the signature view): the ordered layers one client loads in one directory,
 * as bands sized by bytes. Always / on-trigger / excluded are separate sections; unverified
 * layers are hatched and labelled; the Codex `project_doc_max_bytes` cap is a reference line;
 * H1 pair conflicts between two layers of this stack are arcs in the left gutter. Every string is
 * rendered as text.
 */
export function ContextStackView(props: ContextStackViewProps) {
  const { client, dir, response, sizeOf, selectedId } = props;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const listRef = useRef<HTMLDivElement>(null);
  const layout = useMemo(
    () => (response ? layoutStack(response, sizeOf, expanded) : null),
    [response, sizeOf, expanded],
  );
  const arcs = useMemo(
    () => (layout ? conflictArcs(props.diagnostics, layout) : []),
    [layout, props.diagnostics],
  );
  const aiArcs = useMemo(
    () => (layout && props.findings ? findingArcs(props.findings, layout, props.client) : []),
    [layout, props.findings, props.client],
  );
  const summary = useMemo(
    () => (response ? stackSummary(response, sizeOf) : null),
    [response, sizeOf],
  );

  const activate = (band: Band) => {
    if (band.item.type === 'group') {
      const key = band.item.key;
      setExpanded((current) => new Set([...current, key]));
      return;
    }
    if (band.item.layer.nodeId) props.onSelect(band.item.layer.nodeId);
  };

  const bands = layout?.sections.flatMap((s) => s.bands) ?? [];
  const selectedKey =
    bands.find((b) => b.item.type === 'layer' && b.item.layer.nodeId === selectedId)?.item.key ??
    null;
  // Roving tab stop (React state): the band last moved to, else the selected one, else the first.
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const focusOnUpdate = useRef(false);
  useEffect(() => {
    if (selectedKey !== null) setFocusKey(selectedKey);
  }, [selectedKey]);
  const keyAt = (i: number) => bands[i]?.item.key ?? null;
  const stopIndex = Math.max(
    0,
    bands.findIndex((b) => b.item.key === focusKey),
  );
  useEffect(() => {
    if (!focusOnUpdate.current) return;
    focusOnUpdate.current = false;
    listRef.current?.querySelector<HTMLElement>('.band[tabindex="0"]')?.focus();
  });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
    if (!keys.includes(event.key) || bands.length === 0) return;
    event.preventDefault();
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? bands.length - 1
          : Math.min(
              bands.length - 1,
              Math.max(0, stopIndex + (event.key === 'ArrowDown' ? 1 : -1)),
            );
    focusOnUpdate.current = true;
    setFocusKey(keyAt(next));
  };
  const cap = layout?.cap ?? null;

  return (
    <section className={`context-view client-${client}`} aria-label="Context stack">
      <header className="view-controls">
        <div className="segmented" role="radiogroup" aria-label="Client">
          {CLIENTS.map((c) => (
            // biome-ignore lint/a11y/useSemanticElements: a segmented control of buttons, announced as radios.
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={c === client}
              className={`engine-${c}${c === client ? ' on' : ''}`}
              onClick={() => props.onClient(c)}
            >
              <span className={`engine-swatch engine-${c}`} aria-hidden="true" />
              {CLIENT_LABELS[c]}
            </button>
          ))}
        </div>
        <label className="dir-picker">
          <span>Directory</span>
          <select value={dir} onChange={(e) => props.onDir(e.target.value)}>
            {(props.dirChoices.includes(dir) ? props.dirChoices : [dir, ...props.dirChoices]).map(
              (d) => (
                <option key={d} value={d}>
                  {d === '.' ? './ (repo root)' : `${d}/`}
                </option>
              ),
            )}
          </select>
        </label>
        {props.selectionDir !== null && props.selectionDir !== dir && (
          <button
            type="button"
            className="link small"
            onClick={() => props.onDir(props.selectionDir as string)}
          >
            Use the selection's directory (
            {props.selectionDir === '.' ? './' : `${props.selectionDir}/`})
          </button>
        )}
      </header>

      {props.error && (
        <p className="error" role="alert">
          {props.error}
        </p>
      )}
      {!response && !props.error && <p className="muted view-empty">Loading context stack…</p>}

      {response && summary && layout && (
        <>
          <dl className="stat-row" aria-label="Stack summary">
            <div className="stat">
              <dt>Always loaded</dt>
              <dd>
                <strong className="stat-value">{formatBytes(summary.bytes.always)}</strong>
                <span className="muted">
                  {summary.count.always} {summary.count.always === 1 ? 'file' : 'files'} ·{' '}
                  {formatTokens(summary.bytes.always)}
                </span>
              </dd>
            </div>
            <div className="stat">
              <dt>On trigger</dt>
              <dd>
                <strong className="stat-value">{summary.count.conditional}</strong>
                <span className="muted">{formatBytes(summary.bytes.conditional)} if all fire</span>
              </dd>
            </div>
            <div className="stat">
              <dt>Not loaded here</dt>
              <dd>
                <strong className="stat-value">{summary.count.excluded}</strong>
              </dd>
            </div>
            <div className="stat">
              <dt>Unverified</dt>
              <dd>
                <strong className="stat-value">{summary.unverified}</strong>
                <span className="muted">of {response.layers.length} layers</span>
              </dd>
            </div>
            {cap && (
              <div
                className={`stat${cap.used >= 1 ? ' over' : ''}`}
                title={
                  cap.known
                    ? undefined
                    : 'Some project docs have no known size: the share is a lower bound'
                }
              >
                <dt>Codex doc cap</dt>
                <dd>
                  <strong className="stat-value">
                    {cap.known ? '' : '≥ '}
                    {Math.round(cap.used * 100)}%
                  </strong>
                  <span className="muted">
                    {formatBytes(cap.counted)} of {formatBytes(cap.bytes)}
                  </span>
                </dd>
              </div>
            )}
          </dl>

          {props.dirUnknown && (
            <p className="dir-note" role="status">
              Directory not in the scanned repo: <strong>{dir}/</strong>. The stack shows what{' '}
              {CLIENT_LABELS[client]} would inherit there.
            </p>
          )}
          <p className={`order-note${response.order.verified ? ' verified' : ''}`}>
            {response.order.verified ? (
              <>
                <strong className="order-lead">Order documented.</strong> {response.order.note}
              </>
            ) : (
              <>
                <span className="caveat-mark" aria-hidden="true">
                  ?
                </span>
                <strong className="order-lead">
                  Order not documented for {CLIENT_LABELS[client]}.
                </strong>{' '}
                {response.order.note}
              </>
            )}
          </p>

          <p className="scale-note muted">
            Bar height = file size, one scale for every client and directory:{' '}
            {formatBytes(SCALE_BYTES)} = {SCALE_PX} px (at least {BAND.min} px; taller than{' '}
            {BAND.max} px is cut, with a break mark).
          </p>
          {response.layers.length === 0 ? (
            <p className="muted view-empty">
              {CLIENT_LABELS[client]} loads no agent files from this repository in{' '}
              {dir === '.' ? 'the root' : `${dir}/`}.
            </p>
          ) : (
            <div
              ref={listRef}
              className="stack"
              style={{ height: layout.height, ['--gutter' as string]: `${GUTTER}px` }}
              role="toolbar"
              aria-orientation="vertical"
              aria-label={`${CLIENT_LABELS[client]} context layers, first loaded at the top`}
              onKeyDown={onKeyDown}
            >
              <svg className="stack-arcs" width={GUTTER} height={layout.height} aria-hidden="true">
                {arcs.map((arc) => (
                  <path
                    key={arc.key}
                    className={`conflict-arc severity-${arc.severity}`}
                    d={arcPath(GUTTER - 4, arc.ya, arc.yb, GUTTER - 14)}
                  >
                    <title>{`${arc.code}: ${arc.message}`}</title>
                  </path>
                ))}
                {aiArcs.map((arc) => (
                  <path
                    key={arc.key}
                    className={`finding-arc severity-${arc.severity}${arc.stale ? ' stale' : ''}${
                      arc.findingId === props.selectedFindingId ? ' selected' : ''
                    }`}
                    data-finding-id={arc.findingId}
                    d={arcPath(GUTTER - 4, arc.ya, arc.yb, GUTTER - 6, 34)}
                  >
                    <title>{`AI annotation (host model): ${toDisplayText(arc.title)}`}</title>
                  </path>
                ))}
              </svg>
              {layout.sections.map((section) => (
                <div
                  key={section.load}
                  className={`section-title load-${section.load}`}
                  style={{ top: section.top }}
                  title={section.hint}
                >
                  <strong className="section-name">{section.title}</strong>
                  <span className="muted">
                    {section.count} · {formatBytes(section.bytes)}
                  </span>
                  {[...expanded].some((k) => k.startsWith(`group:${section.load}:`)) && (
                    <button
                      type="button"
                      className="link small fold"
                      onClick={() =>
                        setExpanded(
                          (current) =>
                            new Set(
                              [...current].filter((k) => !k.startsWith(`group:${section.load}:`)),
                            ),
                        )
                      }
                    >
                      Fold skills
                    </button>
                  )}
                </div>
              ))}
              {bands.map((band, i) => {
                const layer = band.item.type === 'layer' ? band.item.layer : null;
                const index = band.item.type === 'layer' ? band.item.index + 1 : null;
                const selectable = band.item.type === 'group' || Boolean(layer?.nodeId);
                const showNote = band.h >= 52;
                const unverified =
                  band.item.type === 'layer'
                    ? !band.item.layer.verified
                    : band.item.layers.some((l) => !l.verified);
                return (
                  <button
                    key={band.item.key}
                    type="button"
                    className={bandClass(band, selectedId)}
                    style={{ top: band.y, height: band.h }}
                    tabIndex={i === stopIndex ? 0 : -1}
                    onFocus={() => setFocusKey(band.item.key)}
                    aria-pressed={
                      layer ? layer.nodeId === selectedId && selectedId !== null : undefined
                    }
                    aria-expanded={band.item.type === 'group' ? false : undefined}
                    aria-disabled={!selectable || undefined}
                    data-path={layer?.path}
                    title={bandTitle(band, client)}
                    onClick={() => activate(band)}
                  >
                    <span className="band-bar" aria-hidden="true">
                      {band.cut && <span className="cut-mark" />}
                    </span>
                    <span className="band-text">
                      <span className="band-line">
                        {index !== null && <span className="band-index">{index}</span>}
                        <span className="band-path">
                          {band.item.type === 'group' ? band.item.label : layer?.path}
                        </span>
                        {layer && <span className="kind-badge">{KIND_TEXT[layer.kind]}</span>}
                        {layer && layer.kind === 'rule' && (
                          <span className="kind-badge">
                            {activationLabel(layer.activation) ?? layer.activation}
                          </span>
                        )}
                        {unverified && <span className="unverified-tag">unverified</span>}
                        <span className="band-size">
                          {band.bytes === null
                            ? 'size unknown'
                            : `${formatBytes(band.bytes)} · ${formatTokens(band.bytes)}`}
                          {band.cut && <span className="cut-word"> · bar cut</span>}
                        </span>
                      </span>
                      {showNote && (
                        <span className="band-note">
                          {band.item.type === 'group'
                            ? 'Folded: press Enter or click to list each skill'
                            : layer?.importedFrom
                              ? `@import from ${layer.importedFrom}${layer.note ? ` · ${layer.note}` : ''}`
                              : (layer?.note ?? '')}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
              {layout.sections.map(
                (section) =>
                  section.headroom && (
                    <div
                      key={`headroom-${section.load}`}
                      className="headroom"
                      style={{ top: section.headroom.y, height: section.headroom.h }}
                    >
                      <span className="headroom-bar" aria-hidden="true" />
                      <span className="headroom-text muted">
                        {formatBytes(section.headroom.bytes)} left before the cap
                      </span>
                    </div>
                  ),
              )}
              {cap && cap.y !== null && (
                <div className="cap-line" style={{ top: cap.y }}>
                  <span>
                    {cap.approximate ? '≈ ' : ''}Codex project_doc_max_bytes ·{' '}
                    {formatBytes(cap.bytes)}
                  </span>
                </div>
              )}
            </div>
          )}

          {arcs.length > 0 && (
            <section className="stack-conflicts" aria-label="Conflicts in this stack">
              <h3>Conflicts between these layers</h3>
              <ul>
                {arcs.map((arc) => (
                  <li key={arc.key}>
                    <span className={`severity-chip ink-${arc.severity}`} aria-hidden="true">
                      {SEVERITY_GLYPH[arc.severity]}
                    </span>
                    <code>{arc.code}</code> {arc.message}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {aiArcs.length > 0 && (
            <section
              className="stack-conflicts stack-findings"
              aria-label="AI findings in this stack"
            >
              <h3>
                <span className="ai-glyph" aria-hidden="true">
                  AI
                </span>{' '}
                AI findings between these layers{' '}
                <span className="muted">(host model, unverified)</span>
              </h3>
              <ul>
                {aiArcs.map((arc) => (
                  <li key={arc.key}>
                    <span className={`severity-chip ink-${arc.severity}`} aria-hidden="true">
                      {SEVERITY_GLYPH[arc.severity]}
                    </span>
                    <button
                      type="button"
                      className="link"
                      onClick={() => props.onSelectFinding?.(arc.findingId)}
                    >
                      {toDisplayText(arc.title)}
                    </button>{' '}
                    <span className="muted">
                      {arc.a} ↔ {arc.b}
                      {arc.stale ? ' · stale' : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {response.notes.length > 0 && (
            <section className="stack-notes" aria-label="Stack notes">
              <h3>Notes</h3>
              <ul>
                {response.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </section>
  );
}
