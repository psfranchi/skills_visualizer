import { describe, expect, it } from 'vitest';
import type { AcceptedFinding } from '../analysis/schema';
import type { AgentGraph } from '../core';
import { MemoryFileSource } from '../core';
import { scan } from '../scanner';
import {
  exportFileName,
  exportFrame,
  formatBytes,
  graphJson,
  grayscaleCss,
  inlineStyle,
  PNG_MAX_AREA,
  PNG_MAX_SIDE,
  pngScale,
  pngSize,
  type SanitizeNode,
  SVG_ALLOWED_ATTRIBUTES,
  safeAttribute,
  safeDeclaration,
  safeStyleValue,
  sanitizeStyle,
  sanitizeSvgTree,
  svgTextProblems,
  withIntrinsicSize,
} from './export';

/** Tiny element double for the sanitizer. */
class El implements SanitizeNode {
  parent: El | null = null;
  attrs: { name: string; value: string }[];
  kids: El[] = [];
  constructor(
    readonly localName: string,
    attrs: Record<string, string> = {},
    kids: El[] = [],
  ) {
    this.attrs = Object.entries(attrs).map(([name, value]) => ({ name, value }));
    for (const k of kids) {
      k.parent = this;
      this.kids.push(k);
    }
  }
  get attributes() {
    return this.attrs;
  }
  get children() {
    return this.kids;
  }
  removeAttribute(name: string) {
    this.attrs = this.attrs.filter((a) => a.name !== name);
  }
  setAttribute(name: string, value: string) {
    this.removeAttribute(name);
    this.attrs.push({ name, value });
  }
  remove() {
    if (this.parent) this.parent.kids = this.parent.kids.filter((k) => k !== this);
  }
  /** Serialises enough to assert on. */
  toString(): string {
    const attrs = this.attrs.map((a) => ` ${a.name}="${a.value}"`).join('');
    return `<${this.localName}${attrs}>${this.kids.join('')}</${this.localName}>`;
  }
}

describe('sanitizeSvgTree', () => {
  it('keeps graph markup and drops script, foreign content, links and handlers', () => {
    const tree = new El('svg', { xmlns: 'http://www.w3.org/2000/svg', viewBox: '0 0 10 10' }, [
      new El('script', {}, []),
      new El('foreignObject', {}, [new El('div')]),
      new El('image', { href: 'https://example.test/x.png' }),
      new El('a', { href: 'javascript:alert(1)' }, [new El('rect')]),
      new El('style'),
      new El(
        'g',
        { class: 'node', tabindex: '0', role: 'button', 'aria-label': 'x', onclick: 'x()' },
        [
          new El('path', { d: 'M0,0', style: 'fill:#fff;stroke:rgb(1 2 3)' }),
          new El('path', { d: 'M1,1', style: 'fill:url(https://evil.test/p.svg#a)' }),
          new El('path', { d: 'M2,2', 'marker-end': 'url(#arrow)', 'data-node-id': 'n' }),
          new El('text', {}, [new El('tspan', { x: '1' })]),
          new El('animate', { attributeName: 'href' }),
        ],
      ),
    ]);
    const removed = sanitizeSvgTree(tree);
    const out = tree.toString();
    expect(removed).toBeGreaterThan(8);
    for (const banned of ['script', 'foreignObject', 'image', '<a', 'style>', 'animate']) {
      expect(out).not.toContain(banned);
    }
    for (const attr of ['onclick', 'tabindex', 'role=', 'aria-label', 'data-node-id', 'evil']) {
      expect(out).not.toContain(attr);
    }
    expect(out).toContain('marker-end="url(#arrow)"');
    expect(out).toContain('style="fill:#fff;stroke:rgb(1 2 3)"');
    expect(out).toContain('<tspan x="1">');
    expect(svgTextProblems(out)).toEqual([]);
  });

  it('refuses a root that is not svg', () => {
    expect(() => sanitizeSvgTree(new El('div'))).toThrow();
  });
});

