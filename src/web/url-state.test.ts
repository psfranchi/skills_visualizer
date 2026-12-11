import { describe, expect, it } from 'vitest';
import { defaultFilters, defaultFindingFilters } from './model';
import {
  ALL_CLUSTERS,
  boundViewport,
  compactCollapsed,
  decodeUrlState,
  defaultUrlState,
  encodeUrlState,
  historyKey,
  MAX_FIELD_CHARS,
  MAX_FRAGMENT_CHARS,
  MAX_URL_SCALE,
  type UrlState,
} from './url-state';

function full(): UrlState {
  return {
    view: 'context',
    client: 'codex',
    dir: 'packages/api web',
    selected: 'skill:.claude/skills/a b&c',
    filters: {
      search: 'pr review',
      kinds: new Set(['rule', 'skill']),
      engines: new Set(['claude', 'codex']),
      severities: new Set(['info', 'error']),
      showInferred: true,
      focusSelection: false,
    },
    collapsed: ['cluster:docs', 'cluster:.claude/skills'],
    zoom: { k: 0.4567, cx: 123.4, cy: -56.7 },
    annotations: true,
    lens: 'cursor',
    finding: 'f'.repeat(64),
    findingFilters: {
      severities: new Set(['error']),
      kinds: new Set(['conflict', 'duplicate']),
      agreement: 'agreed',
      showDismissed: true,
    },
  };
}

describe('URL state', () => {
  it('reads the view, context client and directory; invalid values fall back', () => {
    expect(decodeUrlState('#view=matrix').view).toBe('matrix');
    expect(decodeUrlState('#view=chord').view).toBe('graph');
    expect(decodeUrlState('#cl=cursor').client).toBe('cursor');
    expect(decodeUrlState('#cl=gemini').client).toBe('claude');
    for (const bad of ['../x', '/etc', 'a//b', 'a/./b', 'a/', 'a\\b', '']) {
      expect(decodeUrlState(`#dir=${encodeURIComponent(bad)}`).dir).toBe('.');
    }
    expect(decodeUrlState('#dir=src%2Fweb').dir).toBe('src/web');
  });

  it('pushes a history entry when the view, client or directory changes', () => {
    const base = defaultUrlState();
    expect(historyKey({ ...base, view: 'context' })).not.toBe(historyKey(base));
    expect(historyKey({ ...base, client: 'codex' })).not.toBe(historyKey(base));
    expect(historyKey({ ...base, dir: 'src' })).not.toBe(historyKey(base));
  });

  it('reads the AI annotation state (H4); invalid values fall back to off / none', () => {
    expect(decodeUrlState('#annotations=on')).toMatchObject({ annotations: true, lens: null });
    expect(decodeUrlState('#annotations=yes').annotations).toBe(false);
    expect(decodeUrlState('#lens=codex').lens).toBe('codex');
    expect(decodeUrlState('#lens=gemini').lens).toBeNull();
    expect(decodeUrlState(`#fnd=${'a'.repeat(64)}`).finding).toBe('a'.repeat(64));
    expect(decodeUrlState('#fnd=../x').finding).toBeNull();
    expect(decodeUrlState('#agree=maybe').findingFilters.agreement).toBe('all');
    expect([...decodeUrlState('#fsev=error,bogus').findingFilters.severities]).toEqual(['error']);
    // Nothing valid: the defaults, never an empty filter that hides every finding.
    const bad = decodeUrlState('#fsev=bogus&fkind=nope');
    expect(bad.findingFilters.severities).toEqual(defaultFindingFilters().severities);
    expect(bad.findingFilters.kinds).toEqual(defaultFindingFilters().kinds);
    // `-` is the explicit empty filter.
    expect(decodeUrlState('#fsev=-').findingFilters.severities.size).toBe(0);
    expect(encodeUrlState({ ...defaultUrlState(), annotations: true })).toBe('annotations=on');
    const base = defaultUrlState();
    expect(historyKey({ ...base, annotations: true })).not.toBe(historyKey(base));
    expect(historyKey({ ...base, lens: 'claude' })).not.toBe(historyKey(base));
  });

  it('writes nothing for the default view', () => {
    expect(encodeUrlState(defaultUrlState())).toBe('');
    expect(decodeUrlState('')).toEqual(defaultUrlState());
    expect(decodeUrlState('#')).toEqual(defaultUrlState());
  });

  it('round-trips every field (ids and search are escaped; zoom is rounded)', () => {
    const state = full();
    const hash = encodeUrlState(state);
    const back = decodeUrlState(`#${hash}`);
    expect(back.selected).toBe(state.selected);
    expect([back.view, back.client, back.dir]).toEqual(['context', 'codex', 'packages/api web']);
    expect(back.filters).toEqual(state.filters);
    expect(back.collapsed).toEqual(['cluster:.claude/skills', 'cluster:docs']);
    expect(back.zoom).toEqual({ k: 0.457, cx: 123, cy: -57 });
    // Stable: encoding the decoded state gives the same text.
    expect(encodeUrlState(back)).toBe(hash);
  });

  it('round-trips empty selections distinctly from defaults', () => {
    const state = defaultUrlState();
    state.filters = {
      ...defaultFilters(),
      kinds: new Set(),
      severities: new Set(),
      engines: new Set(),
    };
    const back = decodeUrlState(encodeUrlState(state));
    expect(back.filters.kinds.size).toBe(0);
    expect(back.filters.severities.size).toBe(0);
    expect(back.filters.engines).toEqual(new Set());
  });

  it('ignores unknown and invalid values', () => {
    const back = decodeUrlState(
      '#kind=skill,bogus&eng=cursor,claude,codex&sev=loud&z=0,1,2&col=evil&inf=yes&view=treemap',
    );
    expect([...back.filters.kinds]).toEqual(['skill']);
    expect(back.filters.engines).toBe('all');
    expect(back.filters.severities.size).toBe(0);
    expect(back.zoom).toBeNull();
    expect(back.collapsed).toEqual([]);
    expect(back.filters.showInferred).toBe(false);
    expect(back.view).toBe('graph');
    expect(decodeUrlState('#z=1,NaN,2').zoom).toBeNull();
  });

  it('rejects oversized fragments, fields and far-away zoom centres', () => {
    expect(decodeUrlState(`#sel=a&q=${'x'.repeat(MAX_FRAGMENT_CHARS)}`)).toEqual(defaultUrlState());
    expect(decodeUrlState(`#sel=${'a'.repeat(MAX_FIELD_CHARS + 1)}`).selected).toBeNull();
    const cols = Array.from({ length: 3000 }, (_, i) => `col=cluster:${i}`).join('&');
    expect(decodeUrlState(`#${cols}`).collapsed).toHaveLength(3000);
    expect(decodeUrlState(`#${cols}&${cols}&${cols}`)).toEqual(defaultUrlState());
    expect(decodeUrlState('#z=1,1e300,0').zoom).toBeNull();
    expect(decodeUrlState('#z=0.001,0,0').zoom).toBeNull();
    expect(decodeUrlState('#z=1,999999,-999999').zoom).toEqual({ k: 1, cx: 999999, cy: -999999 });
  });

  it('bounds a zoom centre to the layout plus one layout size', () => {
    const bounds = { x: 0, y: 0, w: 100, h: 50 };
    expect(boundViewport({ k: 1, cx: 50, cy: 25 }, bounds)).toEqual({ k: 1, cx: 50, cy: 25 });
    expect(boundViewport({ k: 500, cx: 1e5, cy: -1e5 }, bounds)).toEqual({
      k: MAX_URL_SCALE,
      cx: 200,
      cy: -50,
    });
  });

  it('keys history on selection / filters / collapse, not on search text or zoom', () => {
    const a = full();
    const b = { ...a, zoom: { k: 2, cx: 0, cy: 0 }, filters: { ...a.filters, search: 'other' } };
    expect(historyKey(a)).toBe(historyKey(b));
    expect(historyKey(a)).not.toBe(historyKey({ ...a, selected: null }));
    expect(historyKey(a)).not.toBe(historyKey({ ...a, collapsed: [] }));
  });
});

