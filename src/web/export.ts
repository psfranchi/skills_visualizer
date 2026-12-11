import { type AnalysisGraph, analysisGraph, buildAliases } from '../analysis/analysis-graph';
import { annotationEdges } from '../analysis/merge';
import { redactText } from '../analysis/redact-text';
import type { AcceptedFinding } from '../analysis/schema';
import type { AgentGraph } from '../core';

/**
 * Export helpers (UI5): pure functions behind "Export SVG / PNG / graph JSON". The SVG is
 * rendered by the normal SVG renderer, its computed styles inlined, then sanitized here so the
 * file is plain, text-safe markup: no script, no event handlers, no external references.
 */

/** Elements an exported graph may contain (everything else is dropped with its subtree). */
export const SVG_ALLOWED_ELEMENTS: ReadonlySet<string> = new Set([
  'svg',
  'g',
  'defs',
  'marker',
  'pattern',
  'path',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'text',
  'tspan',
  'title',
  'desc',
]);

/** Attributes an exported element may keep (geometry, presentation, the inlined style). */
export const SVG_ALLOWED_ATTRIBUTES: ReadonlySet<string> = new Set([
  'xmlns',
  'version',
  'width',
  'height',
  'viewBox',
  'preserveAspectRatio',
  'transform',
  'd',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'dx',
  'dy',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'points',
  'id',
  'class',
  'style',
  'fill',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'opacity',
  'text-anchor',
  'dominant-baseline',
  'font-size',
  'font-family',
  'font-weight',
  'refX',
  'refY',
  'markerWidth',
  'markerHeight',
  'markerUnits',
  'orient',
  'patternUnits',
  'patternTransform',
  'marker-end',
  'marker-start',
]);

/** Inlined computed properties, per element (text properties only on text). */
export const SHAPE_STYLE_PROPS = [
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-opacity',
  'stroke-width',
  'stroke-dasharray',
  'stroke-linecap',
  'stroke-linejoin',
  'opacity',
] as const;

export const TEXT_STYLE_PROPS = [
  ...SHAPE_STYLE_PROPS,
  'font-family',
  'font-size',
  'font-weight',
  'paint-order',
  'dominant-baseline',
  'text-decoration-line',
] as const;

/** Defaults left out of the inlined style (shorter files). */
const DEFAULTS: Readonly<Record<string, readonly string[]>> = {
  'fill-opacity': ['1'],
  'stroke-opacity': ['1'],
  opacity: ['1'],
  'stroke-dasharray': ['none'],
  'stroke-linecap': ['butt'],
  'stroke-linejoin': ['miter'],
  'paint-order': ['normal'],
  'dominant-baseline': ['auto'],
  'text-decoration-line': ['none'],
};

/**
 * `url(...)` values allowed in an attribute or style: only fragment references into the same
 * document (`url(#id)`, optionally quoted).
 */
