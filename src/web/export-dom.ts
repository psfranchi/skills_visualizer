import {
  inlineStyle,
  pngScale,
  SHAPE_STYLE_PROPS,
  sanitizeSvgTree,
  svgTextProblems,
  TEXT_STYLE_PROPS,
} from './export';
import { layoutBounds, type RenderCallbacks, type RenderInput, renderGraph } from './graph-render';

/**
 * Browser side of the export (UI5). The SVG is drawn by the SVG renderer into a detached,
 * off-screen copy (whatever the live renderer is), every visible element gets its computed
 * style inlined (so the current theme's tokens are baked in), hidden elements are dropped, and
 * the tree is sanitized and checked as text before it is handed out.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const MARGIN = 24;
const NOOP: RenderCallbacks = { onSelect: () => {}, onPin: () => {} };
/** Never rendered, but kept: tooltips and the marker / pattern definitions. */
const KEEP_HIDDEN = new Set(['title', 'desc', 'defs', 'marker', 'pattern']);
const TEXT = new Set(['text', 'tspan']);

export interface SvgExport {
  markup: string;
  width: number;
  height: number;
}

/** Inline computed styles and drop what is not displayed. */
function bakeStyles(svg: SVGSVGElement): void {
  const hidden: Element[] = [];
  const walk = (el: Element, inDefs: boolean) => {
    for (const child of Array.from(el.children)) {
      const name = child.localName;
      const defsLike = inDefs || name === 'defs' || name === 'marker' || name === 'pattern';
      if (!KEEP_HIDDEN.has(name) && !inDefs) {
        const cs = getComputedStyle(child);
        if (cs.display === 'none' || cs.visibility === 'hidden') {
          hidden.push(child);
          continue;
        }
      }
      if (name !== 'title' && name !== 'desc') {
        const cs = getComputedStyle(child);
        const props =
          name === 'g' ? ['opacity'] : TEXT.has(name) ? TEXT_STYLE_PROPS : SHAPE_STYLE_PROPS;
        const style = inlineStyle(props, (p) => cs.getPropertyValue(p));
        if (style) child.setAttribute('style', style);
        else child.removeAttribute('style');
      }
      walk(child, defsLike);
    }
  };
  walk(svg, false);
  for (const el of hidden) el.remove();
}

/**
 * The current graph (filters, collapse, selection, lens, annotations as shown) as a standalone
 * SVG of the whole layout, in the current theme. Throws if the result is not text-safe.
 */
export function renderExportSvg(live: SVGSVGElement, input: RenderInput): SvgExport {
  const bounds = layoutBounds(input.layout);
  if (!bounds) throw new Error('Nothing to export: the graph is empty.');
  const x0 = Math.floor(bounds.x - MARGIN);
  const y0 = Math.floor(bounds.y - MARGIN);
  const width = Math.ceil(bounds.w + MARGIN * 2);
  const height = Math.ceil(bounds.h + MARGIN * 2);
  const host = document.createElement('div');
  host.className = 'graph-export-host';
  host.style.width = `${width}px`;
  host.style.height = `${height}px`;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'graph-canvas graph-export');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  svg.setAttribute('viewBox', `${x0} ${y0} ${width} ${height}`);
  const defs = live.querySelector('defs')?.cloneNode(true);
  if (defs) svg.append(defs);
  const background = document.createElementNS(SVG_NS, 'rect');
  for (const [k, v] of [
    ['x', x0],
    ['y', y0],
    ['width', width],
    ['height', height],
  ] as const) {
    background.setAttribute(k, String(v));
  }
  const root = document.createElementNS(SVG_NS, 'g');
  svg.append(background, root);
  host.append(svg);
  document.body.append(host);
  try {
    renderGraph(root, { ...input, renderer: 'svg' }, { current: NOOP });
    // Fade-ins and the load-path flow are CSS animations: cancel them so the computed styles
    // are the resting ones (a fading node would otherwise export half transparent).
    for (const animation of svg.getAnimations({ subtree: true })) animation.cancel();
    bakeStyles(svg);
    // The canvas colour of the current theme, so the file looks like the screen.
    const canvas = getComputedStyle(svg).getPropertyValue('--canvas').trim();
    background.setAttribute(
      'style',
      inlineStyle(['fill'], () => canvas),
    );
    svg.removeAttribute('class');
    sanitizeSvgTree(svg);
    const markup = new XMLSerializer().serializeToString(svg);
    const problems = svgTextProblems(markup);
    if (problems.length > 0) throw new Error(`Export refused (${problems.join(', ')}).`);
    return { markup: `<?xml version="1.0" encoding="UTF-8"?>\n${markup}\n`, width, height };
  } finally {
    host.remove();
  }
}

/** Rasterizes an exported SVG at 2× (less when the canvas would exceed browser limits). */
export async function svgToPng(svg: SvgExport): Promise<Blob> {
  const scale = pngScale(svg.width, svg.height);
  const url = URL.createObjectURL(new Blob([svg.markup], { type: 'image/svg+xml' }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(svg.width * scale));
    canvas.height = Math.max(1, Math.round(svg.height * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('No 2D canvas available.');
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('PNG encoding failed.'))),
        'image/png',
      ),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Saves a blob through a temporary download link. */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
