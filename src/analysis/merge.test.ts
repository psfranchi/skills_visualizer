import { beforeAll, describe, expect, it } from 'vitest';
import { AgentGraphSchema, MemoryFileSource } from '../core';
import { scan } from '../scanner';
import { loadShippedRubrics } from '../test-support/rubrics';
import {
  annotationEdges,
  buildManifest,
  findingStateFor,
  mergeFindings,
  nodeBadges,
  servedFindings,
  withAnnotations,
} from './merge';
import { coveredBaseline, type Packet, preparePacket } from './packet';
import type { LoadedRubric } from './rubric';
import { type AcceptedFinding, ManifestSchema } from './schema';
import { validateFindings } from './validate';

const FILES = {
  'CLAUDE.md': '# Claude\n\nAlways use npm.\n',
  'AGENTS.md': '# Agents\n\n- Never use npm.\n- Keep it green.\n',
  '.claude/skills/a/SKILL.md':
    '---\nname: a\ndescription: Writes release notes.\n---\n\nUse npm.\n',
};
let rubrics: LoadedRubric[] = [];
let packet: Packet;
let source: MemoryFileSource;

beforeAll(async () => {
  rubrics = await loadShippedRubrics();
  source = new MemoryFileSource(FILES);
  packet = await preparePacket(source, { toolVersion: '0.0.0', rubrics });
});

const hash = (path: string) => packet.index.inventory.find((e) => e.path === path)?.contentHash;

async function accept(
  citations: [string, string, 'a' | 'b' | 'context'][],
  extra: Record<string, unknown> = {},
  client = 'claude',
): Promise<AcceptedFinding> {
  const result = await validateFindings(
    {
      schemaVersion: 1,
      packetId: packet.index.packetId,
      runId: `run-${client}`,
      producedBy: { client },
      coverage: { partsRead: packet.index.parts.map((p) => p.n) },
      findings: [
        {
          kind: 'contradiction',
          severity: 'warning',
          title: 't',
          rationale: 'r',
          clients: ['claude'],
          rubricRefs: ['cross-client/contradictory-directives@1'],
          citations: citations.map(([path, quote, role]) => ({
            path,
            contentHash: hash(path),
            quote,
            role,
          })),
          confidence: 0.5,
          ...extra,
        },
      ],
    },
    { index: packet.index, rubrics, read: (p) => source.read(p), now: '2026-12-11T10:00:00.000Z' },
  );
  if (!result.ok || !result.accepted[0]) throw new Error(JSON.stringify(result));
  return result.accepted[0];
}

const npm = (): Promise<AcceptedFinding> =>
  accept([
    ['CLAUDE.md', 'Always use npm.', 'a'],
    ['AGENTS.md', 'Never use npm.', 'b'],
  ]);

describe('mergeFindings', () => {
  it('merges hosts and run ids for the same finding from several hosts', async () => {
    const claude = await npm();
    const codex = await accept(
      [
        ['CLAUDE.md', 'Always use npm.', 'a'],
        ['AGENTS.md', 'Never use npm.', 'b'],
      ],
      { title: 'codex wording' },
      'codex',
    );
    expect(codex.id).toBe(claude.id);
    const first = mergeFindings([], [claude], packet.index);
    expect(first).toMatchObject({ added: 1, updated: 0, carriedForward: 0, stale: 0 });
    const second = mergeFindings(first.findings, [codex], packet.index);
    expect(second).toMatchObject({ added: 0, updated: 1 });
    expect(second.findings).toHaveLength(1);
    expect(second.findings[0]).toMatchObject({
      hosts: ['claude', 'codex'],
      runIds: ['run-claude', 'run-codex'],
      title: 'codex wording',
    });
  });

  it('carries forward unreported findings by id; stale when a cited file changed', async () => {
    const previous = [await npm()];
    const same = mergeFindings(previous, [], packet.index);
    expect(same).toMatchObject({ carriedForward: 1, stale: 0 });
    expect(same.findings[0]?.state).toBe('current');

    const changed = await preparePacket(
      new MemoryFileSource({ ...FILES, 'CLAUDE.md': '# Claude\n\nAlways use npm!\n' }),
      { toolVersion: '0.0.0', rubrics },
    );
    const after = mergeFindings(previous, [], changed.index);
    expect(after).toMatchObject({ carriedForward: 0, stale: 1 });
    expect(after.findings[0]?.state).toBe('stale');
  });

  it('marks stale-rubric when the rubric version is no longer in the packet', async () => {
    const finding = await npm();
    const bumped = {
      ...packet.index,
      rubrics: packet.index.rubrics.map((r) => ({ ...r, version: r.version + 1 })),
    };
    expect(findingStateFor(finding, bumped)).toBe('stale-rubric');
    expect(findingStateFor(finding, packet.index)).toBe('current');
  });
});

