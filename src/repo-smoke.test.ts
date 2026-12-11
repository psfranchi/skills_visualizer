import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AgentGraphSchema } from './core';
import { scan } from './scanner';
import { LocalFileSource } from './server/node/local-file-source';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

describe('smoke: scanning this repository', async () => {
  const graph = AgentGraphSchema.parse(await scan(await LocalFileSource.open(REPO_ROOT)));
  const ids = new Set(graph.nodes.map((n) => n.id));

  it('finds its own skills, agents, rules, and AGENTS.md', () => {
    for (const id of [
      'instruction:AGENTS.md',
      'instruction:CLAUDE.md',
      'skill:.agents/skills/stack-commands',
      'agent:.claude/agents/builder.md',
      'skill:.cursor/skills/stack-commands',
      'skill:.cursor/skills/explore-codebase',
      'agent:.cursor/agents/builder.md',
      'rule:.cursor/rules/00-contract.mdc',
      'rule:.cursor/rules/90-stack.mdc',
    ]) {
      expect(ids, id).toContain(id);
    }
  });

  it('does not report per-client mirrors (.claude vs .cursor vs .codex) as shadowing', () => {
    const shadowed = graph.diagnostics.filter(
      (d) => d.code === 'agent-shadowed' || d.code === 'skill-shadowed',
    );
    expect(shadowed.filter((d) => d.code === 'agent-shadowed')).toEqual([]);
    // Only real collisions remain: Cursor loads both .cursor/skills and .agents/skills.
    for (const d of shadowed) {
      expect(d.path, d.message).toMatch(/^\.agents\/skills\//);
      expect(d.message).toContain('in Cursor');
    }
  });

  it('skips agentic_base installer state under .agentic/', () => {
    expect(graph.nodes.filter((n) => n.id.includes('.agentic/'))).toEqual([]);
    expect(graph.diagnostics.filter((d) => d.path?.startsWith('.agentic/'))).toEqual([]);
  });

  it('does not treat overlays/*/SKILL.md as skills', () => {
    const skills = graph.nodes.filter((n) => n.kind === 'skill');
    expect(skills.some((n) => n.id.includes('overlays/'))).toBe(false);
  });

  it('finds nothing under fixtures/ as agent config', () => {
    const configKinds = new Set([
      'instruction',
      'rule',
      'skill',
      'agent',
      'mcp-config',
      'mcp-server',
    ]);
    const leaked = graph.nodes.filter((n) => configKinds.has(n.kind) && n.id.includes('fixtures/'));
    expect(leaked).toEqual([]);
  });
});
