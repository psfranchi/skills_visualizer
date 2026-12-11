import { describe, expect, it } from 'vitest';
import type { ContextLayer, ContextResponse } from '../analysis/schema';
import type { GraphDiagnostic } from '../core';
import { CODEX_PROJECT_DOC_MAX_BYTES } from '../scanner/conflicts';
import {
  arcPath,
  BAND,
  bandHeight,
  conflictArcs,
  contextDirChoices,
  dirOfPath,
  formatTokens,
  groupLayers,
  layoutStack,
  otherPath,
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
});

describe('layoutStack', () => {
  it('orders sections always → on trigger → excluded and scales always bytes to the target', () => {
    const r = response('claude', [
      layer('CLAUDE.md'),
      skill('.claude/skills/a/SKILL.md'),
      layer('AGENTS.md', { kind: 'import', activation: 'import', verified: false }),
      layer('old.md', { load: 'excluded' }),
    ]);
    const out = layoutStack(
      r,
      sizes({ 'CLAUDE.md': 6000, 'AGENTS.md': 2000, '.claude/skills/a/SKILL.md': 4000 }),
    );
    expect(out.sections.map((s) => s.load)).toEqual(['always', 'conditional', 'excluded']);
    const always = out.sections[0];
    expect(always?.bands.map((b) => b.h)).toEqual([270, 90]);
    expect(always?.bytes).toBe(8000);
    // Bands never overlap and keep the gap.
    const [a, b] = always?.bands ?? [];
    expect((b?.y ?? 0) - ((a?.y ?? 0) + (a?.h ?? 0))).toBe(BAND.gap);
    // Same scale below: 4000 bytes → 180 px.
    expect(out.sections[1]?.bands[0]?.h).toBe(180);
    expect(out.sections[2]?.bands[0]?.bytes).toBeNull();
    expect(out.cap).toBeNull();
  });

  it('a small stack stays short (minimum byte domain)', () => {
    const out = layoutStack(response('claude', [layer('CLAUDE.md')]), () => BAND.minDomain / 4);
    expect(out.sections[0]?.bands[0]?.h).toBe(BAND.target / 4);
  });

  it('Codex near the cap: the domain reaches the cap and the room left is a headroom slot', () => {
    const doc = 24_000;
    const r = response('codex', [layer('AGENTS.md', { bytes: doc })]);
    const out = layoutStack(r, () => null);
    const always = out.sections[0];
    const band = always?.bands[0];
    expect(band?.cut).toBe(false);
    expect(always?.headroom?.bytes).toBe(CODEX_PROJECT_DOC_MAX_BYTES - doc);
    expect(out.cap?.used).toBeCloseTo(doc / CODEX_PROJECT_DOC_MAX_BYTES);
    expect(out.cap?.y).toBe((always?.headroom?.y ?? 0) + (always?.headroom?.h ?? 0));
    // The cap lies at the cap's share of the target height (no min-height distortion here).
    expect(out.cap?.y ?? 0).toBeGreaterThan((band?.y ?? 0) + (band?.h ?? 0));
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

  it('Codex far below the cap: no line on screen, the share is still reported', () => {
    const out = layoutStack(response('codex', [layer('AGENTS.md', { bytes: 400 })]), () => null);
    expect(out.cap).toMatchObject({ y: null, counted: 400 });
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
