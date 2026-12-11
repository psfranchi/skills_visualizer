// View model of the context stack view (UI3): layer grouping, band sizing, the Codex cap line and
// conflict arcs. Pure (no DOM), so every number the view draws is unit-tested.
import type {
  AcceptedFinding,
  Client,
  ContextLayer,
  ContextLoad,
  ContextResponse,
} from '../analysis/schema';
import type { GraphDiagnostic, Severity } from '../core';
import { CODEX_PROJECT_DOC_MAX_BYTES } from '../scanner/conflicts';

export const CLIENT_LABELS: Record<Client, string> = {
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
};

/** Section order and titles: what is in context, what loads on a trigger, what is skipped. */
export const SECTIONS: readonly { load: ContextLoad; title: string; hint: string }[] = [
  { load: 'always', title: 'Always loaded', hint: 'In context whenever the client works here' },
  {
    load: 'conditional',
    title: 'On trigger',
    hint: 'Only when a matching file, description, mention or skill call fires',
  },
  {
    load: 'excluded',
    title: 'Not loaded here',
    hint: 'On disk, but replaced, empty or over a cap',
  },
];

export const LOAD_LABELS: Record<ContextLoad, string> = {
  always: 'always',
  conditional: 'on trigger',
  excluded: 'excluded',
};

/** One drawn item: a single layer, or a run of skills folded into one band. */
export type StackItem =
  | { type: 'layer'; key: string; layer: ContextLayer; index: number }
  | { type: 'group'; key: string; label: string; layers: ContextLayer[]; indices: number[] };

/** Runs of at least this many consecutive skill layers are folded into one group band. */
export const SKILL_GROUP_MIN = 4;

/** Directory of a skill layer's root, e.g. `.claude/skills` for `.claude/skills/x/SKILL.md`. */
function skillRoot(path: string): string {
  const parts = path.split('/');
  return parts.length >= 3 ? parts.slice(0, -2).join('/') : '.';
}

/**
 * Layers of one section in stack order; consecutive skills under the same root become one group
 * (unless `expanded` holds its key or the run is shorter than {@link SKILL_GROUP_MIN}).
 */
export function groupLayers(
  layers: readonly { layer: ContextLayer; index: number }[],
  expanded: ReadonlySet<string> = new Set(),
): StackItem[] {
  const out: StackItem[] = [];
  let i = 0;
  while (i < layers.length) {
    const first = layers[i] as { layer: ContextLayer; index: number };
    if (first.layer.kind !== 'skill') {
      out.push({ type: 'layer', key: `layer:${first.index}`, ...first });
      i++;
      continue;
    }
    const root = skillRoot(first.layer.path);
    let j = i;
    while (
      j < layers.length &&
      layers[j]?.layer.kind === 'skill' &&
      skillRoot(layers[j]?.layer.path ?? '') === root
    ) {
      j++;
    }
    const run = layers.slice(i, j);
    const key = `group:${first.layer.load}:${root}`;
    if (run.length >= SKILL_GROUP_MIN && !expanded.has(key)) {
      out.push({
        type: 'group',
        key,
        label: `${run.length} skills in ${root}/`,
        layers: run.map((r) => r.layer),
        indices: run.map((r) => r.index),
      });
    } else {
      for (const r of run) out.push({ type: 'layer', key: `layer:${r.index}`, ...r });
    }
    i = j;
  }
  return out;
}

/** Band sizing (CSS px). */
export const BAND = {
  /** Smallest band, so a one-line label always fits. */
  min: 30,
  /**
   * Tallest band; taller ones (in practice only folded skill groups) are cut and drawn with a
   * break mark, and their label keeps the real size.
   */
  max: 200,
  /** Gap between bands (surface colour). */
  gap: 2,
  /** Space between sections (title row). */
  sectionGap: 40,
};

/**
 * One fixed scale for every client and directory: the Codex `project_doc_max_bytes` default
 * (32 KiB) is {@link SCALE_PX} tall, so stacks compare at a glance across lenses.
 */
export const SCALE_BYTES = CODEX_PROJECT_DOC_MAX_BYTES;
export const SCALE_PX = 240;
export const SCALE = SCALE_PX / SCALE_BYTES;

export interface Band {
  item: StackItem;
  /** Bytes of the layer (sum for a group); null when unknown. */
  bytes: number | null;
  /** True when part of a group's size is unknown. */
  partial: boolean;
  y: number;
  h: number;
  /** Drawn shorter than its size (break mark). */
  cut: boolean;
}

export interface Section {
  load: ContextLoad;
  title: string;
  hint: string;
  /** Top of the section's title row. */
  top: number;
  bands: Band[];
  bytes: number;
  count: number;
  /** Codex near its cap: the empty room left before the cap, drawn below the always bands. */
  headroom?: { y: number; h: number; bytes: number };
}

