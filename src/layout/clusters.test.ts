import { describe, expect, it } from 'vitest';
import type { NodeKind } from '../core';
import {
  buildClusterTree,
  type ClusterNode,
  clusterAncestors,
  clusterIdsTopDown,
  clusterNodeIds,
  collapsedOwner,
  homeDir,
} from './clusters';

function node(kind: NodeKind, path: string, extra: Record<string, unknown> = {}): ClusterNode {
  return {
    id: `${kind}:${path}`,
    kind,
    name: path.split('/').pop() ?? path,
    attributes: { path, ...extra },
  };
}

const skill = (dir: string) => node('skill', `${dir}/SKILL.md`, { dir });

describe('homeDir', () => {
  it('puts skills in the folder holding the skill folders, files in their directory', () => {
    expect(homeDir(skill('.claude/skills/add-test'))).toBe('.claude/skills');
    expect(homeDir(node('agent', '.claude/agents/builder.md'))).toBe('.claude/agents');
    expect(homeDir(node('instruction', 'AGENTS.md'))).toBe('.');
    expect(homeDir(node('directory', '.'))).toBe('.');
    expect(homeDir(node('directory', 'packages/api'))).toBe('packages/api');
    expect(homeDir({ id: 'x', kind: 'file', name: 'x', attributes: {} })).toBe('.');
  });
});

describe('buildClusterTree', () => {
  const nodes = [
    node('instruction', 'AGENTS.md'),
    skill('.claude/skills/a'),
    skill('.claude/skills/b'),
    node('agent', '.claude/agents/one.md'),
    node('agent', '.claude/agents/two.md'),
    node('file', '.claude/settings.json'),
    node('file', '.codex/hooks.json'),
    node('file', 'overlays/typescript/AGENTS.stack.md'),
    node('file', 'overlays/typescript/rules/stack.mdc'),
    node('file', 'docs/a.md'),
    node('file', 'docs/b.md'),
    node('file', 'docs/deep/c.md'),
  ];
  const tree = buildClusterTree(nodes);

  it('nests directory clusters and keeps root files loose', () => {
    expect(tree.roots).toEqual(['cluster:.claude', 'cluster:docs', 'cluster:overlays/typescript']);
    expect(tree.loose.sort()).toEqual(['file:.codex/hooks.json', 'instruction:AGENTS.md']);
    const claude = tree.clusters['cluster:.claude'];
    expect(claude?.children).toEqual(['cluster:.claude/agents', 'cluster:.claude/skills']);
    expect(claude?.members).toEqual(['file:.claude/settings.json']);
    expect(claude?.size).toBe(5);
    expect(tree.clusters['cluster:.claude/skills']).toMatchObject({
      depth: 1,
      size: 2,
      parent: 'cluster:.claude',
      label: 'skills',
    });
  });

  it('dissolves single-node directories into their parent', () => {
    // `.codex` (1 node) → root; `docs/deep` (1 node) → docs; `rules` (1 node) → overlays/typescript.
    expect(tree.clusters['cluster:docs']?.members).toContain('file:docs/deep/c.md');
    expect(tree.clusters['cluster:docs/deep']).toBeUndefined();
    expect(tree.clusters['cluster:.codex']).toBeUndefined();
  });

  it('merges a directory chain with no members of its own into one labelled cluster', () => {
    const c = tree.clusters['cluster:overlays/typescript'];
    expect(c?.label).toBe('overlays/typescript');
    expect(c?.size).toBe(2);
    expect(tree.clusters['cluster:overlays']).toBeUndefined();
  });

  it('maps every node to its innermost cluster and walks ancestors', () => {
    expect(tree.clusterOf['skill:.claude/skills/a/SKILL.md']).toBe('cluster:.claude/skills');
    expect(clusterAncestors(tree, 'skill:.claude/skills/a/SKILL.md')).toEqual([
      'cluster:.claude',
      'cluster:.claude/skills',
    ]);
    expect(clusterAncestors(tree, 'instruction:AGENTS.md')).toEqual([]);
    expect(clusterNodeIds(tree, 'cluster:.claude')).toHaveLength(5);
    expect(clusterIdsTopDown(tree).indexOf('cluster:.claude')).toBeLessThan(
      clusterIdsTopDown(tree).indexOf('cluster:.claude/skills'),
    );
  });

  it('reports the outermost collapsed cluster that hides a node or cluster', () => {
    const collapsed = new Set(['cluster:.claude', 'cluster:.claude/skills']);
    expect(collapsedOwner(tree, 'skill:.claude/skills/a/SKILL.md', collapsed)).toBe(
      'cluster:.claude',
    );
    expect(collapsedOwner(tree, 'cluster:.claude/skills', collapsed)).toBe('cluster:.claude');
    expect(collapsedOwner(tree, 'cluster:.claude', collapsed)).toBeNull();
    expect(collapsedOwner(tree, 'file:docs/a.md', collapsed)).toBeNull();
  });

  it('sorts members with the given order and is empty for no nodes', () => {
    const sorted = buildClusterTree(nodes, (a, b) => b.id.localeCompare(a.id));
    expect(sorted.clusters['cluster:docs']?.members).toEqual([
      'file:docs/deep/c.md',
      'file:docs/b.md',
      'file:docs/a.md',
    ]);
    expect(buildClusterTree([])).toEqual({ clusters: {}, roots: [], loose: [], clusterOf: {} });
  });
});
