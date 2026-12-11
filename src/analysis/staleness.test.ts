import { beforeAll, describe, expect, it } from 'vitest';
import { MemoryFileSource, type RepoPath } from '../core';
import { scan } from '../scanner';
import { readFixtureFiles } from '../test-support/fixtures';
import { loadShippedRubrics } from '../test-support/rubrics';
import { buildManifest, servedFindings } from './merge';
import { type Packet, preparePacket } from './packet';
import type { LoadedRubric } from './rubric';
import { type AcceptedFinding, type Manifest, StatusResponseSchema } from './schema';
import { analysisStatus, type ShippedRubric, statusSummary, unpackedNewFiles } from './staleness';
import { validateFindings } from './validate';

async function graphOf(files: Record<string, string>) {
  return scan(new MemoryFileSource(files));
}

function manifest(files: { path: string; contentHash: string }[]): Manifest {
  return {
    schemaVersion: 1,
    toolVersion: '0.0.0',
    analyzedAt: '2026-12-11T10:00:00.000Z',
    packetId: 'a'.repeat(64),
    runIds: ['run-1', 'run-2'],
    rubrics: [],
    configHash: 'b'.repeat(64),
    files: files.map((f) => ({ ...f, inclusion: 'full' as const })),
    partsCovered: [0],
  };
}

describe('analysisStatus', () => {
  it('is never without a manifest', async () => {
    const graph = await graphOf({ 'AGENTS.md': '- a\n' });
    expect(analysisStatus({ manifest: null, graph, findings: [], triage: [] })).toMatchObject({
      state: 'never',
      runs: 0,
    });
  });

  it('is fresh when every agent file has the analysed hash', async () => {
    const graph = await graphOf({ 'AGENTS.md': '- a\n' });
    const files = graph.nodes.flatMap((n) => (n.source ? [n.source] : []));
    const status = analysisStatus({ manifest: manifest(files), graph, findings: [], triage: [] });
    expect(status).toMatchObject({
      state: 'fresh',
      runs: 2,
      counts: { added: 0, changed: 0, removed: 0 },
    });
  });

  it('lists added, changed and removed files, never secret-bearing ones; counts stale and dismissed findings', async () => {
    const graph = await graphOf({ 'AGENTS.md': '- a\n', 'CLAUDE.md': '- b\n' });
    const agents = graph.nodes.find((n) => n.source?.path === 'AGENTS.md');
    const finding = { id: 'f'.repeat(64), state: 'stale' } as AcceptedFinding;
    const status = analysisStatus({
      manifest: manifest([
        { path: 'AGENTS.md', contentHash: 'c'.repeat(64) },
        { path: 'old.md', contentHash: 'c'.repeat(64) },
        { path: '.env', contentHash: 'c'.repeat(64) },
      ]),
      graph,
      findings: [finding],
      triage: [{ findingId: finding.id, state: 'dismissed', at: '2026-12-11T10:00:00.000Z' }],
    });
    expect(agents).toBeDefined();
    expect(status).toMatchObject({
      state: 'stale',
      added: ['CLAUDE.md'],
      changed: ['AGENTS.md'],
      removed: ['old.md'],
      findings: { total: 1, stale: 1, dismissed: 1 },
    });
  });

  it('never lists credential-shaped paths (the packet aliases them)', async () => {
    const secretDir = 'ghp_SENTINELNOTASECRET0123456789abcdef';
    const graph = await graphOf({
      'AGENTS.md': '- a\n',
      [`${secretDir}/AGENTS.md`]: '- b\n',
    });
    const status = analysisStatus({
      manifest: manifest([
        { path: 'AGENTS.md', contentHash: 'c'.repeat(64) },
        { path: 'mcp/AbCdEf0123456789XyZ0123/old.md', contentHash: 'c'.repeat(64) },
      ]),
      graph,
      findings: [],
      triage: [],
    });
    expect(JSON.stringify(status)).not.toContain(secretDir);
    expect(JSON.stringify(status)).not.toContain('AbCdEf0123456789XyZ0123');
    expect(status.changed).toEqual(['AGENTS.md']);
    expect(status.counts).toEqual({
      added: 0,
      changed: 1,
      removed: 0,
      unanalyzed: 0,
      rubricChanged: 0,
    });
  });
});