describe('buildManifest', () => {
  it('records coverage per file and keeps earlier coverage for unchanged, omitted files', () => {
    const base = {
      index: packet.index,
      runId: 'run-1',
      toolVersion: '0.0.0',
      configHash: '0'.repeat(64),
      now: '2026-12-11T10:00:00.000Z',
    };
    const none = ManifestSchema.parse(buildManifest({ ...base, previous: null, partsRead: [0] }));
    expect(none.files.every((f) => f.covered === false)).toBe(true);
    const all = ManifestSchema.parse(
      buildManifest({ ...base, previous: none, partsRead: packet.index.parts.map((p) => p.n) }),
    );
    expect(all.partsCovered).toEqual(packet.index.parts.map((p) => p.n));
    expect(all.runIds).toEqual(['run-1']);
    expect(all.files.every((f) => f.covered)).toBe(true);
    expect(coveredBaseline(all).files).toHaveLength(all.files.length);

    // A later --changed-only packet that omitted every file still counts them as covered.
    const omitted = {
      ...packet.index,
      packetId: 'e'.repeat(64),
      inventory: packet.index.inventory.map((e) => ({ ...e, inclusion: 'omitted' as const })),
      parts: [
        packet.index.parts[0] ?? {
          n: 0,
          file: 'part-000.md',
          tokensEst: 1,
          paths: [],
          pairIds: [],
        },
      ],
    };
    const next = buildManifest({
      ...base,
      index: omitted,
      previous: all,
      runId: 'run-2',
      partsRead: [0],
    });
    expect(next.runIds).toEqual(['run-2']);
    expect(next.files.every((f) => f.covered)).toBe(true);
  });
});

describe('annotation layer (serve time)', () => {
  it('adds one ai-finding edge per distinct cited-node pair and badge data per node', async () => {
    const graph = await scan(source);
    const three = await accept([
      ['AGENTS.md', 'Never use npm.', 'b'],
      ['CLAUDE.md', 'Always use npm.', 'a'],
      ['.claude/skills/a/SKILL.md', 'Use npm.', 'context'],
      ['CLAUDE.md', 'Always', 'context'],
    ]);
    const single = await accept([['AGENTS.md', 'Keep it green.', 'a']], {
      kind: 'unclear-activation',
      severity: 'info',
      rubricRefs: [],
    });
    const node = (path: string) => packet.index.inventory.find((e) => e.path === path)?.nodeId;
    const edges = annotationEdges([three, single], graph);
    expect(edges.map((e) => e.id)).toEqual([
      `annotation:${node('CLAUDE.md')}->${node('AGENTS.md')}#finding-${three.id}`,
      `annotation:${node('CLAUDE.md')}->${node('.claude/skills/a/SKILL.md')}#finding-${three.id}`,
      `annotation:${node('AGENTS.md')}->${node('.claude/skills/a/SKILL.md')}#finding-${three.id}`,
    ]);
    for (const edge of edges) {
      expect(edge).toMatchObject({
        relation: 'annotation',
        evidence: 'annotation',
        linkKind: 'ai-finding',
      });
    }
    const annotated = withAnnotations(graph, [three, single]);
    expect(() => AgentGraphSchema.parse(annotated)).not.toThrow();
    expect(graph.edges.some((e) => e.relation === 'annotation')).toBe(false);
    expect(annotated.edges).toHaveLength(graph.edges.length + 3);

    const badges = nodeBadges([three, single], graph);
    expect(badges.find((b) => b.nodeId === node('AGENTS.md'))).toMatchObject({
      total: 2,
      warning: 1,
      info: 1,
      stale: 0,
      findingIds: [three.id, single.id],
    });
    expect(badges.find((b) => b.nodeId === node('CLAUDE.md'))?.total).toBe(1);
  });

  it('servedFindings marks findings stale against the served graph and drops secret paths', async () => {
    const finding = await npm();
    const graph = await scan(source);
    expect(servedFindings([finding], graph)[0]?.state).toBe('current');
    const changed = await scan(
      new MemoryFileSource({ ...FILES, 'AGENTS.md': '# Agents\n\n- Never use npm!\n' }),
    );
    expect(servedFindings([finding], changed)[0]?.state).toBe('stale');
    const tampered = {
      ...finding,
      citations: finding.citations.map((c) => ({ ...c, path: '.env' })),
    };
    expect(servedFindings([tampered], graph)).toEqual([]);
  });
});
