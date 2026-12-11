import { describe, expect, it } from 'vitest';
import { MemoryFileSource } from '../core';
import { scan } from './scan';

const skill = (name: string) => `---\nname: ${name}\ndescription: d\n---\n`;
const agent = (name: string) => `---\nname: ${name}\n---\n`;

async function shadowed(files: Record<string, string>) {
  const graph = await scan(new MemoryFileSource(files, { id: 'memory:shadowing-test' }));
  return graph.diagnostics.filter(
    (d) => d.code === 'agent-shadowed' || d.code === 'skill-shadowed',
  );
}

describe('name shadowing', () => {
  it('ignores same-name skills/agents in roots no single engine loads together', async () => {
    expect(
      await shadowed({
        '.claude/skills/review/SKILL.md': skill('review'),
        '.cursor/skills/review/SKILL.md': skill('review'),
        '.claude/agents/builder.md': agent('builder'),
        '.cursor/agents/builder.md': agent('builder'),
        '.codex/agents/builder.md': agent('builder'),
        '.agents/skills/only-shared/SKILL.md': skill('only-shared'),
        '.claude/skills/only-shared/SKILL.md': skill('only-shared'),
      }),
    ).toEqual([]);
  });

  it('warns when Cursor loads the same skill name from .cursor and .agents', async () => {
    const diagnostics = await shadowed({
      '.cursor/skills/review/SKILL.md': skill('review'),
      '.agents/skills/review/SKILL.md': skill('review'),
    });
    expect(diagnostics.map((d) => [d.code, d.nodeId])).toEqual([
      ['skill-shadowed', 'skill:.agents/skills/review'],
    ]);
    expect(diagnostics[0]?.message).toContain('skill:.cursor/skills/review');
    expect(diagnostics[0]?.message).toContain('in Cursor');
  });

  it('reports each engine-specific winner once', async () => {
    const diagnostics = await shadowed({
      '.cursor/skills/review/SKILL.md': skill('review'),
      '.codex/skills/review/SKILL.md': skill('review'),
      '.agents/skills/review/SKILL.md': skill('review'),
    });
    expect(diagnostics.map((d) => [d.nodeId, d.message.match(/by (\S+)/)?.[1]]).sort()).toEqual([
      ['skill:.agents/skills/review', 'skill:.codex/skills/review'],
      ['skill:.agents/skills/review', 'skill:.cursor/skills/review'],
    ]);
  });
});