// --- H5: fixture tests against a real packet + manifest ------------------------------------

describe('analysisStatus on conflicts-basic (H5)', () => {
  const FIXTURE = readFixtureFiles('conflicts-basic');
  let rubrics: LoadedRubric[] = [];
  let shipped: ShippedRubric[] = [];
  let packet: Packet;
  let base: Manifest;
  let finding: AcceptedFinding;

  beforeAll(async () => {
    rubrics = await loadShippedRubrics();
    shipped = rubrics.map((r) => r.ref);
    const source = new MemoryFileSource(FIXTURE);
    packet = await preparePacket(source, { toolVersion: '0.0.0', rubrics });
    base = buildManifest({
      index: packet.index,
      previous: null,
      runId: 'run-1',
      partsRead: packet.index.parts.map((p) => p.n),
      toolVersion: '0.0.0',
      configHash: 'b'.repeat(64),
      now: '2026-12-11T10:00:00.000Z',
    });
    const hash = (p: string) => packet.index.inventory.find((e) => e.path === p)?.contentHash;
    const result = await validateFindings(
      {
        schemaVersion: 1,
        packetId: packet.index.packetId,
        runId: 'run-1',
        producedBy: { client: 'claude' },
        coverage: { partsRead: packet.index.parts.map((p) => p.n) },
        findings: [
          {
            kind: 'contradiction',
            severity: 'error',
            title: 'npm vs pnpm',
            rationale: 'r',
            clients: ['claude', 'codex'],
            rubricRefs: ['cross-client/contradictory-directives@2'],
            confidence: 0.9,
            citations: [
              {
                path: 'CLAUDE.md',
                contentHash: hash('CLAUDE.md'),
                quote: 'Always use npm to install dependencies and to run scripts.',
                role: 'a',
              },
              {
                path: 'AGENTS.md',
                contentHash: hash('AGENTS.md'),
                quote: 'Never use npm, use pnpm for every install and script.',
                role: 'b',
              },
            ],
          },
        ],
      },
      {
        index: packet.index,
        rubrics,
        read: (p) => source.read(p),
        now: '2026-12-11T10:00:00.000Z',
      },
    );
    if (!result.ok || !result.accepted[0]) throw new Error(JSON.stringify(result));
    finding = result.accepted[0];
  });

  /** Status of `files` (default: the fixture) against the analysis, as `/api/status` computes it. */
  async function statusOf(
    files: Map<string, Uint8Array | string> = FIXTURE,
    options: { manifest?: Manifest; shipped?: ShippedRubric[] } = {},
  ) {
    const graph = await scan(new MemoryFileSource(files));
    const manifest = options.manifest ?? base;
    const now = options.shipped ?? shipped;
    return analysisStatus({
      manifest,
      graph,
      findings: servedFindings([finding], graph, now, manifest.rubrics),
      triage: [],
      rubrics: now,
    });
  }

  function edit(changes: Record<string, string | null>): Map<string, Uint8Array | string> {
    const files = new Map<string, Uint8Array | string>(FIXTURE);
    for (const [path, text] of Object.entries(changes)) {
      if (text === null) files.delete(path);
      else files.set(path, text);
    }
    return files;
  }

  it('is fresh and up to date right after an analysis that read every part', async () => {
    const status = await statusOf();
    expect(status).toMatchObject({
      state: 'fresh',
      upToDate: true,
      added: [],
      changed: [],
      removed: [],
      unanalyzed: [],
      rubricChanged: [],
      counts: { added: 0, changed: 0, removed: 0, unanalyzed: 0 },
      findings: { total: 1, stale: 0, staleRubric: 0, dismissed: 0 },
    });
    expect(StatusResponseSchema.parse(status)).toEqual(status);
    expect(statusSummary(status)).toBe('Analysis is up to date.');
  });

  it('add: a new agent file makes it stale; findings stay current', async () => {
    const status = await statusOf(
      edit({
        '.claude/skills/new-skill/SKILL.md': '---\nname: new-skill\ndescription: New.\n---\n',
      }),
    );
    expect(status).toMatchObject({
      state: 'stale',
      upToDate: false,
      added: ['.claude/skills/new-skill/SKILL.md'],
      findings: { stale: 0 },
    });
    expect(statusSummary(status)).toBe('1 file changed since analysis.');
  });

  it('change: an edited cited file makes the file and its finding stale', async () => {
    const text = new TextDecoder().decode(FIXTURE.get('CLAUDE.md'));
    const status = await statusOf(edit({ 'CLAUDE.md': `${text}\n- One more line.\n` }));
    expect(status).toMatchObject({
      state: 'stale',
      changed: ['CLAUDE.md'],
      findings: { total: 1, stale: 1, staleRubric: 0 },
    });
    expect(statusSummary(status)).toBe('1 file changed since analysis, 1 finding stale.');
  });

  it('delete: a removed cited file is listed and its finding is stale', async () => {
    const status = await statusOf(edit({ 'AGENTS.md': null }));
    expect(status).toMatchObject({
      state: 'stale',
      removed: ['AGENTS.md'],
      findings: { stale: 1 },
    });
  });

  it('rubric bump: a new version makes the analysis and the citing findings stale-rubric', async () => {
    const bumped = shipped.map((r) =>
      r.id === 'cross-client' ? { ...r, version: r.version + 1, hash: 'e'.repeat(64) } : r,
    );
    const status = await statusOf(FIXTURE, { shipped: bumped });
    expect(status).toMatchObject({
      state: 'stale',
      upToDate: false,
      changed: [],
      rubricChanged: [{ id: 'cross-client', change: 'version', analysed: 2, shipped: 3 }],
      findings: { stale: 1, staleRubric: 1 },
    });
    expect(statusSummary(status)).toBe('1 finding stale, 1 rubric changed.');
  });

  it('rubric text change at the same version is stale-rubric too', async () => {
    const edited = shipped.map((r) =>
      r.id === 'cross-client' ? { ...r, hash: 'e'.repeat(64) } : r,
    );
    const status = await statusOf(FIXTURE, { shipped: edited });
    expect(status.rubricChanged).toEqual([
      { id: 'cross-client', change: 'content', analysed: 2, shipped: 2 },
    ]);
    expect(status.findings).toMatchObject({ stale: 1, staleRubric: 1 });
  });

  it('a newly applicable or removed rubric is a rubric change', async () => {
    const extra = { id: 'claude-extra', client: 'claude', version: 1, hash: 'd'.repeat(64) };
    const unrelated = { id: 'gemini', client: 'gemini', version: 1, hash: 'd'.repeat(64) };
    const added = await statusOf(FIXTURE, { shipped: [...shipped, extra, unrelated] });
    expect(added.rubricChanged).toEqual([{ id: 'claude-extra', change: 'added', shipped: 1 }]);
    expect(added.state).toBe('stale');
    const removed = await statusOf(FIXTURE, { shipped: [] });
    expect(removed.rubricChanged).toContainEqual({
      id: 'cross-client',
      change: 'removed',
      analysed: 2,
    });
    expect(removed.rubricChanged?.every((c) => c.change === 'removed')).toBe(true);
    expect(removed.rubricChanged).toHaveLength(shipped.length);
  });

  it('unanalysed: packed files in parts the host did not read keep it from being up to date', async () => {
    const partial = buildManifest({
      index: packet.index,
      previous: null,
      runId: 'run-1',
      partsRead: [],
      toolVersion: '0.0.0',
      configHash: 'b'.repeat(64),
      now: '2026-12-11T10:00:00.000Z',
    });
    const status = await statusOf(FIXTURE, { manifest: partial });
    const packed = packet.index.inventory
      .filter((e) => e.inclusion !== 'omitted' && e.kind !== 'file')
      .map((e) => e.path)
      .sort();
    expect(packed.length).toBeGreaterThan(0);
    expect(status).toMatchObject({ state: 'fresh', upToDate: false, unanalyzed: packed });
    expect(status.counts.unanalyzed).toBe(packed.length);
    expect(statusSummary(status)).toBe(`${packed.length} files not analysed yet.`);
  });

  it('writes under .skills-visualizer/ never make it stale', async () => {
    const status = await statusOf(
      edit({
        '.skills-visualizer/report.md': '# Report\n\nAlways use npm.\n',
        '.skills-visualizer/packet/part-000.md': '# Part 0\n',
        '.skills-visualizer/findings/inbox/run-2.json': '{}',
        '.skills-visualizer/triage.json': '{}',
        '.skills-visualizer/config.json': '{"schemaVersion":1}',
        '.skills-visualizer/AGENTS.md': '- planted\n',
        '.skills-visualizer/.claude/skills/x/SKILL.md': '---\nname: x\ndescription: X.\n---\n',
        '.skills-visualizer/.cursor/rules/r.mdc': '---\nalwaysApply: true\n---\nx\n',
      }),
    );
    expect(status).toMatchObject({ state: 'fresh', upToDate: true, added: [], changed: [] });
  });
});

