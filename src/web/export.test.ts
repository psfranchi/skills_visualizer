import { describe, expect, it } from 'vitest';
import type { AgentGraph } from '../core';
import {
  exportFileName,
  formatBytes,
  graphJson,
  inlineStyle,
  PNG_MAX_AREA,
  PNG_MAX_SIDE,
  pngScale,
  type SanitizeNode,
  safeStyleValue,
  sanitizeSvgTree,
  svgTextProblems,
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

describe('graphJson', () => {
  const graph = {
    schemaVersion: 1,
    source: { id: 'local:repo' },
    nodes: [{ id: 'a' }, { id: 'b' }],
    edges: [
      { id: 'e1', source: 'a', target: 'b', relation: 'references', evidence: 'explicit' },
      { id: 'e2', source: 'a', target: 'b', relation: 'annotation', evidence: 'annotation' },
    ],
    diagnostics: [],
  } as unknown as AgentGraph;

  it('is the served graph without AI annotation edges by default', () => {
    const out = JSON.parse(graphJson(graph, { annotations: false, findings: [] }));
    expect(out.edges.map((e: { id: string }) => e.id)).toEqual(['e1']);
    expect(out.findings).toBeUndefined();
    expect(out.nodes).toEqual(graph.nodes);
    expect(out.source).toEqual(graph.source);
  });

  it('keeps annotations and adds the shown findings when asked', () => {
    const findings = [{ id: 'f1' }] as never[];
    const out = JSON.parse(graphJson(graph, { annotations: true, findings }));
    expect(out.edges).toHaveLength(2);
    expect(out.findings).toEqual([{ id: 'f1' }]);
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
