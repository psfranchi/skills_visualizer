import { describe, expect, it } from 'vitest';
import { type FileSource, isSecretBearingPath, MemoryFileSource } from '../core';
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

describe('scan: Codex cap with unread project docs', () => {
  it('marks the chain incomplete when an AGENTS.override.md was skipped by the source', async () => {
    const half = CODEX_PROJECT_DOC_MAX_BYTES / 2;
    const inner = new MemoryFileSource({
      'AGENTS.md': 'x'.repeat(half),
      'a/AGENTS.md': 'y'.repeat(half + 1),
      'a/b/AGENTS.md': 'z',
    });
    const source: FileSource = {
      id: 'memory:skipped',
      capabilities: inner.capabilities,
      list: () => inner.list(),
      read: (path) => inner.read(path),
      diagnostics: async () => [
        {
          code: 'file-too-large',
          message: 'File is larger than 1048576 bytes and was skipped.',
          severity: 'warning',
          path: 'a/AGENTS.override.md',
        },
      ],
    };
    const graph = await scan(source);
    expect(
      graph.diagnostics
        .filter((d) => d.code.startsWith('codex-project-doc-cap'))
        .map((d) => `${d.code} ${d.path}`),
    ).toEqual(['codex-project-doc-cap-incomplete a/AGENTS.override.md']);
  });
});

describe('scan: secret-bearing paths', () => {
  it('never reads a denylisted path, even when a link or @mention reaches it', async () => {
    const inner = new MemoryFileSource({
      'AGENTS.md':
        'See [env](.env), [creds](.claude/.credentials.json) and [auth](.codex/auth.json).\n',
      '.cursor/rules/r.mdc': '---\nalwaysApply: true\n---\nRead @.codex/auth.json.\n',
      '.env': 'TOKEN=SENTINEL-NOT-A-SECRET-env\n',
      '.claude/.credentials.json': '{"t":"SENTINEL-NOT-A-SECRET-claude"}\n',
      '.codex/auth.json': '{"t":"SENTINEL-NOT-A-SECRET-codex"}\n',
    });
    const reads: string[] = [];
    const source: FileSource = {
      id: 'memory:secrets',
      capabilities: inner.capabilities,
      list: () => inner.list(),
      read: (path) => {
        reads.push(path);
        return inner.read(path);
      },
    };
    const graph = await scan(source);
    expect(reads.filter((p) => isSecretBearingPath(p))).toEqual([]);
    for (const path of ['.env', '.claude/.credentials.json', '.codex/auth.json']) {
      const node = graph.nodes.find((n) => n.attributes.path === path || n.source?.path === path);
      expect(node?.source).toBeUndefined();
    }
    expect(JSON.stringify(graph)).not.toContain('SENTINEL-NOT-A-SECRET');
  });
});
