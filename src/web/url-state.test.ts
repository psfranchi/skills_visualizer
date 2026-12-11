import { describe, expect, it } from 'vitest';
import { defaultFilters } from './model';
import {
  decodeUrlState,
  defaultUrlState,
  encodeUrlState,
  historyKey,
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

  it('keys history on selection / filters / collapse, not on search text or zoom', () => {
    const a = full();
    const b = { ...a, zoom: { k: 2, cx: 0, cy: 0 }, filters: { ...a.filters, search: 'other' } };
    expect(historyKey(a)).toBe(historyKey(b));
    expect(historyKey(a)).not.toBe(historyKey({ ...a, selected: null }));
    expect(historyKey(a)).not.toBe(historyKey({ ...a, collapsed: [] }));
  });
});
