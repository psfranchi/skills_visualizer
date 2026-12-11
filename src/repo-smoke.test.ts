import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AgentGraphSchema } from './core';
import { scan } from './scanner';
import { LocalFileSource } from './server/node/local-file-source';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

describe('skills-visualizer skill', () => {
  const skill = readFileSync(
    path.join(REPO_ROOT, '.agents/skills/skills-visualizer/SKILL.md'),
    'utf8',
  );
  const step8 = skill.slice(skill.indexOf('8. `SV view'));

  it('starts the viewer in the background and names the dist/web precondition', () => {
    expect(step8).toMatch(/in the background/);
    expect(step8).toContain('dist/web');
    expect(step8).toContain('pnpm build');
    expect(skill).toMatch(/allowed:.*`pnpm build`/);
  });

  it('uses <dir> paths for submit', () => {
    expect(skill).toContain(
      'SV analyze submit <dir>/.skills-visualizer/findings/inbox/<runId>.json <dir>',
    );
  });
});

describe('smoke: scanning this repository', async () => {
  const graph = AgentGraphSchema.parse(await scan(await LocalFileSource.open(REPO_ROOT)));
  const ids = new Set(graph.nodes.map((n) => n.id));

  it('finds its own skills, agents, rules, and AGENTS.md', () => {
    for (const id of [
      'instruction:AGENTS.md',
      'instruction:CLAUDE.md',
      'skill:.agents/skills/stack-commands',
      'skill:.agents/skills/skills-visualizer',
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

  it('reports same-name skills/agents across roots as shadowing (.cursor wins)', () => {
    // Cursor loads .cursor/, .agents/, .claude/ and .codex/ roots, so the
    // per-client mirrors of a skill or agent really do collide by name.
    const flagged = new Set(graph.diagnostics.map((d) => `${d.code} ${d.nodeId}`));
    expect(flagged).toContain('skill-shadowed skill:.agents/skills/stack-commands');
    expect(flagged).toContain('agent-shadowed agent:.claude/agents/builder.md');
    expect(flagged).not.toContain('skill-shadowed skill:.cursor/skills/stack-commands');
    expect(flagged).not.toContain('agent-shadowed agent:.cursor/agents/builder.md');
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
