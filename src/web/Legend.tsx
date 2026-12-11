import { EVIDENCE, type Evidence, NODE_KINDS, SEVERITIES } from '../core';
import { type RingState, ringArc } from './client-matrix';
import { EDGE_LABEL_LEGEND } from './edge-labels';
import { ENGINE_FILTERS, ENGINE_LABELS } from './model';
import { ACTIVATION_SHORT, type BorderStyle, KIND_LABEL, KIND_SHAPE, shapePaths } from './shapes';
import { EVIDENCE_DASH, edgeStyle, SEVERITY_GLYPH } from './theme';

const DESCRIPTIONS: Record<Evidence, string> = {
  explicit: 'Declared in a source file (link, @mention, mcp.json entry)',
  derived: 'Follows from file layout, scope, or glob/paths match',
  inferred:
    'Heuristic guess (inline-code path); hidden by default. Focus selection dims inferred edges outside the neighborhood.',
  annotation: 'User / AI annotation',
};

const BORDERS: { border: BorderStyle; hint: string }[] = [
  { border: 'solid', hint: 'Always Apply' },
  { border: 'dashed', hint: 'Apply to Specific Files (globs)' },
  { border: 'double', hint: 'Apply Intelligently (agent-requested)' },
  { border: 'dotted', hint: 'Apply Manually (@-mention)' },
];

const SW = 30;
const SH = 20;

function ShapeIcon({ kind }: { kind: (typeof NODE_KINDS)[number] }) {
  // Compact marks (subagent circle) get the full icon height so the role glyph reads.
  const shape = KIND_SHAPE[kind];
  const { outline, detail } = shapePaths(shape, SW - 4, shape === 'circle' ? 30 : SH - 4);
  return (
    <svg
      className={`legend-shape kind-${kind}`}
      width={SW}
      height={SH}
      viewBox={`${-SW / 2} ${-SH / 2} ${SW} ${SH}`}
      aria-hidden="true"
    >
      <path className="shape" d={outline} />
      {detail && <path className="detail" d={detail} />}
    </svg>
  );
}

function BorderIcon({ border }: { border: BorderStyle }) {
  const { outline } = shapePaths('shield', SW - 4, SH - 4);
  const inner = shapePaths('shield', SW - 10, SH - 10).outline;
  return (
    <svg
      className={`legend-shape kind-rule border-${border}`}
      width={SW}
      height={SH}
      viewBox={`${-SW / 2} ${-SH / 2} ${SW} ${SH}`}
      aria-hidden="true"
    >
      <path className="shape" d={outline} />
      {border === 'double' && <path className="shape-inner" d={inner} />}
    </svg>
  );
}

function EdgeIcon({
  dash,
  width,
  opacity,
  className,
}: {
  dash: string | null;
  width: number;
  opacity: number;
  className?: string;
}) {
  return (
    <svg className={`legend-edge ${className ?? ''}`} width="30" height="10" aria-hidden="true">
      <line
        className="edge-line"
        x1="2"
        y1="5"
        x2="28"
        y2="5"
        strokeWidth={width}
        strokeDasharray={dash ?? undefined}
        style={{ opacity }}
      />
      {className === 'flow' && <line className="edge-flow" x1="2" y1="5" x2="28" y2="5" />}
    </svg>
  );
}

const OPEN_KEY = 'skills-visualizer.legend-open';

function storedOpen(): boolean {
  try {
    return window.localStorage.getItem(OPEN_KEY) !== 'false';
  } catch {
    return true;
  }
}

function storeOpen(open: boolean): void {
  try {
    window.localStorage.setItem(OPEN_KEY, String(open));
  } catch {
    // Storage unavailable: the legend just reopens next time.
  }
}

function RingIcon({ engine }: { engine: string }) {
  return (
    <svg className={`legend-ring engine-${engine}`} width="14" height="14" aria-hidden="true">
      <circle cx="7" cy="7" r="4.75" />
    </svg>
  );
}

