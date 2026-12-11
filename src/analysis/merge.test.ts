import { beforeAll, describe, expect, it } from 'vitest';
import { AgentGraphSchema, MemoryFileSource } from '../core';
import { scan } from '../scanner';
import { loadShippedRubrics } from '../test-support/rubrics';
import {
  annotationEdgeId,
  annotationEdges,
  buildManifest,
  findingStateFor,
  MAX_ANNOTATION_EDGES,
  MAX_RESULTS_BYTES,
  mergeFindings,
  nodeBadges,
  serializeAccepted,
  servedFindings,
  withAnnotations,
} from './merge';
import { coveredBaseline, type Packet, preparePacket } from './packet';
import type { LoadedRubric } from './rubric';
import { type AcceptedFinding, COVERAGE_VERSION, ManifestSchema } from './schema';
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
          rubricRefs: ['cross-client/contradictory-directives@2'],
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
    // First author's text stays; each run's self-declared host is recorded.
    expect(second.findings[0]).toMatchObject({
      hosts: ['claude', 'codex'],
      runIds: ['run-claude', 'run-codex'],
      title: 't',
      reports: [
        { host: 'claude', runId: 'run-claude', selfReported: true },
        { host: 'codex', runId: 'run-codex', selfReported: true },
      ],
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

describe('mergeFindings caps', () => {
  it('evicts stale then oldest findings so the stored file fits, and counts only kept ones', async () => {
    const fresh = await npm();
    const old = { ...fresh, id: '0'.repeat(64), validatedAt: '2026-01-01T00:00:00.000Z' };
    const stale = {
      ...fresh,
      id: 'f'.repeat(64),
      citations: fresh.citations.map((c) => ({ ...c, contentHash: 'b'.repeat(64) })),
    };
    const one = serializeAccepted([fresh]).length;
    const result = mergeFindings([old, stale], [fresh], packet.index, one + 10);
    expect(result.findings.map((f) => f.id)).toEqual([fresh.id]);
    expect(result).toMatchObject({ added: 1, carriedForward: 0, stale: 0, evicted: 2 });
    expect(serializeAccepted(result.findings).length).toBeLessThanOrEqual(one + 10);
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
    const enc = (path: string) => encodeURIComponent(node(path) ?? '');
    const edges = annotationEdges([three, single], graph);
    expect(edges.map((e) => e.id)).toEqual([
      `annotation:${enc('CLAUDE.md')}->${enc('AGENTS.md')}#finding-${three.id}`,
      `annotation:${enc('CLAUDE.md')}->${enc('.claude/skills/a/SKILL.md')}#finding-${three.id}`,
      `annotation:${enc('AGENTS.md')}->${enc('.claude/skills/a/SKILL.md')}#finding-${three.id}`,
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

  it('encodes node ids in edge ids and caps edges per request', async () => {
    expect(annotationEdgeId('a->b', 'c#d', 'x')).toBe('annotation:a-%3Eb->c%23d#finding-x');
    const graph = await scan(source);
    const finding = await npm();
    const many = Array.from({ length: MAX_ANNOTATION_EDGES + 5 }, (_, i) => ({
      ...finding,
      id: i.toString(16).padStart(64, '0'),
    }));
    expect(annotationEdges(many, graph)).toHaveLength(MAX_ANNOTATION_EDGES);
  });

  it('servedFindings recomputes stale-rubric from the shipped rubric versions', async () => {
    const finding = await npm();
    const graph = await scan(source);
    const shipped = rubrics.map((r) => ({ id: r.ref.id, version: r.ref.version }));
    expect(servedFindings([finding], graph, shipped)[0]?.state).toBe('current');
    const bumped = shipped.map((r) => ({ ...r, version: r.version + 1 }));
    expect(servedFindings([finding], graph, bumped)[0]?.state).toBe('stale-rubric');
    expect(servedFindings([{ ...finding, state: 'stale-rubric' }], graph, shipped)[0]?.state).toBe(
      'current',
    );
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

describe('H5 review: coverage and rubric hashes', () => {
  const base = {
    runId: 'run-1',
    toolVersion: '0.0.0',
    configHash: '0'.repeat(64),
    now: '2026-12-11T10:00:00.000Z',
  };
  const part = (n: number, paths: string[]) => ({
    n,
    file: `part-00${n}.md`,
    tokensEst: 1,
    paths,
    pairIds: [],
  });

  it('a file split into sections is covered only when every section was read; pair excerpts do not count', () => {
    const index = {
      ...packet.index,
      inventory: packet.index.inventory.map((e) =>
        e.path === 'CLAUDE.md'
          ? { ...e, inclusion: 'sections' as const, layoutParts: [[1], [2]] }
          : e.path === 'AGENTS.md'
            ? { ...e, layoutParts: [[2]] }
            : e,
      ),
      // Part 3 holds only a pair excerpt of CLAUDE.md and AGENTS.md.
      parts: [
        part(0, []),
        part(1, ['CLAUDE.md']),
        part(2, ['AGENTS.md', 'CLAUDE.md']),
        part(3, ['AGENTS.md', 'CLAUDE.md']),
      ],
    };
    const covered = (path: string, partsRead: number[]) =>
      buildManifest({ ...base, index, previous: null, partsRead }).files.find(
        (f) => f.path === path,
      )?.covered;
    expect(covered('CLAUDE.md', [0, 1])).toBe(false);
    expect(covered('CLAUDE.md', [0, 2])).toBe(false);
    expect(covered('CLAUDE.md', [0, 1, 3])).toBe(false);
    expect(covered('CLAUDE.md', [0, 1, 2])).toBe(true);
    expect(covered('AGENTS.md', [3])).toBe(false);
    expect(covered('AGENTS.md', [2])).toBe(true);
    // Packets written before H5 (no placements) grant no coverage by reading parts.
    const old = {
      ...index,
      inventory: index.inventory.map(({ layoutParts: _l, ...e }) => e),
    };
    const oldCovered = buildManifest({ ...base, index: old, previous: null, partsRead: [3] });
    expect(oldCovered.files.find((f) => f.path === 'AGENTS.md')?.covered).toBe(false);
  });

  it('a legacy packet (no placements) grants coverage only through a version-2 previous manifest', () => {
    // AGENTS.md: a directives excerpt in pair-excerpt part 1; CLAUDE.md: fully packed in part 2.
    const legacy = {
      ...packet.index,
      inventory: packet.index.inventory.map(({ layoutParts: _l, ...e }) =>
        e.path === 'AGENTS.md'
          ? { ...e, inclusion: 'directives' as const }
          : e.path === 'CLAUDE.md'
            ? { ...e, inclusion: 'full' as const }
            : e,
      ),
      parts: [part(0, []), part(1, ['AGENTS.md']), part(2, ['CLAUDE.md'])],
    };
    const fresh = buildManifest({ ...base, index: legacy, previous: null, partsRead: [1, 2] });
    expect(fresh.files.find((f) => f.path === 'AGENTS.md')?.covered).toBe(false);
    expect(fresh.files.find((f) => f.path === 'CLAUDE.md')?.covered).toBe(false);

    // A version-2 manifest under the same rubrics that covered CLAUDE.md at the same hash.
    const previous = {
      ...fresh,
      coverageVersion: COVERAGE_VERSION,
      files: fresh.files.map((f) => ({ ...f, covered: f.path === 'CLAUDE.md' })),
    };
    const next = buildManifest({ ...base, index: legacy, previous, partsRead: [1, 2] });
    expect(next.files.find((f) => f.path === 'CLAUDE.md')?.covered).toBe(true);
    expect(next.files.find((f) => f.path === 'AGENTS.md')?.covered).toBe(false);
  });

  it('real packets record layout placements for every packed file', () => {
    for (const e of packet.index.inventory) {
      if (e.inclusion === 'omitted') {
        expect(e.layoutParts).toBeUndefined();
        continue;
      }
      expect(e.layoutParts?.length).toBeGreaterThan(0);
      for (const parts of e.layoutParts ?? []) {
        expect(parts.length).toBeGreaterThan(0);
        for (const n of parts) {
          expect(packet.index.parts.find((p) => p.n === n)?.paths).toContain(e.path);
        }
      }
    }
  });

  it('coverage from a manifest written before H5 is not carried forward', () => {
    const all = buildManifest({
      ...base,
      index: packet.index,
      previous: null,
      partsRead: packet.index.parts.map((p) => p.n),
    });
    const { coverageVersion: _v, ...legacy } = all;
    const next = buildManifest({
      ...base,
      index: { ...packet.index, packetId: 'e'.repeat(64) },
      previous: legacy,
      partsRead: [],
    });
    expect(next.coverageVersion).toBe(2);
    expect(next.files.every((f) => f.covered === false)).toBe(true);
  });

  it('coverage is not inherited across a rubric change', () => {
    const all = buildManifest({
      ...base,
      index: packet.index,
      previous: null,
      partsRead: packet.index.parts.map((p) => p.n),
    });
    expect(all.files.every((f) => f.covered)).toBe(true);
    const edited = {
      ...packet.index,
      packetId: 'e'.repeat(64),
      rubrics: packet.index.rubrics.map((r) => ({ ...r, hash: 'e'.repeat(64) })),
    };
    const next = buildManifest({ ...base, index: edited, previous: all, partsRead: [] });
    expect(next.files.every((f) => f.covered === false)).toBe(true);
    // Same rubrics: coverage carries over as before.
    const same = buildManifest({
      ...base,
      index: { ...packet.index, packetId: 'e'.repeat(64) },
      previous: all,
      partsRead: [],
    });
    expect(same.files.every((f) => f.covered)).toBe(true);
  });

  it('migrates a pre-H5 finding: stamped with the replaced manifest rubrics, so a later edit stays stale-rubric', async () => {
    const { rubricHashes: _h, ...legacy } = await npm();
    // The finding cites cross-client rules only, so only that rubric is stamped.
    const analysedUnder = packet.index.rubrics
      .filter((r) => r.id === 'cross-client')
      .map(({ id, version, hash }) => ({ id, version, hash }));
    const edited = {
      ...packet.index,
      packetId: 'e'.repeat(64),
      rubrics: packet.index.rubrics.map((r) => ({ ...r, hash: 'e'.repeat(64) })),
    };
    // Without the replaced manifest's rubrics there is nothing to compare against.
    expect(mergeFindings([legacy], [], edited).findings[0]?.state).toBe('current');
    const merged = mergeFindings([legacy], [], edited, MAX_RESULTS_BYTES, analysedUnder);
    expect(merged.findings[0]).toMatchObject({
      state: 'stale-rubric',
      rubricHashes: analysedUnder,
    });
    // The new manifest only knows the edited hash; the stamped finding still says stale-rubric.
    const manifest = buildManifest({ ...base, index: edited, previous: null, partsRead: [0] });
    const graph = await scan(source);
    expect(servedFindings(merged.findings, graph, edited.rubrics, manifest.rubrics)[0]?.state).toBe(
      'stale-rubric',
    );
  });

  it('an unreported finding stays stale-rubric after a submit under an edited rubric', async () => {
    const finding = await npm();
    expect(finding.rubricHashes).toEqual(
      packet.index.rubrics
        .filter((r) => r.id === 'cross-client')
        .map(({ id, version, hash }) => ({ id, version, hash })),
    );
    // Same version, other bytes: the new packet (and the new manifest) use the edited rubric.
    const edited = {
      ...packet.index,
      packetId: 'e'.repeat(64),
      rubrics: packet.index.rubrics.map((r) => ({ ...r, hash: 'e'.repeat(64) })),
    };
    const merged = mergeFindings([finding], [], edited);
    expect(merged.findings[0]?.state).toBe('stale-rubric');
    const manifest = buildManifest({ ...base, index: edited, previous: null, partsRead: [0] });
    const graph = await scan(source);
    // The manifest no longer holds the old hash; the finding's own record still does.
    expect(servedFindings([finding], graph, edited.rubrics, manifest.rubrics)[0]?.state).toBe(
      'stale-rubric',
    );
    // Re-reported under the edited rubric, it is current again with the new hashes.
    const again = mergeFindings(
      [finding],
      [
        {
          ...finding,
          rubricHashes: edited.rubrics.map(({ id, version, hash }) => ({ id, version, hash })),
        },
      ],
      edited,
    );
    expect(again.findings[0]?.state).toBe('current');
    expect(servedFindings(again.findings, graph, edited.rubrics, manifest.rubrics)[0]?.state).toBe(
      'current',
    );
  });
});

describe('re-report after a rubric hash change (H6 R1)', () => {
  it('replaces the earlier wording and host agreement instead of inheriting them', async () => {
    const claude = await npm();
    const stored = mergeFindings([], [claude], packet.index).findings;
    const edited = (claude.rubricHashes ?? []).map((h) => ({ ...h, hash: 'e'.repeat(64) }));
    const codex = await accept(
      [
        ['CLAUDE.md', 'Always use npm.', 'a'],
        ['AGENTS.md', 'Never use npm.', 'b'],
      ],
      { title: 'codex wording under the edited rule' },
      'codex',
    );
    // The current packet carries the edited bytes of the cited rubric.
    const editedIndex = {
      ...packet.index,
      rubrics: packet.index.rubrics.map((r) =>
        edited.some((h) => h.id === r.id && h.version === r.version)
          ? { ...r, hash: 'e'.repeat(64) }
          : r,
      ),
    };
    const merged = mergeFindings(stored, [{ ...codex, rubricHashes: edited }], editedIndex);
    expect(merged).toMatchObject({ updated: 1 });
    expect(merged.findings[0]).toMatchObject({
      title: 'codex wording under the edited rule',
      hosts: ['codex'],
      runIds: codex.runIds,
      rubricHashes: edited,
    });
    // Same hashes: the first author's text and the agreement are kept (unchanged H3 rule).
    const same = mergeFindings(stored, [codex], packet.index);
    expect(same.findings[0]).toMatchObject({ title: claude.title, hosts: ['claude', 'codex'] });
  });

  it('keeps the merge when the old hashes are unknown (pre-H5 finding, no manifest entry)', async () => {
    const { rubricHashes: _h, ...legacy } = await npm();
    const codex = await accept(
      [
        ['CLAUDE.md', 'Always use npm.', 'a'],
        ['AGENTS.md', 'Never use npm.', 'b'],
      ],
      { title: 'codex wording' },
      'codex',
    );
    const merged = mergeFindings([legacy], [codex], packet.index);
    expect(merged.findings[0]).toMatchObject({
      title: legacy.title,
      hosts: ['claude', 'codex'],
      runIds: [...legacy.runIds, ...codex.runIds],
      rubricHashes: codex.rubricHashes,
    });
  });

  it('keeps the merge when the reports cite different sets of unchanged rubrics (H6 R2)', async () => {
    const claude = await npm();
    const cited = claude.rubricHashes ?? [];
    expect(cited.length).toBeGreaterThan(0);
    // The stored finding also cites a rubric this packet does not carry; the re-report does not.
    const stored = mergeFindings([], [claude], packet.index).findings.map((f) => ({
      ...f,
      rubricHashes: [...cited, { id: 'other-rubric', version: 1, hash: 'f'.repeat(64) }],
    }));
    const codex = await accept(
      [
        ['CLAUDE.md', 'Always use npm.', 'a'],
        ['AGENTS.md', 'Never use npm.', 'b'],
      ],
      { title: 'codex wording' },
      'codex',
    );
    const merged = mergeFindings(stored, [codex], packet.index);
    expect(merged.findings[0]).toMatchObject({
      title: claude.title,
      hosts: ['claude', 'codex'],
      rubricHashes: codex.rubricHashes,
    });
  });
});