describe('svgTextProblems', () => {
  it.each([
    ['<svg><script>x</script></svg>', 'script element'],
    ['<svg><foreignObject/></svg>', 'foreignObject'],
    ['<svg><use href="#a"/></svg>', 'disallowed element'],
    ['<svg><g onload="x()"/></svg>', 'event handler attribute'],
    ['<svg><image xlink:href="a.png"/></svg>', 'link or external reference'],
    ['<svg><path style="fill:url(data:image/png;base64,AA)"/></svg>', 'script or data URL'],
    ['<!DOCTYPE svg [<!ENTITY x "y">]><svg/>', 'doctype or entity'],
    [
      '<svg><path style="fill:url(https://x.test/a)"/></svg>',
      'non-local url: url(https://x.test/a)',
    ],
  ])('flags %s', (markup, problem) => {
    expect(svgTextProblems(markup)).toContain(problem);
  });

  it('ignores text content (escaped by the serializer, never markup)', () => {
    expect(
      svgTextProblems('<svg><title>Use javascript: and data: links; onload = x</title></svg>'),
    ).toEqual([]);
  });

  it('accepts local references (also XML-quoted)', () => {
    expect(
      svgTextProblems('<svg><path style="fill:url(&quot;#stale-hatch&quot;)"/></svg>'),
    ).toEqual([]);
  });
});

describe('styles', () => {
  it('only allows local url() and no script-ish CSS', () => {
    expect(safeStyleValue('url("#stale-hatch")')).toBe(true);
    expect(safeStyleValue('url(#a) none')).toBe(true);
    expect(safeStyleValue('url(https://x.test/a)')).toBe(false);
    expect(safeStyleValue('url(#a')).toBe(false);
    expect(safeStyleValue('expression(alert(1))')).toBe(false);
    expect(safeStyleValue('@import "x"')).toBe(false);
    expect(safeStyleValue('rgb(1 2 3 / 0.5)')).toBe(true);
  });

  it('inlines computed values, skipping defaults and unsafe ones', () => {
    const computed: Record<string, string> = {
      fill: 'rgb(255, 255, 255)',
      stroke: 'url(https://x.test/a)',
      opacity: '1',
      'stroke-width': '1.25px',
      'stroke-dasharray': 'none',
    };
    expect(
      inlineStyle(
        ['fill', 'stroke', 'opacity', 'stroke-width', 'stroke-dasharray'],
        (p) => computed[p] ?? '',
      ),
    ).toBe('fill:rgb(255, 255, 255);stroke-width:1.25px');
  });
});

describe('pngScale', () => {
  it('rasterizes at 2× unless the canvas would exceed browser limits', () => {
    expect(pngScale(1600, 1000)).toBe(2);
    const big = pngScale(20_000, 9_000);
    expect(20_000 * big).toBeLessThanOrEqual(PNG_MAX_SIDE + 1e-6);
    const huge = pngScale(12_000, 12_000);
    expect(12_000 * huge * 12_000 * huge).toBeLessThanOrEqual(PNG_MAX_AREA + 1);
  });
});

describe('sanitizeStyle', () => {
  it('keeps allowlisted declarations with plain values', () => {
    expect(
      sanitizeStyle(
        'fill:rgb(1, 2, 3);stroke:color(srgb 0.1 0.2 0.3 / 0.5);font-family:"Inter", system-ui',
      ),
    ).toBe('fill:rgb(1, 2, 3);stroke:color(srgb 0.1 0.2 0.3 / 0.5);font-family:"Inter", system-ui');
    expect(sanitizeStyle('fill:url(#hatch)')).toBe('fill:url(#hatch)');
  });

  it('drops other properties, escapes, remote urls and unparsable parts', () => {
    expect(sanitizeStyle('background-image:url(#a);fill:red')).toBe('fill:red');
    expect(sanitizeStyle('fill:u\\72l(https://x.test/a)')).toBe('');
    expect(sanitizeStyle('fill:url(https://x.test/a)')).toBe('');
    expect(sanitizeStyle('filter:url(#f);stroke:blue')).toBe('stroke:blue');
    expect(sanitizeStyle('fill:red}body{color:red')).toBe('');
    expect(sanitizeStyle('garbage;opacity:0.5;')).toBe('opacity:0.5');
    expect(safeDeclaration('fill', '')).toBe(false);
  });

  it('is applied to style attributes by the tree sanitizer', () => {
    const rect = new El('rect', { style: 'fill:red;behavior:url(x.htc);stroke:url(//x.test)' });
    sanitizeSvgTree(new El('svg', {}, [rect]));
    expect(rect.attrs).toEqual([{ name: 'style', value: 'fill:red' }]);
    const empty = new El('rect', { style: 'cursor:pointer' });
    sanitizeSvgTree(new El('svg', {}, [empty]));
    expect(empty.attrs).toEqual([]);
  });
});