/** A three-slot client ring (Claude, Codex, Cursor clockwise from 12 o'clock). */
function ClientRingIcon({ states }: { states: readonly RingState[] }) {
  const clients = ['claude', 'codex', 'cursor'] as const;
  return (
    <svg className="legend-client-ring" width="18" height="18" aria-hidden="true">
      {clients.map((client, i) => (
        <path
          key={client}
          className={`ring-slot engine-${client} ring-${states[i] ?? 'none'}`}
          d={ringArc(9, 9, 6, i, clients.length)}
        />
      ))}
    </svg>
  );
}

/**
 * Complete key for the graph (shapes, engine rings, rule borders, edges, severity, directories,
 * theme),
 * docked under the canvas so it never covers nodes. Collapsible; the state is remembered.
 */
/** AI annotation key (H4), shown only while the annotation layer is on. */
function AnnotationLegend() {
  return (
    <section className="legend-group legend-ai">
      <h2>AI annotation (host model)</h2>
      <ul>
        <li title="A host-model finding between the files it cites: dotted, in the severity colour, with an AI mark. Unverified judgement; only the quotes were checked.">
          <svg
            className="legend-annotation severity-warning"
            width="34"
            height="16"
            aria-hidden="true"
          >
            <path className="annotation-line" d="M2,12 Q17,0 32,12" />
            <circle cx="17" cy="6" r="5.5" />
            <text x="17" y="6" dy="0.35em" textAnchor="middle">
              AI
            </text>
          </svg>
          <span>finding between files</span>
        </li>
        <li title="Findings on a node: AI, the worst severity glyph and the count">
          <span className="legend-badge severity-error">AI × 2</span>
          <span>findings on a file</span>
        </li>
        <li title="Hatched: the file changed or is new since the last analysis; stale findings are drawn faded with a broken line">
          <span className="stale-swatch" aria-hidden="true" />
          <span>changed since analysis</span>
        </li>
        <li title="With a client lens, files that client does not read are faded">
          <svg className="legend-lens" width="26" height="16" aria-hidden="true">
            <rect x="1" y="1" width="24" height="14" rx="3" />
          </svg>
          <span>not read by the lens client</span>
        </li>
      </ul>
    </section>
  );
}

