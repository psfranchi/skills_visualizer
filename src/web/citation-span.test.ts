import { describe, expect, it } from 'vitest';
import { preparePacket } from '../analysis/packet';
import { validateFindings } from '../analysis/validate';
import { MemoryFileSource, sha256Hex } from '../core';
import { citationFocus, sourceDisplay } from './model';

// Exact span highlighting (H4): a citation validated by H3 opens the source with precisely the
// quoted text marked, including after astral characters (UTF-16 offsets) and a BOM.
const FILES = {
  'AGENTS.md': '﻿# Guide 🚀🚀\n\n- Never use npm, use pnpm for every install.\n',
  'CLAUDE.md': '# Notes ✨\n\nAlways use npm to install dependencies.\n',
};

describe('citation spans in the viewer', () => {
  it('highlight exactly the quoted text; a changed file shows as changed, never a wrong span', async () => {
    const source = new MemoryFileSource(FILES);
    const packet = await preparePacket(source, { toolVersion: '0.0.0', rubrics: [] });
    const hash = (p: string) => packet.index.inventory.find((e) => e.path === p)?.contentHash;
    const quotes = {
      'AGENTS.md': 'Never use npm, use pnpm for every install.',
      'CLAUDE.md': 'Always use npm to install dependencies.',
    };
    const result = await validateFindings(
      {
        schemaVersion: 1,
        packetId: packet.index.packetId,
        runId: 'run-1',
        producedBy: { client: 'claude' },
        coverage: { partsRead: packet.index.parts.map((p) => p.n) },
        findings: [
          {
            kind: 'contradiction',
            severity: 'error',
            title: 'npm',
            rationale: 'r',
            clients: ['claude'],
            rubricRefs: [],
            confidence: 0.9,
            citations: [
              {
                path: 'CLAUDE.md',
                contentHash: hash('CLAUDE.md'),
                quote: quotes['CLAUDE.md'],
                role: 'a',
              },
              {
                path: 'AGENTS.md',
                contentHash: hash('AGENTS.md'),
                quote: quotes['AGENTS.md'],
                role: 'b',
              },
            ],
          },
        ],
      },
      {
        index: packet.index,
        rubrics: [],
        read: (p) => source.read(p),
        now: '2026-12-11T10:00:00Z',
      },
    );
    if (!result.ok) throw new Error(result.reason);
    const [finding] = result.accepted;
    expect(finding?.citations).toHaveLength(2);
    for (const c of finding?.citations ?? []) {
      const raw = FILES[c.path as keyof typeof FILES];
      const file = {
        // `/api/file` serves the decoded text without the BOM (same as the scanner spans).
        text: raw.replace(/^﻿/, ''),
        hash: await sha256Hex(new TextEncoder().encode(raw)),
        redacted: false,
      };
      const display = sourceDisplay(file, citationFocus(c));
      expect(display.kind).toBe('highlight');
      if (display.kind === 'highlight')
        expect(display.parts?.match).toBe(quotes[c.path as keyof typeof quotes]);
      const edited = { ...file, hash: 'f'.repeat(64) };
      expect(sourceDisplay(edited, citationFocus(c)).kind).toBe('stale');
    }
  });
});
