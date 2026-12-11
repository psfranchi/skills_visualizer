import { describe, expect, it } from 'vitest';
import { MemoryFileSource } from '../core';
import { CODEX_PROJECT_DOC_MAX_BYTES, MAX_DIAGNOSTICS_PER_CODE } from './conflicts';
import { scan } from './scan';

describe('scan: conflict checks', () => {
  it('stays bounded on a large generated catalog', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 2000; i++) {
      const name = `skill-${String(i).padStart(5, '0')}`;
      files[`.agents/skills/${name}/SKILL.md`] =
        `---\nname: ${name}\ndescription: Draft release notes from merged pull requests for package ${i}.\n---\nBody\n`;
    }
    const graph = await scan(new MemoryFileSource(files, { id: 'memory:large' }));
    const similar = graph.diagnostics.filter((d) => d.code === 'similar-skill-descriptions');
    expect(similar).toHaveLength(MAX_DIAGNOSTICS_PER_CODE);
    expect(graph.diagnostics.filter((d) => d.code === 'conflict-checks-capped')).toHaveLength(2);
  }, 60_000);

  it('reads AGENTS.override.md sizes for the Codex cap', async () => {
    const half = CODEX_PROJECT_DOC_MAX_BYTES / 2;
    const files = {
      'AGENTS.md': 'x'.repeat(half),
      'a/AGENTS.md': 'y'.repeat(half + 1),
      'a/AGENTS.override.md': 'z'.repeat(half),
    };
    const caps = (graph: Awaited<ReturnType<typeof scan>>) =>
      graph.diagnostics.filter((d) => d.code === 'codex-project-doc-cap').map((d) => d.path);
    expect(caps(await scan(new MemoryFileSource(files)))).toEqual([]);
    const over = { ...files, 'a/AGENTS.override.md': 'z'.repeat(half + 1) };
    expect(caps(await scan(new MemoryFileSource(over)))).toEqual(['a/AGENTS.override.md']);
  });
});
