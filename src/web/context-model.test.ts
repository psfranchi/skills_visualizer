import { describe, expect, it } from 'vitest';
import type { ContextLayer, ContextResponse } from '../analysis/schema';
import { type GraphDiagnostic, MemoryFileSource } from '../core';
import { scan } from '../scanner';
import { CODEX_PROJECT_DOC_MAX_BYTES } from '../scanner/conflicts';
import {
  arcPath,
  BAND,
  bandCentres,
  bandHeight,
  conflictArcs,
  contextDirChoices,
  dirOfPath,
  findingArcs,
  formatTokens,
  groupLayers,
  layoutStack,
  otherPath,
  PAIR_CONFLICT_CODES,
  SCALE,
  SCALE_BYTES,
  SCALE_PX,
  SKILL_GROUP_MIN,
  stackSummary,
} from './context-model';

function layer(path: string, fields: Partial<ContextLayer> = {}): ContextLayer {
  return {
    path,
    nodeId: `n:${path}`,
    kind: 'instruction',
    activation: 'directory',
    load: 'always',
    verified: true,
    docRef: 'docs/supported-formats.md#x',
    ...fields,
  };
}

function skill(path: string, fields: Partial<ContextLayer> = {}): ContextLayer {
  return layer(path, {
    kind: 'skill',
    activation: 'on-demand',
    load: 'conditional',
    verified: false,
    note: 'activation undocumented',
    ...fields,
  });
}

function response(client: ContextResponse['client'], layers: ContextLayer[]): ContextResponse {
  return {
    schemaVersion: 1,
    client,
    dir: '.',
    layers,
    order: { verified: client === 'codex', docRef: 'docs/supported-formats.md#x', note: 'n' },
    notes: [],
  } as ContextResponse;
}

const sizes = (map: Record<string, number>) => (l: ContextLayer) => map[l.path] ?? null;

describe('groupLayers', () => {
  const skills = Array.from({ length: SKILL_GROUP_MIN }, (_, i) =>
    skill(`.claude/skills/s${i}/SKILL.md`),
  );
  const indexed = [layer('CLAUDE.md'), ...skills, skill('.agents/skills/x/SKILL.md')].map(
    (l, index) => ({ layer: l, index }),
  );

  it('folds a run of skills under one root into a group; short runs stay single', () => {
    const items = groupLayers(indexed);
    expect(items.map((i) => i.type)).toEqual(['layer', 'group', 'layer']);
    const group = items[1];
    expect(group?.type === 'group' && group.label).toBe('4 skills in .claude/skills/');
    expect(group?.type === 'group' && group.indices).toEqual([1, 2, 3, 4]);
  });

  it('lists the skills one by one once the group is expanded', () => {
    const key = (groupLayers(indexed)[1] as { key: string }).key;
    expect(groupLayers(indexed, new Set([key])).map((i) => i.type)).toEqual([
      'layer',
      'layer',
      'layer',
      'layer',
      'layer',
      'layer',
    ]);
  });
});

describe('bandHeight', () => {
  it('is linear in bytes, at least the minimum, cut at the maximum', () => {
    expect(bandHeight(1000, 0.1)).toEqual({ h: 100, cut: false });
    expect(bandHeight(10, 0.1)).toEqual({ h: BAND.min, cut: false });
    expect(bandHeight(null, 0.1)).toEqual({ h: BAND.min, cut: false });
    expect(bandHeight(1e6, 0.1)).toEqual({ h: BAND.max, cut: true });
  });

  it('uses one fixed scale: the Codex cap is SCALE_PX tall', () => {
    expect(SCALE_BYTES).toBe(CODEX_PROJECT_DOC_MAX_BYTES);
    expect(bandHeight(SCALE_BYTES / 4)).toEqual({ h: SCALE_PX / 4, cut: false });
    expect(BAND.max).toBeLessThan(SCALE_PX);
  });
});