export interface CapLine {
  bytes: number;
  /** y in the stack, or null when it is not drawn (far below the cap, or sizes unknown). */
  y: number | null;
  /** Share of the cap the counted project docs use (0–1+); a lower bound when not `known`. */
  used: number;
  /** Bytes counted toward the cap (known sizes only). */
  counted: number;
  /** Every counted doc has a known size; otherwise `used` is only a lower bound. */
  known: boolean;
  /** The drawn position is not exact (a band on the way is stretched to the minimum height). */
  approximate: boolean;
}

export interface StackLayout {
  sections: Section[];
  height: number;
  /** px per byte (shared by every section and every stack). */
  scale: number;
  cap: CapLine | null;
}

export type SizeLookup = (layer: ContextLayer) => number | null;

/** The one size source for bands, totals and the cap: the response's bytes, else the listing. */
function layerBytes(layer: ContextLayer, sizeOf: SizeLookup): number | null {
  return layer.bytes ?? sizeOf(layer);
}

function itemBytes(
  item: StackItem,
  sizeOf: SizeLookup,
): { bytes: number | null; partial: boolean } {
  if (item.type === 'layer') return { bytes: layerBytes(item.layer, sizeOf), partial: false };
  let sum = 0;
  let known = 0;
  for (const layer of item.layers) {
    const b = layerBytes(layer, sizeOf);
    if (b !== null) {
      sum += b;
      known++;
    }
  }
  return { bytes: known === 0 ? null : sum, partial: known > 0 && known < item.layers.length };
}

/** Height of a band: linear in bytes, clamped to [min, max]; unknown sizes take the minimum. */
export function bandHeight(
  bytes: number | null,
  scale: number = SCALE,
): { h: number; cut: boolean } {
  if (bytes === null || !Number.isFinite(bytes)) return { h: BAND.min, cut: false };
  const raw = bytes * scale;
  if (raw > BAND.max) return { h: BAND.max, cut: true };
  return { h: Math.max(BAND.min, Math.round(raw)), cut: false };
}

/** A Codex project doc counted toward `project_doc_max_bytes`. */
function countsTowardCap(layer: ContextLayer): boolean {
  return layer.load === 'always' && (layer.kind === 'instruction' || layer.kind === 'override');
}

/** Known bytes of the counted docs, and whether every one of them has a known size. */
function capCounted(
  response: ContextResponse,
  sizeOf: SizeLookup,
): { counted: number; known: boolean } {
  let counted = 0;
  let known = true;
  for (const layer of response.layers) {
    if (!countsTowardCap(layer)) continue;
    const bytes = layerBytes(layer, sizeOf);
    if (bytes === null) known = false;
    else counted += bytes;
  }
  return { counted, known };
}

/** True when a band is drawn at its byte height (not stretched to the minimum, not cut). */
function exact(band: Band, scale: number): boolean {
  return band.bytes !== null && !band.cut && band.h === Math.round(band.bytes * scale);
}

/**
 * Lays out the stack: sections in {@link SECTIONS} order, bands top-down in stack order, all on
 * the fixed {@link SCALE}. For Codex at ≥ half its cap with every doc size known, the room left
 * is a headroom slot and the cap a reference line; otherwise only the share is reported.
 */
export function layoutStack(
  response: ContextResponse,
  sizeOf: SizeLookup,
  expanded: ReadonlySet<string> = new Set(),
): StackLayout {
  const scale = SCALE;
  const indexed = response.layers.map((layer, index) => ({ layer, index }));
  const codex = response.client === 'codex';
  const { counted, known } = codex ? capCounted(response, sizeOf) : { counted: 0, known: true };
  const capBytes = CODEX_PROJECT_DOC_MAX_BYTES;
  const drawCap = codex && known && counted >= capBytes / 2;
  const sections: Section[] = [];
  let y = 0;
  for (const spec of SECTIONS) {
    const members = indexed.filter((l) => l.layer.load === spec.load);
    if (members.length === 0) continue;
    const top = y;
    y += BAND.sectionGap - 12;
    const bands: Band[] = [];
    let bytes = 0;
    for (const item of groupLayers(members, expanded)) {
      const size = itemBytes(item, sizeOf);
      const { h, cut } = bandHeight(size.bytes, scale);
      bands.push({ item, bytes: size.bytes, partial: size.partial, y, h, cut });
      bytes += size.bytes ?? 0;
      y += h + BAND.gap;
    }
    const section: Section = { ...spec, top, bands, bytes, count: members.length };
    if (spec.load === 'always' && drawCap && counted < capBytes) {
      const room = capBytes - counted;
      const h = Math.max(BAND.min, Math.round(room * scale));
      section.headroom = { y, h, bytes: room };
      y += h + BAND.gap;
    }
    sections.push(section);
    y += 12;
  }
  const height = Math.max(0, y);
  let cap: CapLine | null = null;
  if (codex) {
    const always = sections.find((s) => s.load === 'always');
    const at = always && drawCap ? capY(always, capBytes, scale) : null;
    cap = {
      bytes: capBytes,
      y: at?.y ?? null,
      used: counted / capBytes,
      counted,
      known,
      approximate: at?.approximate ?? false,
    };
  }
  return { sections, height, scale, cap };
}

