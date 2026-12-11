import { describe, expect, it } from 'vitest';
import {
  opensPalette,
  type PaletteItem,
  rankPalette,
  subsequenceScore,
  wordScore,
} from './palette';

const items: PaletteItem[] = [
  { id: 'n1', group: 'node', label: 'pr-review', detail: '.claude/skills/pr-review/SKILL.md' },
  { id: 'n2', group: 'node', label: 'review-log.md', detail: 'docs/experiment/review-log.md' },
  { id: 'n3', group: 'node', label: 'reviewer', detail: '.claude/agents/reviewer.md' },
  { id: 'n4', group: 'node', label: 'AGENTS.md', detail: 'AGENTS.md' },
  { id: 'c1', group: 'command', label: 'Toggle theme', keywords: 'dark light mode' },
  { id: 'f1', group: 'filter', label: 'Only kind: skill' },
  {
    id: 'n5',
    group: 'node',
    label: 'stack-commands',
    detail: '.agents/skills/stack-commands/SKILL.md',
  },
];

const ids = (query: string) => rankPalette(items, query).map((i) => i.id);

describe('palette ranking', () => {
  it('ranks exact > prefix > word start > substring', () => {
    expect(ids('reviewer')[0]).toBe('n3');
    expect(ids('review')).toEqual(['n3', 'n2', 'n1']);
    expect(wordScore(items[0] as PaletteItem, 'review')).toBeGreaterThan(400);
  });

  it('searches details and keywords with a lower weight', () => {
    expect(ids('dark')).toEqual(['c1']);
    expect(ids('experiment')).toEqual(['n2']);
  });

  it('requires every word and allows fuzzy subsequences', () => {
    expect(ids('only skill')).toEqual(['f1']);
    expect(ids('stkcmd')).toEqual(['n5']);
    expect(ids('zzz')).toEqual([]);
    expect(subsequenceScore('stack-commands', 'sc')).toBeGreaterThan(0);
    expect(subsequenceScore('abc', 'x')).toBe(0);
  });

  it('lists commands first for a blank query and honours the limit', () => {
    expect(ids('')[0]).toBe('c1');
    expect(rankPalette(items, '', 2)).toHaveLength(2);
  });
});

describe('opensPalette', () => {
  const key = (
    k: string,
    mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {},
  ) => ({
    key: k,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    ...mods,
  });

  it('opens on Ctrl/Cmd-K anywhere and on / outside text fields', () => {
    expect(opensPalette(key('k', { ctrlKey: true }), { tagName: 'INPUT' })).toBe(true);
    expect(opensPalette(key('K', { metaKey: true }), null)).toBe(true);
    expect(opensPalette(key('/'), { tagName: 'svg' })).toBe(true);
    expect(opensPalette(key('/'), { tagName: 'INPUT' })).toBe(false);
    expect(opensPalette(key('/'), { tagName: 'DIV', isContentEditable: true })).toBe(false);
    expect(opensPalette(key('/'), { tagName: 'DIV', closest: () => ({}) })).toBe(false);
    expect(opensPalette(key('k'), null)).toBe(false);
  });
});