const LOCAL_URL = /^url\(\s*(["']?)#[\w.-]+\1\s*\)$/;

/** A CSS value is safe when every `url(...)` in it is local and it has no script-ish tokens. */
export function safeStyleValue(value: string): boolean {
  if (/expression\s*\(|javascript:|@import|behavior\s*:|-moz-binding|<|>|\\/i.test(value))
    return false;
  const urls = value.match(/url\s*\([^)]*\)/gi) ?? [];
  if (urls.some((u) => !LOCAL_URL.test(u))) return false;
  // A `url(` the regex above did not capture (unbalanced) is rejected too.
  return (value.match(/url\s*\(/gi)?.length ?? 0) === urls.length;
}

/**
 * Presentation attributes: CSS values, several of them able to reference a resource with
 * `url(...)`. They go through the same parsed check as `style` declarations
 * ({@link safeDeclaration}'s value rules): plain characters only, `url()` only to a local `#id`.
 */
export const PRESENTATION_ATTRIBUTES: ReadonlySet<string> = new Set([
  'fill',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'opacity',
  'text-anchor',
  'dominant-baseline',
  'font-size',
  'font-family',
  'font-weight',
  'marker-start',
  'marker-mid',
  'marker-end',
  'filter',
  'clip-path',
  'mask',
  'cursor',
]);

/** True when attribute `name="value"` may stay on an exported element. */
export function safeAttribute(name: string, value: string): boolean {
  if (!SVG_ALLOWED_ATTRIBUTES.has(name)) return false;
  if (PRESENTATION_ATTRIBUTES.has(name)) return safePresentationValue(value);
  // Geometry, ids and classes never need a resource reference.
  return safeStyleValue(value) && !/url\s*\(/i.test(value);
}

/** Properties an exported `style` attribute may declare (everything {@link inlineStyle} writes). */
export const STYLE_ALLOWED_PROPS: ReadonlySet<string> = new Set<string>(TEXT_STYLE_PROPS);

/**
 * Characters a declared value may use: words, numbers, colours, lists, functions, quoted font
 * names and the `/` of colour alpha. No backslash escapes, no `;`, `{`, `}`, `<`, `>`, `@`, `:`.
 */
const STYLE_VALUE = /^[\w\s#.,%()/'"+-]*$/;

/** A presentation value: plain characters ({@link STYLE_VALUE}), local `url(#id)` only. */
function safePresentationValue(value: string): boolean {
  return value.trim() !== '' && STYLE_VALUE.test(value) && safeStyleValue(value);
}

/** True when `prop: value` may appear in an exported `style` attribute. */
export function safeDeclaration(prop: string, value: string): boolean {
  return STYLE_ALLOWED_PROPS.has(prop) && safePresentationValue(value);
}

/**
 * A `style` attribute reduced to allowlisted declarations ({@link safeDeclaration}); anything
 * that does not parse as `prop: value` is dropped. Empty when nothing is left.
 */
export function sanitizeStyle(style: string): string {
  const out: string[] = [];
  for (const part of style.split(';')) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    const prop = part.slice(0, colon).trim().toLowerCase();
    const value = part.slice(colon + 1).trim();
    if (safeDeclaration(prop, value)) out.push(`${prop}:${value}`);
  }
  return out.join(';');
}

/** Inline `style` text for the computed values of `props` (defaults left out). */
export function inlineStyle(props: readonly string[], get: (prop: string) => string): string {
  const parts: string[] = [];
  for (const prop of props) {
    const value = get(prop).trim();
    if (value === '' || DEFAULTS[prop]?.includes(value)) continue;
    if (!safeDeclaration(prop, value)) continue;
    parts.push(`${prop}:${value}`);
  }
  return parts.join(';');
}

const gray = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const num = (v: string) => Number.parseFloat(v);
const round = (v: number, digits: number) => Number(v.toFixed(digits));

/**
 * A computed colour value with every `rgb()` / `rgba()` / `color(srgb …)` turned into its
 * `filter: grayscale(1)` equivalent (the filter's luminance matrix), alpha kept. The client
 * lens greys nodes with that filter; exports bake it into the colours, so any SVG viewer shows
 * it. Other text (`none`, `url(#…)`, keywords) is left as it is.
 */
export function grayscaleCss(value: string): string {
  return value
    .replace(/rgba?\(([^)]*)\)/gi, (match, body: string) => {
      const parts = body.split(/[\s,/]+/).filter(Boolean);
      const [r, g, b, a] = parts;
      if (r === undefined || g === undefined || b === undefined) return match;
      if ([r, g, b].some((p) => p.endsWith('%'))) return match;
      const y = Math.round(gray(num(r), num(g), num(b)));
      return a === undefined ? `rgb(${y}, ${y}, ${y})` : `rgba(${y}, ${y}, ${y}, ${a})`;
    })
    .replace(/color\(\s*srgb\s+([^)]*)\)/gi, (match, body: string) => {
      const [rgb, alpha] = body.split('/');
      const [r, g, b] = (rgb ?? '').trim().split(/\s+/);
      if (r === undefined || g === undefined || b === undefined) return match;
      const y = round(gray(num(r), num(g), num(b)), 4);
      return `color(srgb ${y} ${y} ${y}${alpha === undefined ? '' : ` / ${alpha.trim()}`})`;
    });
}

/** Minimal element interface the sanitizer walks (the DOM, or a test double). */
export interface SanitizeNode {
  readonly localName: string;
  readonly attributes: ArrayLike<{ name: string; value: string }>;
  readonly children: ArrayLike<SanitizeNode>;
  removeAttribute(name: string): void;
  setAttribute(name: string, value: string): void;
  remove(): void;
}

/**
 * Removes everything an exported SVG must not carry, in place: elements outside
 * {@link SVG_ALLOWED_ELEMENTS} (script, foreignObject, image, use, a, animation, style, …) with
 * their subtrees; attributes outside {@link SVG_ALLOWED_ATTRIBUTES} (event handlers, href,
 * tabindex, aria, data); attribute values with a non-local `url(...)` or script-ish tokens;
 * `style` declarations outside {@link STYLE_ALLOWED_PROPS} or with unsafe values.
 * Returns the number of removals.
 */
export function sanitizeSvgTree(root: SanitizeNode): number {
  let removed = 0;
  const visit = (el: SanitizeNode) => {
    for (const child of Array.from(el.children)) {
      if (!SVG_ALLOWED_ELEMENTS.has(child.localName)) {
        child.remove();
        removed++;
        continue;
      }
      visit(child);
    }
    for (const { name, value } of Array.from(el.attributes)) {
      if (name === 'style') {
        const clean = sanitizeStyle(value);
        if (clean === value) continue;
        el.removeAttribute(name);
        removed++;
        if (clean !== '') el.setAttribute(name, clean);
        continue;
      }
      if (!safeAttribute(name, value)) {
        el.removeAttribute(name);
        removed++;
      }
    }
  };
  if (!SVG_ALLOWED_ELEMENTS.has(root.localName)) throw new Error('export root must be an <svg>');
  visit(root);
  return removed;
}

/**
 * Final check on serialized markup (defence in depth after {@link sanitizeSvgTree}): returns
 * the problems found, empty when the text is safe to hand out. Only markup is checked, not text
 * content: a node description may well say "javascript:" or "onload=", and the serializer
 * escapes text, so it can never become markup.
 */
export function svgTextProblems(markup: string): string[] {
  const problems: string[] = [];
  if (/<!ENTITY|<!DOCTYPE|<\?xml-stylesheet/i.test(markup)) problems.push('doctype or entity');
  const tags = (markup.match(/<[^>]*>/g) ?? []).join('\n');
  const checks: [RegExp, string][] = [
    [/<script/i, 'script element'],
    [/<foreignObject/i, 'foreignObject'],
    [/<(image|use|a|iframe|object|embed|style|animate\w*|set)[\s/>]/i, 'disallowed element'],
    [/\son\w+\s*=/i, 'event handler attribute'],
    [/href\s*=/i, 'link or external reference'],
    [/javascript:|data:|@import/i, 'script or data URL'],
  ];
  for (const [pattern, label] of checks) if (pattern.test(tags)) problems.push(label);
  for (const url of tags.match(/url\([^)]*\)/gi) ?? []) {
    if (!LOCAL_URL.test(url.replace(/&quot;/g, '"'))) {
      problems.push(`non-local url: ${url.slice(0, 40)}`);
      break;
    }
  }
  return problems;
}

/** Largest PNG side and area (browsers refuse bigger canvases); the 2× scale shrinks to fit. */
export const PNG_MAX_SIDE = 16_384;
export const PNG_MAX_AREA = 120_000_000;

/** Raster scale for a `w` × `h` export: `preferred` (2×) unless the canvas would be too large. */
export function pngScale(w: number, h: number, preferred = 2): number {
  if (w <= 0 || h <= 0) return preferred;
  const bySide = PNG_MAX_SIDE / Math.max(w, h);
  const byArea = Math.sqrt(PNG_MAX_AREA / (w * h));
  return Math.min(preferred, bySide, byArea);
}

/**
 * Integer PNG size for a `w` × `h` export: {@link pngScale}, rounded down, then shrunk until
 * both limits hold for the rounded size too (side ≤ {@link PNG_MAX_SIDE}, area ≤
 * {@link PNG_MAX_AREA}).
 */
export function pngSize(w: number, h: number, preferred = 2): { width: number; height: number } {
  const scale = pngScale(w, h, preferred);
  let width = Math.max(1, Math.min(PNG_MAX_SIDE, Math.floor(w * scale + 1e-9)));
  let height = Math.max(1, Math.min(PNG_MAX_SIDE, Math.floor(h * scale + 1e-9)));
  while (width * height > PNG_MAX_AREA) {
    if (width >= height) width--;
    else height--;
  }
  return { width, height };
}

/**
 * The exported SVG with its root `width` / `height` set to the raster size, so the browser
 * decodes the image at that bounded size (never at a larger intrinsic one first); the
 * `viewBox` is kept, so the drawing scales to fit. Only the root `<svg>` tag is changed.
 */
export function withIntrinsicSize(markup: string, width: number, height: number): string {
  const open = /<svg\b[^>]*>/.exec(markup);
  if (!open) throw new Error('not an SVG document');
  if (!/\sviewBox="[^"]*"/.test(open[0])) throw new Error('the exported SVG has no viewBox');
  const tag = open[0]
    .replace(/\swidth="[^"]*"/, '')
    .replace(/\sheight="[^"]*"/, '')
    .replace(/^<svg\b/, `<svg width="${width}" height="${height}"`);
  return markup.slice(0, open.index) + tag + markup.slice(open.index + open[0].length);
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * The exported frame: the union of the layout boxes and the drawn geometry (edges, self-loops,
 * annotation arcs and their marks, labels), plus `margin` on every side, on whole pixels.
 */
export function exportFrame(
  layout: Rect,
  drawn: Rect | null,
  margin: number,
): { x: number; y: number; width: number; height: number } {
  let x1 = layout.x;
  let y1 = layout.y;
  let x2 = layout.x + layout.w;
  let y2 = layout.y + layout.h;
  if (drawn && [drawn.x, drawn.y, drawn.w, drawn.h].every(Number.isFinite)) {
    x1 = Math.min(x1, drawn.x);
    y1 = Math.min(y1, drawn.y);
    x2 = Math.max(x2, drawn.x + drawn.w);
    y2 = Math.max(y2, drawn.y + drawn.h);
  }
  const x = Math.floor(x1 - margin);
  const y = Math.floor(y1 - margin);
  return { x, y, width: Math.ceil(x2 + margin) - x, height: Math.ceil(y2 + margin) - y };
}

export interface GraphJsonOptions {
  /** Add annotation edges derived from the shown findings, and those findings. Off by default. */
  annotations: boolean;
  /** The findings the viewer shows (after filters, lens and dismissals). */
  findings?: readonly AcceptedFinding[];
}

/** A shown finding as exported: allowlisted fields, free text redacted, no verbatim quotes. */
export interface ExportedFinding {
  id: string;
  kind: string;
  severity: string;
  state: string;
  title: string;
  rationale: string;
  clients: string[];
  rubricRefs: string[];
  confidence: number;
  hosts: string[];
  citations: { nodeId: string; path: string; role: string; line: number; endLine: number }[];
}

/** The downloaded graph JSON: structure only (see {@link graphJson}). */
export interface GraphExport extends AnalysisGraph {
  format: 'skills-visualizer-graph-export';
  findings?: ExportedFinding[];
}

const isAnnotationEdge = (e: AgentGraph['edges'][number]) =>
  e.evidence === 'annotation' || e.relation === 'annotation';

function safeText(value: string): string {
  return redactText(value).text.replace(/[\r\n]+/g, ' ');
}

/**
 * The graph JSON download. An export-specific allowlist, the same one as the analysis graph
 * (H2): node ids, kinds, names, engine, path and content hash; edges; diagnostic code, severity,
 * path, node and line. Every repo-derived string is redacted, and ids / paths that look like
 * credentials are aliased. Raw frontmatter, descriptions, attributes and diagnostic messages
 * never leave the browser. AI annotation edges are left out, unless `annotations` is on: then
 * they are derived from the shown findings (exactly the arcs the viewer draws) and those
 * findings are added, with their free text redacted and without their verbatim quotes.
 */
export async function graphJson(graph: AgentGraph, options: GraphJsonOptions): Promise<string> {
  const findings = options.annotations ? (options.findings ?? []) : [];
  const base = graph.edges.filter((e) => !isAnnotationEdge(e));
  const full: AgentGraph = {
    ...graph,
    edges: options.annotations ? [...base, ...annotationEdges(findings, graph)] : base,
  };
  const aliases = await buildAliases(full);
  const out: GraphExport = {
    format: 'skills-visualizer-graph-export',
    ...analysisGraph(full, aliases),
  };
  if (options.annotations) {
    out.findings = findings.map((f) => ({
      id: f.id,
      kind: f.kind,
      severity: f.severity,
      state: f.state,
      title: safeText(f.title),
      rationale: safeText(f.rationale),
      clients: [...f.clients],
      rubricRefs: f.rubricRefs.map(safeText),
      confidence: f.confidence,
      hosts: f.hosts.map(safeText),
      citations: f.citations.map((c) => ({
        nodeId: aliases.id(c.nodeId),
        path: aliases.path(c.path),
        role: c.role,
        line: c.start.line,
        endLine: c.end.line,
      })),
    }));
  }
  return `${JSON.stringify(out, null, 2)}\n`;
}

export type ExportFormat = 'svg' | 'png' | 'json';

/** File size for the export status line (`512 B`, `34.5 KB`, `2.1 MB`). */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** `skills-graph-<repo>-<yyyy-mm-dd>.<ext>`, with the repository name reduced to safe characters. */
export function exportFileName(repo: string, format: ExportFormat, date: Date): string {
  const name =
    repo
      .replace(/[^\w.-]+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .slice(0, 60) || 'repo';
  const day = date.toISOString().slice(0, 10);
  return `skills-graph-${name}-${day}.${format}`;
}