/**
 * The cap's position in byte space: walking the counted docs in order, interpolated inside the
 * band that reaches it, else the end of the headroom slot. `approximate` when a band or the slot
 * on the way is not drawn at its byte height (minimum height, cut).
 */
function capY(
  section: Section,
  cap: number,
  scale: number,
): { y: number; approximate: boolean } | null {
  let before = 0;
  let approximate = false;
  for (const band of section.bands) {
    if (band.item.type !== 'layer' || !countsTowardCap(band.item.layer)) continue;
    const bytes = band.bytes ?? 0;
    if (!exact(band, scale)) approximate = true;
    if (bytes > 0 && before + bytes >= cap) {
      return {
        y: band.y + Math.min(1, Math.max(0, (cap - before) / bytes)) * band.h,
        approximate,
      };
    }
    before += bytes;
  }
  const room = section.headroom;
  if (!room) return null;
  if (room.h !== Math.round(room.bytes * scale)) approximate = true;
  return { y: room.y + room.h, approximate };
}

/** H1 codes whose message names the other file of a pair (see docs/supported-formats.md). */
export const PAIR_CONFLICT_CODES = new Set([
  'duplicate-instruction',
  'near-duplicate-instruction',
  'similar-skill-descriptions',
  'similar-skill-descriptions-cross-client',
  'rule-duplicates-agents-md',
]);

export interface ConflictArc {
  key: string;
  code: string;
  severity: Severity;
  message: string;
  /** Paths of both ends (diagnostic file first). */
  a: string;
  b: string;
  /** Band centres (y) of both ends. */
  ya: number;
  yb: number;
}

/**
 * Fallback for diagnostics without `relatedPath`: the longest stack path (other than its own) that occurs
 * in the message as a whole path (not as part of a longer one).
 */
export function otherPath(
  diagnostic: Pick<GraphDiagnostic, 'path' | 'message'>,
  paths: readonly string[],
): string | null {
  let best: string | null = null;
  for (const path of paths) {
    if (path === diagnostic.path) continue;
    if (best !== null && path.length <= best.length) continue;
    let from = 0;
    for (;;) {
      const at = diagnostic.message.indexOf(path, from);
      if (at < 0) break;
      const before = diagnostic.message[at - 1] ?? ' ';
      const after = diagnostic.message[at + path.length] ?? ' ';
      if (!/[\w./-]/.test(before) && !/[\w/-]/.test(after === '.' ? ' ' : after)) {
        best = path;
        break;
      }
      from = at + 1;
    }
  }
  return best;
}

/** Band centre for every layer path (a grouped layer points at its group band). */
export function bandCentres(layout: StackLayout): Map<string, number> {
  const out = new Map<string, number>();
  for (const section of layout.sections) {
    for (const band of section.bands) {
      const mid = band.y + band.h / 2;
      const layers = band.item.type === 'layer' ? [band.item.layer] : band.item.layers;
      for (const layer of layers) if (!out.has(layer.path)) out.set(layer.path, mid);
    }
  }
  return out;
}

/**
 * Conflict arcs: H1 pair diagnostics whose two files are both in this stack. Pairs inside one
 * folded group (same centre) are kept; the view draws them as a short loop.
 */
