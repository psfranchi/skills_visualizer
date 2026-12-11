/**
 * Command palette search (`/` or Ctrl-K): jump to a file, run a command, change a filter.
 * Ranking prefers, in order: exact label, label prefix, a word start inside the label (after
 * space, `/`, `-`, `_`, `.`, `:`), any label substring, a match in the detail (path), and last a
 * fuzzy subsequence of the label. Every query word must match.
 */
export type PaletteGroup = 'command' | 'filter' | 'directory' | 'node';

export interface PaletteItem {
  id: string;
  group: PaletteGroup;
  label: string;
  /** Secondary text (path, current state); searched with a lower weight. */
  detail?: string;
  /** Extra search words (not shown). */
  keywords?: string;
}

const WORD_START = /[\s/\-_.:]/;

/** Score of one query word against one item; 0 = no match. */
export function wordScore(item: PaletteItem, word: string): number {
  const label = item.label.toLowerCase();
  if (label === word) return 1000;
  if (label.startsWith(word)) return 800 - Math.min(100, label.length - word.length);
  let index = label.indexOf(word);
  while (index > 0) {
    if (WORD_START.test(label[index - 1] as string)) return 600 - Math.min(100, index);
    index = label.indexOf(word, index + 1);
  }
  const anywhere = label.indexOf(word);
  if (anywhere >= 0) return 400 - Math.min(100, anywhere);
  const detail = `${item.detail ?? ''} ${item.keywords ?? ''}`.toLowerCase();
  if (detail.includes(word)) return 250;
  return subsequenceScore(label, word);
}

/** 1–150 for an in-order subsequence (tighter spans score higher), else 0. */
export function subsequenceScore(text: string, word: string): number {
  if (word.length < 2) return 0;
  let at = -1;
  let first = -1;
  for (const ch of word) {
    at = text.indexOf(ch, at + 1);
    if (at < 0) return 0;
    if (first < 0) first = at;
  }
  const span = at - first + 1;
  return Math.max(1, Math.round(150 * (word.length / span)));
}

const GROUP_ORDER: Record<PaletteGroup, number> = { command: 0, filter: 1, directory: 2, node: 3 };

/** Items matching `query`, best first; with a blank query, the items in group order. */
export function rankPalette(
  items: readonly PaletteItem[],
  query: string,
  limit = 60,
): PaletteItem[] {
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== '');
  if (words.length === 0) {
    return [...items].sort((a, b) => GROUP_ORDER[a.group] - GROUP_ORDER[b.group]).slice(0, limit);
  }
  const scored: { item: PaletteItem; score: number }[] = [];
  for (const item of items) {
    let total = 0;
    for (const word of words) {
      const s = wordScore(item, word);
      if (s === 0) {
        total = 0;
        break;
      }
      total += s;
    }
    if (total > 0) scored.push({ item, score: total });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.item.label.length - b.item.label.length ||
      GROUP_ORDER[a.item.group] - GROUP_ORDER[b.item.group] ||
      a.item.label.localeCompare(b.item.label) ||
      a.item.id.localeCompare(b.item.id),
  );
  return scored.slice(0, limit).map((s) => s.item);
}

/** True when a key press should open the palette (not while typing in a field or editor). */
export function opensPalette(
  event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean },
  target: {
    tagName?: string;
    isContentEditable?: boolean;
    closest?: (s: string) => unknown;
  } | null,
): boolean {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
    return true;
  }
  if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey) return false;
  const tag = target?.tagName?.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return false;
  if (target?.isContentEditable) return false;
  if (target?.closest?.('.cm-editor')) return false;
  return true;
}