describe('URL-capable presentation attributes', () => {
  const attacks = [
    'url(http://x.test/a.svg#p)',
    'url(https://x.test/a)',
    'url(//x.test/a)',
    'url(javascript:alert(1))',
    'url(data:image/svg+xml;base64,PHN2Zz4=)',
    'URL(http://x.test/a)',
    'Url(#a) ',
    'url (http://x.test/a)',
    'url(\t http://x.test/a )',
    'url("http://x.test/a")',
    "url('#a\\'x')",
    'u\\72l(http://x.test/a)',
    'url(#a) url(http://x.test/b)',
    'url(#a',
    'url(#a)\\',
    'red;fill:url(http://x.test/a)',
    'expression(alert(1))',
    'paint(worklet)',
  ];

  it.each([
    'fill',
    'stroke',
    'marker-start',
    'marker-end',
    'marker-mid',
    'filter',
    'clip-path',
    'mask',
  ])('%s keeps only local url(#id) and plain values', (name) => {
    for (const value of attacks) {
      const rect = new El('rect', { [name]: value });
      sanitizeSvgTree(new El('svg', {}, [rect]));
      expect(rect.attrs, `${name}=${value}`).toEqual(
        value === 'paint(worklet)' && SVG_ALLOWED_ATTRIBUTES.has(name) ? [{ name, value }] : [],
      );
    }
  });

  it('keeps the local references and colours the exporter writes', () => {
    expect(safeAttribute('fill', 'url(#hatch)')).toBe(true);
    expect(safeAttribute('marker-end', "url('#arrow-flow')")).toBe(true);
    expect(safeAttribute('stroke', 'rgb(1, 2, 3)')).toBe(true);
    expect(safeAttribute('fill', 'color(srgb 0.1 0.2 0.3 / 0.5)')).toBe(true);
    expect(safeAttribute('fill', '')).toBe(false);
    // Not exported at all, even when local.
    expect(safeAttribute('filter', 'url(#f)')).toBe(false);
    expect(safeAttribute('clip-path', 'url(#c)')).toBe(false);
    expect(safeAttribute('mask', 'url(#m)')).toBe(false);
  });

  it('refuses url() in geometry and id attributes', () => {
    expect(safeAttribute('d', 'M0 0 url(#a)')).toBe(false);
    expect(safeAttribute('transform', 'translate(1,2)')).toBe(true);
    expect(safeAttribute('id', 'a\\62 c')).toBe(false);
  });
});

describe('grayscaleCss', () => {
  it('turns colours into their grayscale(1) equivalent, alpha kept', () => {
    expect(grayscaleCss('rgb(255, 0, 0)')).toBe('rgb(54, 54, 54)');
    expect(grayscaleCss('rgba(0, 255, 0, 0.5)')).toBe('rgba(182, 182, 182, 0.5)');
    expect(grayscaleCss('rgb(10 20 30 / 0.4)')).toBe('rgba(19, 19, 19, 0.4)');
    expect(grayscaleCss('color(srgb 1 0 0 / 0.25)')).toBe(
      'color(srgb 0.2126 0.2126 0.2126 / 0.25)',
    );
  });

  it('leaves non-colour values alone', () => {
    expect(grayscaleCss('none')).toBe('none');
    expect(grayscaleCss('url(#hatch)')).toBe('url(#hatch)');
  });
});

