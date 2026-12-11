import { describe, expect, it } from 'vitest';
import { MemoryFileSource } from '../core';
import { scan } from '../scanner';
import { loadFixture } from '../test-support/fixtures';
import { analysisGraph, buildAliases } from './analysis-graph';

describe('analysisGraph', () => {
  it('keeps structure only: no attributes, frontmatter, descriptions, or messages', async () => {
    const graph = await scan(loadFixture('conflicts-basic'));
    const out = analysisGraph(graph, await buildAliases(graph));
    expect(out.nodes).toHaveLength(graph.nodes.length);
    expect(out.edges).toHaveLength(graph.edges.length);
    expect(out.diagnostics).toHaveLength(graph.diagnostics.length);
    const json = JSON.stringify(out);
    expect(json).not.toContain('frontmatter');
    expect(json).not.toContain('Draft release notes');
    expect(json).not.toContain('message');
    expect(json).not.toContain('**/*.py');
    expect(out.nodes.find((n) => n.id === 'instruction:CLAUDE.md')).toEqual({
      id: 'instruction:CLAUDE.md',
      kind: 'instruction',
      name: 'CLAUDE.md',
      engine: 'claude',
      path: 'CLAUDE.md',
      contentHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('gives credential-shaped ids unique aliases shared by nodes, edges, and diagnostics', async () => {
    const t = (n: string) => [['ghp', '_'].join(''), `SENTINELNOTASECRET0P1234${n}`].join('');
    const graph = await scan(
      new MemoryFileSource({
        'AGENTS.md': `See [a](docs/${t('A')}/x.md), [b](docs/${t('B')}/x.md), [m](docs/${t('C')}/gone.md).\n`,
        [`docs/${t('A')}/x.md`]: 'a\n',
        [`docs/${t('B')}/x.md`]: 'b\n',
      }),
    );
    const out = analysisGraph(graph, await buildAliases(graph));
    expect(JSON.stringify(out)).not.toContain('SENTINEL');
    const ids = out.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    const aliased = ids.filter((id) => id.startsWith('redacted:'));
    expect(aliased.length).toBeGreaterThanOrEqual(2);
    for (const e of out.edges) {
      expect(ids).toContain(e.source);
      expect(ids).toContain(e.target);
    }
  });
});