export function conflictArcs(
  diagnostics: readonly GraphDiagnostic[],
  layout: StackLayout,
): ConflictArc[] {
  const centres = bandCentres(layout);
  const paths = [...centres.keys()];
  const seen = new Set<string>();
  const arcs: ConflictArc[] = [];
  for (const d of diagnostics) {
    if (!PAIR_CONFLICT_CODES.has(d.code) || d.path === undefined) continue;
    const ya = centres.get(d.path);
    if (ya === undefined) continue;
    // The scanner names the other file (`relatedPath`); the message text is only a fallback
    // for graphs scanned before that field existed.
    const other = d.relatedPath ?? otherPath(d, paths);
    if (other === null || other === d.path) continue;
    const yb = centres.get(other);
    if (yb === undefined) continue;
    const key = `${d.code}:${[d.path, other].sort().join('\u0000')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    arcs.push({
      key,
      code: d.code,
      severity: d.severity,
      message: d.message,
      a: d.path,
      b: other,
      ya,
      yb,
    });
  }
  return arcs;
}

/** A host-AI finding between two layers of the stack (H4). */
export interface FindingArc {
  key: string;
  findingId: string;
  severity: Severity;
  title: string;
  stale: boolean;
  a: string;
  b: string;
  ya: number;
  yb: number;
}

/**
 * Host-AI finding arcs for `client`'s stack: one per finding that names `client`, per distinct
 * pair of cited files that both load here (always or conditional; an excluded layer is not in
 * the client's context, so it gets no arc). Role `a` first, like the graph's annotation edges.
 */
export function findingArcs(
  findings: readonly Pick<
    AcceptedFinding,
    'id' | 'severity' | 'title' | 'state' | 'citations' | 'clients'
  >[],
  layout: StackLayout,
  client: Client,
): FindingArc[] {
  const centres = bandCentres({
    ...layout,
    sections: layout.sections.filter((s) => s.load !== 'excluded'),
  });
  const order = { a: 0, b: 1, context: 2 } as const;
  const arcs: FindingArc[] = [];
  for (const f of findings) {
    if (!f.clients.includes(client)) continue;
    const paths = [
      ...new Set(
        [...f.citations]
          .sort((x, y) => order[x.role] - order[y.role])
          .map((c) => c.path)
          .filter((p) => centres.has(p)),
      ),
    ];
    for (let i = 0; i < paths.length; i++) {
      for (let j = i + 1; j < paths.length; j++) {
        const a = paths[i] as string;
        const b = paths[j] as string;
        arcs.push({
          key: `ai:${f.id}:${a}\u0000${b}`,
          findingId: f.id,
          severity: f.severity,
          title: f.title,
          stale: f.state !== 'current',
          a,
          b,
          ya: centres.get(a) ?? 0,
          yb: centres.get(b) ?? 0,
        });
      }
    }
  }
  return arcs;
}

/** SVG path of an arc in the left gutter: from (x, ya) bulging left to (x, yb). */
export function arcPath(
  x: number,
  ya: number,
  yb: number,
  maxBulge: number,
  /** Smallest bulge; AI finding arcs use a wider one so they never hide a deterministic arc. */
  minBulge = 14,
): string {
  const span = Math.abs(yb - ya);
  if (span < 1) {
    const r = 9;
    return `M${x},${ya - 4} C${x - r * 2},${ya - 14} ${x - r * 2},${ya + 14} ${x},${ya + 4}`;
  }
  const bulge = Math.min(maxBulge, minBulge + span * 0.35);
  return `M${x},${ya} C${x - bulge},${ya} ${x - bulge},${yb} ${x},${yb}`;
}

export interface StackSummary {
  count: Record<ContextLoad, number>;
  bytes: Record<ContextLoad, number>;
  unverified: number;
}

export function stackSummary(response: ContextResponse, sizeOf: SizeLookup): StackSummary {
  const count = { always: 0, conditional: 0, excluded: 0 };
  const bytes = { always: 0, conditional: 0, excluded: 0 };
  let unverified = 0;
  for (const layer of response.layers) {
    count[layer.load]++;
    bytes[layer.load] += layerBytes(layer, sizeOf) ?? 0;
    if (!layer.verified) unverified++;
  }
  return { count, bytes, unverified };
}

/** `1.2 kB` / `512 B`. */
export function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} kB`;
}

/** Rough token estimate (≈ 4 bytes per token), compact: `~610`, `~6.1k`. */
export function formatTokens(bytes: number): string {
  const tokens = Math.max(1, Math.round(bytes / 4));
  return tokens < 1000 ? `~${tokens} tok` : `~${(tokens / 1000).toFixed(1)}k tok`;
}

/**
 * Directory choices: the computed stack dirs plus every ancestor directory of a graph file,
 * except tool folders (a segment starting with `.`, e.g. `.claude/skills/x`), sorted, root first.
 */
export function contextDirChoices(
  stackDirs: readonly string[],
  filePaths: readonly string[],
): string[] {
  const dirs = new Set<string>(['.', ...stackDirs]);
  for (const path of filePaths) {
    const parts = path.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      if (parts[i - 1]?.startsWith('.')) break;
      dirs.add(parts.slice(0, i).join('/'));
    }
  }
  return [...dirs].sort((a, b) => (a === '.' ? -1 : b === '.' ? 1 : a < b ? -1 : a > b ? 1 : 0));
}

/** Directory a node's context is shown for: an AGENTS.md / CLAUDE.md's own directory, else its file's. */
export function dirOfPath(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '.' : path.slice(0, i);
}