describe('pngSize', () => {
  it('is twice the size for ordinary graphs', () => {
    expect(pngSize(1600, 1000)).toEqual({ width: 3200, height: 2000 });
    expect(pngSize(301, 157)).toEqual({ width: 602, height: 314 });
  });

  it('keeps the area cap after integer rounding (10,000 × 10,001)', () => {
    const { width, height } = pngSize(10_000, 10_001);
    expect(width * height).toBeLessThanOrEqual(PNG_MAX_AREA);
    expect(width).toBeLessThanOrEqual(PNG_MAX_SIDE);
    expect(height).toBeLessThanOrEqual(PNG_MAX_SIDE);
    expect(width * height).toBeGreaterThan(PNG_MAX_AREA * 0.999);
  });

  it('keeps both limits over a sweep of awkward sizes', () => {
    for (let w = 7_000; w < 40_000; w += 3_217) {
      for (let h = 999; h < 30_000; h += 4_111) {
        const out = pngSize(w, h);
        expect(out.width * out.height).toBeLessThanOrEqual(PNG_MAX_AREA);
        expect(Math.max(out.width, out.height)).toBeLessThanOrEqual(PNG_MAX_SIDE);
        expect(Math.min(out.width, out.height)).toBeGreaterThanOrEqual(1);
      }
    }
  });
});