describe('layoutStack', () => {
  it('orders sections always → on trigger → excluded on the fixed scale', () => {
    const r = response('claude', [
      layer('CLAUDE.md'),
      skill('.claude/skills/a/SKILL.md'),
      layer('AGENTS.md', { kind: 'import', activation: 'import', verified: false }),
      layer('old.md', { load: 'excluded' }),
    ]);
    const out = layoutStack(
      r,
      sizes({ 'CLAUDE.md': 8192, 'AGENTS.md': 4096, '.claude/skills/a/SKILL.md': 16384 }),
    );
    expect(out.scale).toBe(SCALE);
    expect(out.sections.map((s) => s.load)).toEqual(['always', 'conditional', 'excluded']);
    const always = out.sections[0];
    expect(always?.bands.map((b) => b.h)).toEqual([60, 30]);
    expect(always?.bytes).toBe(12_288);
    // Bands never overlap and keep the gap.
    const [a, b] = always?.bands ?? [];
    expect((b?.y ?? 0) - ((a?.y ?? 0) + (a?.h ?? 0))).toBe(BAND.gap);
    expect(out.sections[1]?.bands[0]?.h).toBe(120);
    expect(out.sections[2]?.bands[0]?.bytes).toBeNull();
    expect(out.cap).toBeNull();
  });

  it('the same file is the same height in every stack (no per-stack domain)', () => {
    const small = layoutStack(response('claude', [layer('CLAUDE.md')]), () => 4096);
    const big = layoutStack(
      response('claude', [layer('CLAUDE.md'), layer('AGENTS.md')]),
      sizes({ 'CLAUDE.md': 4096, 'AGENTS.md': 20_000 }),
    );
    expect(small.sections[0]?.bands[0]?.h).toBe(big.sections[0]?.bands[0]?.h);
    expect(small.sections[0]?.bands[0]?.h).toBe(Math.round(4096 * SCALE));
  });

  it('a group bigger than the maximum is cut and keeps its real size', () => {
    const skills = ['a', 'b', 'c', 'd', 'e'].map((n) => skill(`.claude/skills/${n}/SKILL.md`));
    const out = layoutStack(response('claude', skills), () => 10_000);
    const band = out.sections[0]?.bands[0];
    expect(band?.item.type).toBe('group');
    expect(band).toMatchObject({ bytes: 50_000, h: BAND.max, cut: true });
  });

  it('Codex at ≥ half the cap: the room left is a headroom slot and the cap line ends it', () => {
    const doc = 24_000;
    const r = response('codex', [layer('AGENTS.md', { bytes: doc })]);
    const out = layoutStack(r, () => null);
    const always = out.sections[0];
    const band = always?.bands[0];
    expect(band?.h).toBe(Math.round(doc * SCALE));
    expect(always?.headroom?.bytes).toBe(CODEX_PROJECT_DOC_MAX_BYTES - doc);
    expect(out.cap).toMatchObject({ known: true, approximate: false });
    expect(out.cap?.used).toBeCloseTo(doc / CODEX_PROJECT_DOC_MAX_BYTES);
    // In byte space: the cap sits SCALE_PX below the top of the first band.
    expect(out.cap?.y).toBe((band?.y ?? 0) + SCALE_PX + BAND.gap);
  });

  it('Codex counts sizes from the same source as the bands (listing when bytes is unset)', () => {
    const r = response('codex', [layer('AGENTS.md')]);
    const out = layoutStack(r, () => 20_000);
    expect(out.cap).toMatchObject({ counted: 20_000, known: true });
    expect(out.sections[0]?.headroom?.bytes).toBe(CODEX_PROJECT_DOC_MAX_BYTES - 20_000);
  });

  it('Codex with an unknown doc size: a lower bound, no headroom, no line', () => {
    const r = response('codex', [
      layer('AGENTS.md', { bytes: 20_000 }),
      layer('a/AGENTS.md', { verified: false }),
    ]);
    const out = layoutStack(r, () => null);
    expect(out.cap).toMatchObject({ counted: 20_000, known: false, y: null });
    expect(out.sections[0]?.headroom).toBeUndefined();
  });

  it('Codex over the cap: the line crosses the band that reaches it', () => {
    const r = response('codex', [
      layer('AGENTS.md', { bytes: 20_000 }),
      layer('a/AGENTS.md', { bytes: 20_000, verified: false }),
    ]);
    const out = layoutStack(r, () => null);
    const second = out.sections[0]?.bands[1];
    expect(out.sections[0]?.headroom).toBeUndefined();
    expect(out.cap?.used).toBeGreaterThan(1);
    const y = out.cap?.y ?? -1;
    expect(y).toBeGreaterThan(second?.y ?? 0);
    expect(y).toBeLessThan((second?.y ?? 0) + (second?.h ?? 0));
  });

  it('Codex: a band stretched to the minimum height makes the line approximate', () => {
    const r = response('codex', [
      layer('AGENTS.md', { bytes: 100 }),
      layer('a/AGENTS.md', { bytes: 20_000 }),
    ]);
    expect(layoutStack(r, () => null).cap).toMatchObject({ approximate: true });
  });

  it('Codex far below the cap: no line on screen, the share is still reported', () => {
    const out = layoutStack(response('codex', [layer('AGENTS.md', { bytes: 400 })]), () => null);
    expect(out.cap).toMatchObject({ y: null, counted: 400, known: true });
  });
});

