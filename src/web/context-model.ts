// View model of the context stack view (UI3): layer grouping, band sizing, the Codex cap line and
// conflict arcs. Pure (no DOM), so every number the view draws is unit-tested.
import type { Client, ContextLayer, ContextLoad, ContextResponse } from '../analysis/schema';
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
   * Tallest band; taller ones are cut and drawn with a break mark (the label keeps the size).
   * Equal to `target`, so always-loaded bands (the scale's domain) are never cut.
   */
  max: 360,
  /** Height the always-loaded section's byte domain is scaled to. */
  target: 360,
  /** Gap between bands (surface colour). */
  gap: 2,
  /**
   * Smallest byte domain: a stack this small fills the target height; smaller stacks stay short,
   * so a few hundred bytes never look like a heavy context.
   */
  minDomain: 4096,
  /** Space between sections (title row). */
  sectionGap: 40,
};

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
  /** y in the stack, or null when the cap lies beyond the drawn range. */
  y: number | null;
  /** Share of the cap the always-loaded project docs use (0–1+). */
  used: number;
  /** Known bytes counted toward the cap. */
  counted: number;
}

export interface StackLayout {
  sections: Section[];
  height: number;
  /** px per byte (shared by every section, so sizes compare across sections). */
  scale: number;
  cap: CapLine | null;
}

export type SizeLookup = (layer: ContextLayer) => number | null;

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
export function bandHeight(bytes: number | null, scale: number): { h: number; cut: boolean } {
  if (bytes === null || !Number.isFinite(bytes)) return { h: BAND.min, cut: false };
  const raw = bytes * scale;
  if (raw > BAND.max) return { h: BAND.max, cut: true };
  return { h: Math.max(BAND.min, Math.round(raw)), cut: false };
}

/** Codex project docs counted toward `project_doc_max_bytes` (always-loaded instructions / overrides). */
function capCounted(response: ContextResponse): number {
  let total = 0;
  for (const layer of response.layers) {
    if (layer.load !== 'always') continue;
    if (layer.kind !== 'instruction' && layer.kind !== 'override') continue;
    total += layer.bytes ?? 0;
  }
  return total;
}

/**
 * Lays out the stack: sections in {@link SECTIONS} order, bands top-down in stack order. The
 * scale maps the always-loaded bytes (at least {@link BAND.minDomain}; for Codex near its cap,
 * the cap) to {@link BAND.target} px; the same scale sizes every section.
 */
export function layoutStack(
  response: ContextResponse,
  sizeOf: SizeLookup,
  expanded: ReadonlySet<string> = new Set(),
): StackLayout {
  const indexed = response.layers.map((layer, index) => ({ layer, index }));
  const alwaysBytes = indexed
    .filter((l) => l.layer.load === 'always')
    .reduce((sum, l) => sum + (layerBytes(l.layer, sizeOf) ?? 0), 0);
  const counted = response.client === 'codex' ? capCounted(response) : 0;
  const capBytes = CODEX_PROJECT_DOC_MAX_BYTES;
  // Near the cap (≥ half of it) the domain reaches the cap so the line is on screen.
  const nearCap = response.client === 'codex' && counted >= capBytes / 2;
  const domain = Math.max(alwaysBytes, nearCap ? capBytes * 1.04 : 0, BAND.minDomain);
  const scale = BAND.target / domain;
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
    if (spec.load === 'always' && nearCap && counted < capBytes) {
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
  if (response.client === 'codex') {
    const always = sections.find((s) => s.load === 'always');
    cap = {
      bytes: capBytes,
      y: always && nearCap ? capY(always, capBytes) : null,
      used: counted / capBytes,
      counted,
    };
  }
  return { sections, height, scale, cap };
}

/**
 * y of the cap inside the always section, walking the counted project docs in order (min heights
 * make the stack non-linear): interpolated inside the band that crosses it, else the end of the
 * headroom drawn below the bands.
 */
function capY(section: Section, cap: number): number | null {
  let before = 0;
  for (const band of section.bands) {
    if (band.item.type !== 'layer') continue;
    const layer = band.item.layer;
    if (layer.kind !== 'instruction' && layer.kind !== 'override') continue;
    const bytes = layer.bytes ?? 0;
    if (bytes > 0 && before + bytes >= cap) {
      return band.y + Math.min(1, Math.max(0, (cap - before) / bytes)) * band.h;
    }
    before += bytes;
  }
  return section.headroom ? section.headroom.y + section.headroom.h : null;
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
 * The other file a pair diagnostic names: the longest stack path (other than its own) that occurs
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
    const other = otherPath(d, paths);
    if (other === null) continue;
    const yb = centres.get(other) as number;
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

/** SVG path of an arc in the left gutter: from (x, ya) bulging left to (x, yb). */
export function arcPath(x: number, ya: number, yb: number, maxBulge: number): string {
  const span = Math.abs(yb - ya);
  if (span < 1) {
    const r = 9;
    return `M${x},${ya - 4} C${x - r * 2},${ya - 14} ${x - r * 2},${ya + 14} ${x},${ya + 4}`;
  }
  const bulge = Math.min(maxBulge, 14 + span * 0.35);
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