export function Legend({ annotations = false }: { annotations?: boolean }) {
  const weak = edgeStyle({ evidence: 'explicit', confidence: 0.3 });
  return (
    <details
      className="legend"
      open={storedOpen()}
      onToggle={(event) => storeOpen(event.currentTarget.open)}
    >
      <summary>Legend</summary>
      <div className="legend-body">
        {annotations && <AnnotationLegend />}
        <section className="legend-group">
          <h2>Shape = kind</h2>
          <ul>
            {NODE_KINDS.map((kind) => (
              <li key={kind}>
                <ShapeIcon kind={kind} />
                <span>{KIND_LABEL[kind]}</span>
              </li>
            ))}
          </ul>
        </section>
        <section className="legend-group">
          <h2>Ring = engine</h2>
          <ul>
            {[...ENGINE_FILTERS, 'shared' as const].map((engine) => (
              <li key={engine}>
                <RingIcon engine={engine} />
                <span>{ENGINE_LABELS[engine]}</span>
              </li>
            ))}
          </ul>
        </section>
        <section className="legend-group">
          <h2>Ring slots = clients that load it</h2>
          <ul>
            <li title="Each slot is one client, clockwise from 12 o'clock: Claude, Codex, Cursor. A coloured slot means that client loads the file (always or on a trigger) in at least one directory.">
              <ClientRingIcon states={['verified', 'verified', 'verified']} />
              <span>Claude · Codex · Cursor (clockwise)</span>
            </li>
            <li title="Hatched slot: the loading fact is not stated in docs/supported-formats.md (e.g. @imports, skill activation).">
              <ClientRingIcon states={['unverified', 'unverified', 'unverified']} />
              <span>hatched = unverified</span>
            </li>
            <li title="Dotted grey slot: the file is on disk for that client but not loaded (replaced by an override, empty, or over the Codex cap).">
              <ClientRingIcon states={['none', 'excluded', 'none']} />
              <span>dotted = excluded</span>
            </li>
            <li title="Thin grey slot: that client does not load the file anywhere the tool computes.">
              <ClientRingIcon states={['none', 'verified', 'none']} />
              <span>grey = not loaded</span>
            </li>
            <li title="Files no client loads as context (agents, MCP servers, linked files) keep the single engine ring.">
              <RingIcon engine="shared" />
              <span>single ring = engine only</span>
            </li>
          </ul>
        </section>
        <section className="legend-group">
          <h2>Rule border = activation</h2>
          <ul>
            {BORDERS.map((item) => (
              <li key={item.border} title={item.hint}>
                <BorderIcon border={item.border} />
                <span>{ACTIVATION_SHORT[item.border]}</span>
              </li>
            ))}
          </ul>
        </section>
        <section className="legend-group">
          <h2>Edge dash = evidence · width = confidence</h2>
          <ul>
            {EVIDENCE.map((evidence) => (
              <li key={evidence} title={DESCRIPTIONS[evidence]}>
                <EdgeIcon dash={EVIDENCE_DASH[evidence]} width={1.75} opacity={0.9} />
                <span>{evidence}</span>
              </li>
            ))}
            <li title="Width and opacity grow with the edge's confidence (no confidence = 1)">
              <EdgeIcon {...weak} />
              <span>low confidence</span>
            </li>
            <li title="Animated from the selected node toward the nearest instruction that loads it (explicit / derived load links only, never inferred)">
              <EdgeIcon dash={null} width={1.75} opacity={0.9} className="flow" />
              <span>path to nearest instruction</span>
            </li>
            <li
              className="muted"
              title={EDGE_LABEL_LEGEND.map((item) => `${item.label}: ${item.hint}`).join('\n')}
            >
              kind labels on hover / zoom
            </li>
          </ul>
        </section>
        <section className="legend-group">
          <h2>Diagnostics</h2>
          <ul>
            {SEVERITIES.map((severity) => (
              <li key={severity}>
                <svg
                  className={`legend-severity severity-${severity}`}
                  width="16"
                  height="16"
                  aria-hidden="true"
                >
                  <circle cx="8" cy="8" r="6.5" />
                  <text x="8" y="8" dy="0.35em" textAnchor="middle">
                    {SEVERITY_GLYPH[severity]}
                  </text>
                </svg>
                <span>{severity}</span>
              </li>
            ))}
          </ul>
        </section>
        <section className="legend-group">
          <h2>Box = directory</h2>
          <ul>
            <li title="Click a directory title (or focus it and press Enter) to collapse / expand it">
              <svg className="legend-cluster" width="26" height="16" aria-hidden="true">
                <rect x="1" y="1" width="24" height="14" rx="3" />
              </svg>
              <span>click title to collapse</span>
            </li>
            <li title="A soft ring in the severity colour marks directories whose files have warnings or errors; the title counts them">
              <svg className="legend-cluster halo" width="26" height="16" aria-hidden="true">
                <rect x="2" y="2" width="22" height="12" rx="3" />
              </svg>
              <span>ring = issues inside</span>
            </li>
          </ul>
        </section>
        <section className="legend-group">
          <h2>Zoom · theme · commands</h2>
          <ul>
            <li title="Zoomed out: directories with counts and halos. Mid: shapes and names. Close: cards with description, globs and badges.">
              counts → names → cards
            </li>
            <li title="Theme toggle in the toolbar: system, light, dark">theme: toolbar</li>
            <li>
              <kbd>/</kbd> <kbd>Ctrl K</kbd> palette
            </li>
          </ul>
        </section>
      </div>
    </details>
  );
}