describe('pair diagnostics from a real scan (scanner ↔ arcs contract)', () => {
  const PACKAGE = [
    '# API package',
    '',
    'The API package exposes the HTTP handlers for the service. Every handler validates its input',
    'with a schema before touching the database, returns typed errors, and logs the request id.',
    'Keep handlers thin: business logic belongs in the domain module next to them, and database',
    'access goes through the repository layer so tests can swap it for an in-memory fake.',
    '',
  ].join('\n');
  const RULES = [
    '- Run the full check suite before every commit and keep it green.',
    '- Keep functions small and name them after what they return.',
    '- Write a unit test for every bug fix before changing the code.',
  ].join('\n');
  const skillMd = (name: string, description: string) =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\nBody of ${name}.\n`;
  const files = new Map<string, string>([
    [
      'AGENTS.md',
      `# Project\n\n## Tooling\n\n- Never use npm, use pnpm for every install and script.\n${RULES}\n\n## Layout\n\nApplication code lives in \`src/\`. Packages live under \`packages/\`, each with its own guidance file that says how its tests run.\n`,
    ],
    ['packages/api/AGENTS.md', PACKAGE],
    ['packages/api/CLAUDE.md', PACKAGE],
    ['packages/web/AGENTS.md', PACKAGE.replace('The API package', 'The web package')],
    [
      '.cursor/rules/house.mdc',
      `---\ndescription: House style\nalwaysApply: true\n---\n\n${RULES}\n- Prefer named exports.\n`,
    ],
    [
      '.claude/skills/changelog-writer/SKILL.md',
      skillMd(
        'changelog-writer',
        'Draft changelog entries from merged pull requests and commit history for the next release.',
      ),
    ],
    [
      '.claude/skills/release-drafter/SKILL.md',
      skillMd(
        'release-drafter',
        'Draft changelog entries from merged pull requests and commit history for the next version.',
      ),
    ],
    [
      '.cursor/skills/release-notes/SKILL.md',
      skillMd(
        'release-notes',
        'Draft release notes from merged pull requests and commit history for the next version.',
      ),
    ],
  ]);

  it('every pair code names its other file in relatedPath, and the arc uses it', async () => {
    const encoded = new Map([...files].map(([k, v]) => [k, new TextEncoder().encode(v)]));
    const graph = await scan(new MemoryFileSource(encoded, { id: 'memory:contract' }));
    const pairs = graph.diagnostics.filter((d) => PAIR_CONFLICT_CODES.has(d.code));
    expect([...new Set(pairs.map((d) => d.code))].sort()).toEqual([...PAIR_CONFLICT_CODES].sort());
    for (const d of pairs) {
      expect(d.relatedPath, d.code).toBeDefined();
      expect(files.has(d.relatedPath as string), d.code).toBe(true);
      expect(d.relatedPath).not.toBe(d.path);
      const stack = response('claude', [
        layer(d.path as string),
        layer(d.relatedPath as string),
        layer('decoy.md'),
      ]);
      // A message naming a third stack file must not move the arc.
      const decoyed = { ...d, message: `${d.message} (see also decoy.md)` };
      const arcs = conflictArcs(
        [decoyed],
        layoutStack(stack, () => 500),
      );
      expect(
        arcs.map((a) => [a.a, a.b].sort()),
        d.code,
      ).toEqual([[d.path, d.relatedPath].sort()]);
    }
  });
});

describe('conflict arcs', () => {
  const r = response('cursor', [
    layer('AGENTS.md'),
    layer('packages/api/AGENTS.md'),
    layer('.cursor/rules/house.mdc', { kind: 'rule', activation: 'always-apply' }),
  ]);
  const out = layoutStack(r, () => 500);
  const diag = (path: string, code: string, message: string): GraphDiagnostic => ({
    code,
    message,
    severity: 'warning',
    path,
  });

  it('links two layers of the stack named by a pair diagnostic', () => {
    const arcs = conflictArcs(
      [
        diag(
          '.cursor/rules/house.mdc',
          'rule-duplicates-agents-md',
          'Always-apply rule shares 3 line(s) with AGENTS.md (lines ≥ 40 chars).',
        ),
        // The other side is not in this stack: no arc.
        diag(
          'packages/api/AGENTS.md',
          'duplicate-instruction',
          'Byte-identical to packages/api/CLAUDE.md; drift.',
        ),
        // Not a pair code.
        diag('AGENTS.md', 'codex-project-doc-cap', 'mentions packages/api/AGENTS.md'),
      ],
      out,
    );
    expect(arcs.map((a) => [a.a, a.b])).toEqual([['.cursor/rules/house.mdc', 'AGENTS.md']]);
    expect(arcs[0]?.ya).toBeGreaterThan(arcs[0]?.yb ?? Infinity);
  });

  it('otherPath matches whole paths only, preferring the longest', () => {
    const paths = ['AGENTS.md', 'packages/api/AGENTS.md', 'b.md'];
    expect(
      otherPath({ path: 'b.md', message: 'similar to packages/api/AGENTS.md (0.8).' }, paths),
    ).toBe('packages/api/AGENTS.md');
    expect(otherPath({ path: 'b.md', message: 'Byte-identical to AGENTS.md; x' }, paths)).toBe(
      'AGENTS.md',
    );
    expect(otherPath({ path: 'b.md', message: 'see XAGENTS.md' }, paths)).toBeNull();
    expect(otherPath({ path: 'AGENTS.md', message: 'AGENTS.md only' }, paths)).toBeNull();
  });

  it('arcPath bulges left, more for far-apart ends, within the gutter', () => {
    expect(arcPath(60, 10, 110, 40)).toBe('M60,10 C20,10 20,110 60,110');
    expect(arcPath(60, 10, 30, 50)).toBe('M60,10 C39,10 39,30 60,30');
    expect(arcPath(60, 40, 40, 50).startsWith('M60,36')).toBe(true);
  });
});

