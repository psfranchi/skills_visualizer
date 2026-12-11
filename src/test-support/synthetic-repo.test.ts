import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MemoryFileSource } from '../core';
import { scan } from '../scanner';
import { materializeFiles } from './fixtures';
import { syntheticRepoFiles } from './synthetic-repo';

describe('syntheticRepoFiles', () => {
  it('is deterministic per seed', () => {
    const a = syntheticRepoFiles({ files: 200, seed: 3 });
    const b = syntheticRepoFiles({ files: 200, seed: 3 });
    const c = syntheticRepoFiles({ files: 200, seed: 4 });
    const text = (m: Map<string, Uint8Array>) =>
      [...m].map(([k, v]) => `${k}\n${new TextDecoder().decode(v)}`).join('\n');
    expect(text(a)).toBe(text(b));
    expect(text(a)).not.toBe(text(c));
  });

  it('scans to about as many nodes as requested, with edges inside and across clusters', async () => {
    const files = syntheticRepoFiles({ files: 400 });
    const graph = await scan(new MemoryFileSource(files, { id: 'memory:synthetic' }));
    expect(graph.nodes.length).toBeGreaterThanOrEqual(400);
    expect(graph.nodes.length).toBeLessThan(520);
    expect(graph.edges.length).toBeGreaterThan(400);
    const kinds = new Set(graph.nodes.map((n) => n.kind));
    for (const kind of ['instruction', 'rule', 'skill', 'agent']) expect(kinds).toContain(kind);
  });
});

describe('materializeFiles', () => {
  it('writes the files under a temp dir', async () => {
    const dir = await materializeFiles(new Map([['a/b.md', new TextEncoder().encode('x')]]), 'x');
    try {
      expect(await readFile(path.join(dir, 'a', 'b.md'), 'utf8')).toBe('x');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses paths that would leave the directory', async () => {
    await expect(materializeFiles(new Map([['../x.md', new Uint8Array()]]), 'x')).rejects.toThrow(
      /outside/,
    );
  });
});