describe('withIntrinsicSize', () => {
  const doc =
    '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20" viewBox="-5 -5 10 20"><rect width="3" height="4"/></svg>\n';

  it('sets the root size, keeps the viewBox and leaves children alone', () => {
    const out = withIntrinsicSize(doc, 40, 80);
    expect(out).toContain(
      '<svg width="40" height="80" xmlns="http://www.w3.org/2000/svg" viewBox="-5 -5 10 20">',
    );
    expect(out).toContain('<rect width="3" height="4"/>');
    expect(out.match(/width="/g)).toHaveLength(2);
  });

  it('refuses markup without an svg root or viewBox', () => {
    expect(() => withIntrinsicSize('<g/>', 1, 1)).toThrow();
    expect(() => withIntrinsicSize('<svg width="1" height="1"></svg>', 1, 1)).toThrow();
  });
});

describe('exportFrame', () => {
  it('fits the layout boxes plus the margin', () => {
    expect(exportFrame({ x: 0, y: 0, w: 100, h: 50 }, null, 24)).toEqual({
      x: -24,
      y: -24,
      width: 148,
      height: 98,
    });
  });

  it('grows to drawn geometry outside the boxes (AI arc marks, self-loops)', () => {
    const frame = exportFrame({ x: 0, y: 0, w: 100, h: 50 }, { x: -10, y: -60, w: 150, h: 70 }, 24);
    expect(frame).toEqual({ x: -34, y: -84, width: 198, height: 158 });
    // Never shrinks below the boxes, ignores unmeasurable geometry.
    expect(exportFrame({ x: 0, y: 0, w: 100, h: 50 }, { x: 10, y: 10, w: 1, h: 1 }, 0)).toEqual({
      x: 0,
      y: 0,
      width: 100,
      height: 50,
    });
    expect(exportFrame({ x: 0, y: 0, w: 1, h: 1 }, { x: Number.NaN, y: 0, w: 1, h: 1 }, 0)).toEqual(
      { x: 0, y: 0, width: 1, height: 1 },
    );
  });
});

describe('graphJson', () => {
  const SENTINEL = 'SENTINEL-NOT-A-SECRET-export-json-7f3a';
  const files = {
    'AGENTS.md': 'Use the [deploy skill](.claude/skills/deploy/SKILL.md).\n',
    'CLAUDE.md': '@AGENTS.md\n',
    '.claude/skills/deploy/SKILL.md': [
      '---',
      'name: deploy',
      `description: Deploys with token ${SENTINEL}`,
      `api_key: ${SENTINEL}`,
      '---',
      `Run deploy. api_key: ${SENTINEL}`,
      '',
    ].join('\n'),
  };
  /** A shown finding citing two scanned nodes, its free text and quote carrying the sentinel. */
  const finding = (graph: AgentGraph) => {
    const skill = graph.nodes.find((n) => n.kind === 'skill');
    const agents = graph.nodes.find((n) => n.id === 'instruction:AGENTS.md');
    if (!skill || !agents) throw new Error('fixture nodes missing');
    const cite = (nodeId: string, path: string, role: 'a' | 'b') => ({
      nodeId,
      path,
      role,
      contentHash: '0'.repeat(64),
      quote: `api_key: ${SENTINEL}`,
      start: { line: 4, column: 1, offset: 40 },
      end: { line: 4, column: 20, offset: 60 },
    });
    return {
      id: 'f'.repeat(64),
      kind: 'contradiction',
      severity: 'warning',
      state: 'current',
      title: `Skill leaks api_key: ${SENTINEL}`,
      rationale: `The skill sets api_key=${SENTINEL} in its frontmatter.`,
      clients: ['claude'],
      rubricRefs: [],
      confidence: 0.5,
      hosts: ['claude'],
      runIds: ['run-1'],
      validatedAt: '2026-12-11T00:00:00Z',
      citations: [cite(skill.id, skill.source?.path ?? '', 'a'), cite(agents.id, 'AGENTS.md', 'b')],
    } as unknown as AcceptedFinding;
  };

  it('never carries frontmatter secrets, with or without annotations', async () => {
    const graph = await scan(new MemoryFileSource(files));
    // The served graph does carry the raw frontmatter: the export must not.
    expect(JSON.stringify(graph)).toContain(SENTINEL);
    for (const annotations of [false, true]) {
      const text = await graphJson(graph, { annotations, findings: [finding(graph)] });
      expect(text).not.toContain(SENTINEL);
      expect(text).not.toContain('"frontmatter"');
      expect(text).not.toContain('"description"');
    }
  });

  it('keeps structure only, and no annotation edges or findings by default', async () => {
    const graph = await scan(new MemoryFileSource(files));
    const withServed = {
      ...graph,
      edges: [
        ...graph.edges,
        { ...graph.edges[0], id: 'annotation:x', relation: 'annotation', evidence: 'annotation' },
      ],
    } as AgentGraph;
    const out = JSON.parse(await graphJson(withServed, { annotations: false, findings: [] }));
    expect(out.format).toBe('skills-visualizer-graph-export');
    expect(out.nodes).toHaveLength(graph.nodes.length);
    expect(out.edges.map((e: { id: string }) => e.id)).toEqual(graph.edges.map((e) => e.id));
    expect(out.findings).toBeUndefined();
    expect(Object.keys(out.nodes[0]).sort()).toEqual(
      expect.arrayContaining(['engine', 'id', 'kind', 'name']),
    );
    for (const n of out.nodes) {
      expect(
        Object.keys(n).every((k) =>
          ['id', 'kind', 'name', 'engine', 'path', 'contentHash'].includes(k),
        ),
      ).toBe(true);
    }
  });

  it('derives annotation edges from the shown findings when asked', async () => {
    const graph = await scan(new MemoryFileSource(files));
    const f = finding(graph);
    const off = JSON.parse(await graphJson(graph, { annotations: true, findings: [] }));
    expect(off.edges.filter((e: { relation: string }) => e.relation === 'annotation')).toEqual([]);
    expect(off.findings).toEqual([]);
    const on = JSON.parse(await graphJson(graph, { annotations: true, findings: [f] }));
    const arcs = on.edges.filter((e: { relation: string }) => e.relation === 'annotation');
    expect(arcs).toHaveLength(1);
    expect([arcs[0].source, arcs[0].target].sort()).toEqual(
      f.citations.map((c) => c.nodeId).sort(),
    );
    expect(on.findings).toHaveLength(1);
    expect(on.findings[0].id).toBe(f.id);
    expect(on.findings[0].title).toContain('Skill leaks');
    expect(on.findings[0].citations[0]).not.toHaveProperty('quote');
  });
});

describe('exportFileName', () => {
  it('names the file after the repository and day, safely', () => {
    const day = new Date('2026-12-11T10:00:00Z');
    expect(exportFileName('my repo', 'svg', day)).toBe('skills-graph-my-repo-2026-12-11.svg');
    expect(exportFileName('../../etc', 'png', day)).toBe('skills-graph-etc-2026-12-11.png');
    expect(exportFileName('', 'json', day)).toBe('skills-graph-repo-2026-12-11.json');
  });
});

describe('formatBytes', () => {
  it('reads as B / KB / MB', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(35_286)).toBe('34.5 KB');
    expect(formatBytes(2_200_000)).toBe('2.1 MB');
  });
});