// --- PR #33 review round 1 -------------------------------------------------------------------

describe('analysisStatus review fixes (H5 R1)', () => {
  let rubrics: LoadedRubric[] = [];
  beforeAll(async () => {
    rubrics = await loadShippedRubrics();
  });

  async function analysed(
    files: Record<string, string>,
    partsRead?: (index: Packet['index']) => number[],
  ) {
    const source = new MemoryFileSource(files);
    const packet = await preparePacket(source, { toolVersion: '0.0.0', rubrics });
    const manifest = buildManifest({
      index: packet.index,
      previous: null,
      runId: 'run-1',
      partsRead: partsRead ? partsRead(packet.index) : packet.index.parts.map((p) => p.n),
      toolVersion: '0.0.0',
      configHash: 'b'.repeat(64),
      now: '2026-12-11T10:00:00.000Z',
    });
    return { packet, manifest };
  }

  async function statusFor(
    files: Record<string, string>,
    manifest: Manifest,
    findings: AcceptedFinding[] = [],
    shipped: ShippedRubric[] = rubrics.map((r) => r.ref),
  ) {
    const graph = await scan(new MemoryFileSource(files));
    return analysisStatus({
      manifest,
      graph,
      findings: servedFindings(findings, graph, shipped, manifest.rubrics),
      triage: [],
      rubrics: shipped,
    });
  }

  it('freshness follows the latest analysis; a historical stale finding is counted, not blocking', async () => {
    const files = { 'AGENTS.md': '- Never use npm.\n' };
    const { manifest } = await analysed(files);
    const old = {
      id: 'f'.repeat(64),
      state: 'stale',
      rubricRefs: [],
      citations: [{ path: 'AGENTS.md', contentHash: 'c'.repeat(64), nodeId: 'x' }],
    } as unknown as AcceptedFinding;
    const status = await statusFor(files, manifest, [old]);
    expect(status).toMatchObject({ state: 'fresh', upToDate: true, findings: { stale: 1 } });
    expect(statusSummary(status)).toBe('Analysis is up to date.');
  });

  it('added uses the packet rules: a newly created linked Markdown file counts', async () => {
    const before = { 'AGENTS.md': '- See [the guide](docs/guide.md).\n' };
    const { manifest } = await analysed(before);
    const status = await statusFor(
      { ...before, 'docs/guide.md': '- Always run the tests.\n' },
      manifest,
    );
    expect(status.added).toEqual(['docs/guide.md']);
    expect(status.state).toBe('stale');
  });

  it('added excludes new files prepare would omit (prose-only linked Markdown)', async () => {
    const before = {
      'AGENTS.md': '- See [the guide](docs/guide.md) and [notes](docs/notes.md).\n',
    };
    const { manifest } = await analysed(before);
    const after = {
      ...before,
      'docs/guide.md': '- Always run the tests.\n',
      'docs/notes.md': 'Just some prose about the project history, nothing to follow.\n',
    };
    const source = new MemoryFileSource(after);
    const graph = await scan(source);
    const unpacked = await unpackedNewFiles(graph, manifest, (p) => source.read(p as RepoPath));
    expect([...unpacked]).toEqual(['docs/notes.md']);
    const status = analysisStatus({ manifest, graph, findings: [], triage: [], unpacked });
    expect(status.added).toEqual(['docs/guide.md']);
    // And prepare indeed omits the prose-only file.
    const packet = await preparePacket(source, { toolVersion: '0.0.0', rubrics });
    expect(packet.index.inventory.find((e) => e.path === 'docs/notes.md')?.inclusion).toBe(
      'omitted',
    );
    expect(packet.index.inventory.find((e) => e.path === 'docs/guide.md')?.inclusion).toBe(
      'directives',
    );
  });

  it('manifests written before H5 count nothing as covered', async () => {
    const files = { 'AGENTS.md': '- a\n' };
    const { manifest } = await analysed(files);
    const { coverageVersion: _v, ...legacy } = manifest;
    const status = await statusFor(files, legacy);
    expect(status).toMatchObject({ state: 'fresh', upToDate: false, unanalyzed: ['AGENTS.md'] });
  });

  it('unreadable results are their own state', async () => {
    const graph = await scan(new MemoryFileSource({ 'AGENTS.md': '- a\n' }));
    const status = analysisStatus({
      manifest: null,
      graph,
      findings: [],
      triage: [],
      unreadable: true,
    });
    expect(status).toMatchObject({ state: 'unreadable', upToDate: false });
    expect(statusSummary(status)).toContain('unreadable');
  });

  it('unanalyzed includes packed directives the host skipped', async () => {
    const files = {
      'AGENTS.md': '- See [the guide](docs/guide.md).\n',
      'docs/guide.md': '- Always run the tests.\n',
    };
    const { manifest } = await analysed(files);
    const skipped: Manifest = {
      ...manifest,
      files: manifest.files.map((f) => (f.path === 'docs/guide.md' ? { ...f, covered: false } : f)),
    };
    expect(manifest.files.find((f) => f.path === 'docs/guide.md')?.inclusion).toBe('directives');
    const status = await statusFor(files, skipped);
    expect(status).toMatchObject({
      state: 'fresh',
      upToDate: false,
      unanalyzed: ['docs/guide.md'],
    });
  });

  it('a state directory in any letter case is never scanned', async () => {
    const files = { 'AGENTS.md': '- a\n' };
    const { manifest } = await analysed(files);
    const status = await statusFor(
      {
        ...files,
        '.Skills-Visualizer/AGENTS.md': '- planted\n',
        'sub/.SKILLS-VISUALIZER/.claude/skills/x/SKILL.md': '---\nname: x\ndescription: X.\n---\n',
      },
      manifest,
    );
    expect(status).toMatchObject({ state: 'fresh', upToDate: true, added: [] });
  });

  it('serves only shipped-grammar rubric ids; others are redacted', async () => {
    const files = { 'AGENTS.md': '- a\n' };
    const { manifest } = await analysed(files);
    const restored: Manifest = {
      ...manifest,
      rubrics: [
        ...manifest.rubrics,
        { id: 'Bad Id; rm -rf', version: 1, hash: 'a'.repeat(64) },
        { id: 'ghp_SENTINELNOTASECRET0123456789abcdef', version: 1, hash: 'a'.repeat(64) },
      ],
    };
    const status = await statusFor(files, restored);
    expect(status.rubricChanged?.map((r) => r.id).sort()).toEqual([
      'redacted-rubric-1',
      'redacted-rubric-2',
    ]);
    const json = JSON.stringify(StatusResponseSchema.parse(status));
    expect(json).not.toContain('rm -rf');
    expect(json).not.toContain('SENTINELNOTASECRET');
  });

  it('screens the displayed form of a path too (credential split by a zero-width space)', async () => {
    const split = 'ghp_SENTINELNOTASECRET​0123456789abcdef/AGENTS.md';
    const { manifest } = await analysed({ 'AGENTS.md': '- a\n' });
    const status = await statusFor({ 'AGENTS.md': '- a\n', [split]: '- b\n' }, manifest);
    expect(status.added).toEqual([]);
    expect(JSON.stringify(status)).not.toContain('SENTINELNOTASECRET');
  });

  it('caps the rubric-change list and keeps the total', async () => {
    const files = { 'AGENTS.md': '- a\n' };
    const { manifest } = await analysed(files);
    const many: Manifest = {
      ...manifest,
      rubrics: Array.from({ length: 1000 }, (_, i) => ({
        id: `r${String(i).padStart(4, '0')}`,
        version: 1,
        hash: 'a'.repeat(64),
      })),
    };
    const status = await statusFor(files, many);
    // 1000 removed + the 4 shipped rubrics that apply to an AGENTS.md-only repo (agentskills,
    // codex, cross-client, cursor) as added.
    expect(status.counts.rubricChanged).toBe(1004);
    expect(status.rubricChanged).toHaveLength(100);
    expect(StatusResponseSchema.safeParse(status).success).toBe(true);
    expect(statusSummary(status)).toContain('1004 rubrics changed');
  });
});
