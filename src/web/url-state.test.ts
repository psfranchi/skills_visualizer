import { describe, expect, it } from 'vitest';
import { defaultFilters } from './model';
import {
  boundViewport,
  decodeUrlState,
  defaultUrlState,
  encodeUrlState,
  historyKey,
  MAX_COLLAPSED,
  MAX_FIELD_CHARS,
  MAX_FRAGMENT_CHARS,
  MAX_URL_SCALE,
  type UrlState,
} from './url-state';

function full(): UrlState {
  return {
    view: 'graph',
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
  };
}

describe('URL state', () => {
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
      '#kind=skill,bogus&eng=cursor,claude,codex&sev=loud&z=0,1,2&col=evil&inf=yes&view=matrix',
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
    const many = Array.from({ length: MAX_COLLAPSED + 50 }, (_, i) => `col=cluster:${i}`).join('&');
    expect(decodeUrlState(`#${many}`).collapsed).toHaveLength(MAX_COLLAPSED);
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
