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
  if (/expression\s*\(|javascript:|@import|behavior\s*:|-moz-binding|<|>/i.test(value))
    return false;
  const urls = value.match(/url\([^)]*\)/gi) ?? [];
  if (urls.some((u) => !LOCAL_URL.test(u))) return false;
  // A `url(` the regex above did not capture (unbalanced) is rejected too.
  return (value.match(/url\(/gi)?.length ?? 0) === urls.length;
}

/** Inline `style` text for the computed values of `props` (defaults left out). */
export function inlineStyle(props: readonly string[], get: (prop: string) => string): string {
  const parts: string[] = [];
  for (const prop of props) {
    const value = get(prop).trim();
    if (value === '' || DEFAULTS[prop]?.includes(value)) continue;
    if (!safeStyleValue(value)) continue;
    parts.push(`${prop}:${value}`);
  }
  return parts.join(';');
}

/** Minimal element interface the sanitizer walks (the DOM, or a test double). */
export interface SanitizeNode {
  readonly localName: string;
  readonly attributes: ArrayLike<{ name: string; value: string }>;
  readonly children: ArrayLike<SanitizeNode>;
  removeAttribute(name: string): void;
  remove(): void;
}

/**
 * Removes everything an exported SVG must not carry, in place: elements outside
 * {@link SVG_ALLOWED_ELEMENTS} (script, foreignObject, image, use, a, animation, style, …) with
 * their subtrees; attributes outside {@link SVG_ALLOWED_ATTRIBUTES} (event handlers, href,
 * tabindex, aria, data); attribute values with a non-local `url(...)` or script-ish tokens.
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
      const allowed = SVG_ALLOWED_ATTRIBUTES.has(name) && safeStyleValue(value);
      if (!allowed) {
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

export interface GraphJsonOptions {
  /** Keep AI annotation edges and add the shown findings. Off by default. */
  annotations: boolean;
  findings?: readonly AcceptedFinding[];
}

/**
 * The served graph as JSON. It is already the public, redacted graph the API serves (secret-
 * bearing files are never read; MCP values are redacted by the scanner), so nothing is added
 * from the browser beyond, when asked, the findings the viewer shows. AI annotation edges
 * (evidence `annotation`) are left out unless annotations are included.
 */
export function graphJson(graph: AgentGraph, options: GraphJsonOptions): string {
  const keepEdge = (e: AgentGraph['edges'][number]) =>
    options.annotations || (e.evidence !== 'annotation' && e.relation !== 'annotation');
  const out: Record<string, unknown> = { ...graph, edges: graph.edges.filter(keepEdge) };
  if (options.annotations && options.findings) out.findings = options.findings;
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