describe('summary and helpers', () => {
  it('counts layers and bytes per load, and unverified layers', () => {
    const r = response('claude', [
      layer('CLAUDE.md'),
      layer('AGENTS.md', { verified: false }),
      skill('.claude/skills/a/SKILL.md'),
    ]);
    expect(stackSummary(r, () => 100)).toEqual({
      count: { always: 2, conditional: 1, excluded: 0 },
      bytes: { always: 200, conditional: 100, excluded: 0 },
      unverified: 2,
    });
  });

  it('formats tokens compactly', () => {
    expect(formatTokens(400)).toBe('~100 tok');
    expect(formatTokens(24_233)).toBe('~6.1k tok');
  });

  it('offers stack dirs and ancestors of graph files, root first, no tool folders', () => {
    expect(
      contextDirChoices(
        ['packages/api'],
        ['src/web/App.tsx', '.claude/skills/a/SKILL.md', 'AGENTS.md'],
      ),
    ).toEqual(['.', 'packages/api', 'src', 'src/web']);
    expect(dirOfPath('AGENTS.md')).toBe('.');
    expect(dirOfPath('a/b/c.md')).toBe('a/b');
  });
});

describe('AI finding arcs (H4)', () => {
  const r = response('cursor', [
    layer('AGENTS.md'),
    layer('.cursor/rules/house.mdc', { kind: 'rule', activation: 'always-apply' }),
    layer('CLAUDE.md', { load: 'excluded' }),
  ]);
  const out = layoutStack(r, () => 500);
  const cite = (path: string, role: 'a' | 'b' | 'context') => ({
    path,
    contentHash: 'a'.repeat(64),
    quote: 'q',
    role,
    nodeId: `n:${path}`,
    start: { offset: 0, line: 1, column: 1 },
    end: { offset: 1, line: 1, column: 2 },
  });
  const finding = (
    id: string,
    clients: ('claude' | 'codex' | 'cursor')[],
    citations: ReturnType<typeof cite>[],
    state: 'current' | 'stale' = 'current',
  ) => ({ id: id.repeat(64), severity: 'warning' as const, title: id, state, clients, citations });

  it('joins the cited layers that are both in the stack; others are skipped', () => {
    const arcs = findingArcs(
      [
        finding(
          'f',
          ['cursor'],
          [cite('.cursor/rules/house.mdc', 'b'), cite('AGENTS.md', 'a'), cite('x.md', 'context')],
          'stale',
        ),
        finding('e', ['cursor'], [cite('AGENTS.md', 'a')]),
      ],
      out,
      'cursor',
    );
    expect(arcs).toHaveLength(1);
    expect(arcs[0]).toMatchObject({ a: 'AGENTS.md', b: '.cursor/rules/house.mdc', stale: true });
    expect(arcs[0]?.ya).toBeLessThan(arcs[0]?.yb ?? 0);
  });

  it('only draws findings that name the stack client, between layers it loads', () => {
    const pair = [cite('AGENTS.md', 'a'), cite('.cursor/rules/house.mdc', 'b')];
    expect(findingArcs([finding('c', ['claude', 'codex'], pair)], out, 'cursor')).toEqual([]);
    expect(bandCentres(out).has('CLAUDE.md')).toBe(true); // laid out, in the excluded section
    const excluded = [cite('AGENTS.md', 'a'), cite('CLAUDE.md', 'b')];
    expect(findingArcs([finding('d', ['cursor'], excluded)], out, 'cursor')).toEqual([]);
  });

  it('bows AI arcs wider than deterministic ones', () => {
    expect(arcPath(60, 10, 40, 60, 34)).not.toBe(arcPath(60, 10, 40, 60));
  });
});
