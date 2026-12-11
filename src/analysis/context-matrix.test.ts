import { describe, expect, it } from 'vitest';
import { isSecretBearingPath, MemoryFileSource } from '../core';
import { scan } from '../scanner';
import { loadFixture } from '../test-support/fixtures';
import { contextMatrix, foldLayer } from './context-matrix';
import { contextInputs } from './context-stack';
import { type ContextLayer, ContextMatrixResponseSchema } from './schema';

async function matrixOf(source: MemoryFileSource) {
  return contextMatrix(await contextInputs(await scan(source), source));
}

function layer(fields: Partial<ContextLayer>): ContextLayer {
  return {
    path: 'AGENTS.md',
    kind: 'instruction',
    activation: 'directory',
    load: 'always',
    verified: true,
    docRef: 'docs/supported-formats.md#codex',
    ...fields,
  };
}

describe('foldLayer', () => {
  const empty = { load: 'none', verified: false, dirs: 0 } as const;

  it('keeps the strongest load and counts directories at that load only', () => {
    let cell = foldLayer(empty, layer({ load: 'excluded', verified: true }));
    expect(cell).toEqual({ load: 'excluded', verified: true, dirs: 1 });
    cell = foldLayer(cell, layer({ load: 'conditional', verified: false, note: 'n' }));
    expect(cell).toEqual({ load: 'conditional', verified: false, dirs: 1, note: 'n' });
    cell = foldLayer(cell, layer({ load: 'excluded' }));
    expect(cell).toEqual({ load: 'conditional', verified: false, dirs: 1, note: 'n' });
    cell = foldLayer(cell, layer({ load: 'always' }));
    expect(cell).toEqual({ load: 'always', verified: true, dirs: 1 });
  });

  it('is verified only when every directory at the winning load is (either order)', () => {
    const unverified = layer({ verified: false, note: 'why' });
    const verified = layer({ verified: true });
    expect(foldLayer(foldLayer(empty, unverified), verified)).toEqual({
      load: 'always',
      verified: false,
      dirs: 2,
      note: 'why',
    });
    expect(foldLayer(foldLayer(empty, verified), unverified)).toEqual({
      load: 'always',
      verified: false,
      dirs: 2,
      note: 'why',
    });
    expect(foldLayer(foldLayer(empty, verified), verified)).toEqual({
      load: 'always',
      verified: true,
      dirs: 2,
    });
  });
});

describe('contextMatrix', () => {
  it('aggregates every stack directory per client (conflicts-basic)', async () => {
    const m = ContextMatrixResponseSchema.parse(await matrixOf(loadFixture('conflicts-basic')));
    expect(m.dirs).toEqual(['.', 'packages/api', 'packages/web']);
    const row = (path: string) => m.rows.find((r) => r.path === path);
    expect(row('AGENTS.md')?.cells).toEqual({
      claude: { load: 'none', verified: false, dirs: 0 },
      codex: { load: 'always', verified: true, dirs: 3 },
      cursor: { load: 'always', verified: true, dirs: 3 },
    });
    expect(row('CLAUDE.md')?.cells.claude.load).toBe('always');
    expect(row('packages/api/AGENTS.md')?.cells.codex.dirs).toBe(1);
    expect(row('.cursor/rules/house-style.mdc')?.cells.cursor.verified).toBe(false);
    // Sizes come from the listing.
    expect(row('AGENTS.md')?.bytes).toBeGreaterThan(0);
    expect(m.rows.map((r) => r.path)).toEqual([...m.rows.map((r) => r.path)].sort());
    expect(m.orderVerified).toEqual({ claude: false, codex: true, cursor: false });
    expect(m.truncated).toBe(false);
  });

  it('keeps context files no client loads, and marks imports', async () => {
    const m = await matrixOf(
      new MemoryFileSource(
        {
          'CLAUDE.md': '# Claude\n\n@docs/extra.md\n',
          'docs/extra.md': '# Extra\n',
          '.cursor/rules/py.mdc': '---\nglobs: "**/*.py"\nalwaysApply: false\n---\nPython.\n',
        },
        { id: 'memory:matrix' },
      ),
    );
    const extra = m.rows.find((r) => r.path === 'docs/extra.md');
    expect(extra?.kind).toBe('import');
    expect(extra?.cells.claude).toMatchObject({ load: 'always', verified: false });
    const rule = m.rows.find((r) => r.path === '.cursor/rules/py.mdc');
    expect(rule?.cells.cursor.load).toBe('none');
  });

  it('never lists or sizes a secret-bearing file', async () => {
    const m = await matrixOf(
      new MemoryFileSource(
        { 'CLAUDE.md': '# Claude\n\n@.env\n', '.env': 'TOKEN=SENTINEL-NOT-A-SECRET-1\n' },
        { id: 'memory:matrix-secret' },
      ),
    );
    expect(m.rows.some((r) => isSecretBearingPath(r.path))).toBe(false);
    expect(JSON.stringify(m)).not.toContain('SENTINEL');
  });
});
