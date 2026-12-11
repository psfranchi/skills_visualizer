import { describe, expect, it } from 'vitest';
import { MAX_LIST_ENTRIES, TriageSchema } from './schema';
import { applyTriage, emptyTriage, isStorableNote } from './triage';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const AT = '2026-12-11T10:00:00.000Z';

describe('applyTriage', () => {
  it('accepts, dismisses, reopens and notes one finding by id', () => {
    let t = applyTriage(emptyTriage(), { findingId: A, action: 'dismiss' }, AT);
    expect(t.entries).toEqual([{ findingId: A, state: 'dismissed', at: AT }]);
    t = applyTriage(t, { findingId: A, action: 'note', note: '  known, intended  ' }, AT);
    expect(t.entries).toEqual([
      { findingId: A, state: 'dismissed', note: 'known, intended', at: AT },
    ]);
    t = applyTriage(t, { findingId: A, action: 'accept' }, AT);
    expect(t.entries[0]).toMatchObject({ state: 'accepted', note: 'known, intended' });
    t = applyTriage(t, { findingId: A, action: 'reopen' }, AT);
    expect(t.entries[0]).toMatchObject({ state: 'open', note: 'known, intended' });
    // An open entry without a note is dropped.
    t = applyTriage(t, { findingId: A, action: 'note', note: '' }, AT);
    expect(t.entries).toEqual([]);
    expect(TriageSchema.safeParse(t).success).toBe(true);
  });

  it('keeps other findings and evicts the oldest non-live entries at the cap', () => {
    const entries = Array.from({ length: MAX_LIST_ENTRIES }, (_, i) => ({
      findingId: i.toString(16).padStart(64, '0'),
      state: 'dismissed' as const,
      at: `2026-12-11T10:${String(Math.floor(i / 600) % 60).padStart(2, '0')}:00.000Z`,
    }));
    const live = new Set([entries[0]?.findingId ?? '']);
    const t = applyTriage(
      { schemaVersion: 1, entries },
      { findingId: B, action: 'accept' },
      AT,
      live,
    );
    expect(t.entries).toHaveLength(MAX_LIST_ENTRIES);
    const ids = new Set(t.entries.map((e) => e.findingId));
    expect(ids.has(B)).toBe(true);
    expect(ids.has(entries[0]?.findingId ?? '')).toBe(true); // live: kept
    expect(ids.has(entries[1]?.findingId ?? '')).toBe(false); // oldest non-live: evicted
  });
});

describe('isStorableNote', () => {
  it.each([
    ['plain text\nwith lines\tand tabs', true],
    ['<b>markup is kept as text</b>', true],
    ['bell \u0007', false],
    ['zero​width', false],
    ['lone \ud800 surrogate', false],
  ])('%j → %s', (note, ok) => {
    expect(isStorableNote(note)).toBe(ok);
  });
});
