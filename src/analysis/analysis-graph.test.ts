import { describe, expect, it } from 'vitest';
import { scan } from '../scanner';
import { loadFixture } from '../test-support/fixtures';
import { analysisGraph } from './analysis-graph';

describe('analysisGraph', () => {
  it('keeps structure only: no attributes, frontmatter, descriptions, or messages', async () => {
    const graph = await scan(loadFixture('conflicts-basic'));
    const out = analysisGraph(graph);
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
});