/** Small deterministic PRNG (mulberry32) for the property test. */
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('app-written URL state always reads back', () => {
  it('round-trips random reachable states (collapse all, long paths, many clusters)', () => {
    const random = rng(42);
    const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)] as T;
    const segment = () =>
      Array.from({ length: 1 + Math.floor(random() * 40) }, () => pick([...'abc-_.é /:&#%'])).join(
        '',
      );
    for (let round = 0; round < 60; round++) {
      // A cluster tree: each cluster's parent is an earlier one (or none).
      const count = pick([0, 1, 5, 40, 400, 6000]);
      const ids: string[] = [];
      const parent = new Map<string, string | null>();
      for (let i = 0; i < count; i++) {
        const p = i > 0 && random() < 0.7 ? pick(ids) : null;
        const id = `cluster:${p ? `${p.slice(8)}/` : ''}${segment()}${i}`.slice(0, 600);
        ids.push(id);
        parent.set(id, p);
      }
      const mode = pick(['none', 'all', 'some', 'most']);
      const collapsed = new Set(
        mode === 'all'
          ? ids
          : mode === 'none'
            ? []
            : ids.filter(() => random() < (mode === 'some' ? 0.2 : 0.95)),
      );
      const state: UrlState = {
        ...defaultUrlState(),
        selected: random() < 0.5 ? null : `skill:${segment().repeat(80)}`.slice(0, 4096),
        filters: { ...defaultFilters(), search: segment().repeat(100).slice(0, 4096) },
        collapsed: compactCollapsed(collapsed, ids, (id) => parent.get(id) ?? null),
        zoom: random() < 0.5 ? null : { k: 0.5, cx: 10, cy: -20 },
      };
      const text = encodeUrlState(state);
      expect(text.length).toBeLessThanOrEqual(MAX_FRAGMENT_CHARS);
      const back = decodeUrlState(text);
      expect(back.selected).toBe(state.selected);
      expect(back.filters.search).toBe(state.filters.search);
      expect(back.collapsed).toEqual([...state.collapsed].sort());
      expect(back.zoom).toEqual(state.zoom);
      if (mode === 'all' && count > 0) expect(state.collapsed).toEqual([ALL_CLUSTERS]);
    }
  });
});
