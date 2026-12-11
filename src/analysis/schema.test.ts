import { describe, expect, it } from 'vitest';
import {
  type AcceptedFindings,
  AcceptedFindingsSchema,
  type AnalysisConfig,
  AnalysisConfigSchema,
  type FindingIn,
  type FindingsIn,
  FindingsInSchema,
  type Manifest,
  ManifestSchema,
  type PacketIndex,
  PacketIndexSchema,
  type RubricFrontmatter,
  RubricFrontmatterSchema,
  type Triage,
  TriageSchema,
} from './schema';

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const AT = '2026-12-11T10:00:00.000Z';

const packet: PacketIndex = {
  schemaVersion: 1,
  packetId: HASH_A,
  toolVersion: '0.1.0',
  budgetTokens: 40_000,
  rubrics: [{ id: 'cross-client', client: 'cross-client', version: 1, hash: HASH_B }],
  inventory: [
    {
      path: 'CLAUDE.md',
      nodeId: 'instruction:CLAUDE.md',
      kind: 'instruction',
      engine: 'claude',
      contentHash: HASH_A,
      bytes: 120,
      tokensEst: 35,
      inclusion: 'full',
      flags: [],
    },
    {
      path: '.env',
      nodeId: 'file:.env',
      kind: 'file',
      engine: 'shared',
      contentHash: HASH_B,
      bytes: 10,
      tokensEst: 3,
      inclusion: 'omitted',
      omittedReason: 'secret-bearing',
      flags: ['secret-bearing'],
    },
  ],
  stacks: [{ client: 'claude', dir: '.', nodeIds: ['instruction:CLAUDE.md'] }],
  pairs: [
    {
      id: 'p001',
      a: 'instruction:CLAUDE.md',
      b: 'instruction:AGENTS.md',
      score: 3.5,
      reasons: ['same-stack', 'opposing-directives'],
      part: 1,
    },
  ],
  parts: [
    { n: 0, file: 'part-000.md', tokensEst: 900, paths: [], pairIds: [] },
    { n: 1, file: 'part-001.md', tokensEst: 1200, paths: ['CLAUDE.md'], pairIds: ['p001'] },
  ],
};

const finding: FindingIn = {
  kind: 'conflict',
  severity: 'warning',
  title: 'npm vs pnpm',
  rationale: 'CLAUDE.md says always npm; AGENTS.md says never npm.',
  clients: ['claude', 'codex'],
  rubricRefs: ['cross-client/contradictory-directives@1'],
  pairId: 'p001',
  citations: [
    { path: 'CLAUDE.md', contentHash: HASH_A, quote: 'always use npm', lineHint: 3, role: 'a' },
    { path: 'AGENTS.md', contentHash: HASH_B, quote: 'never use npm', role: 'b' },
  ],
  confidence: 0.9,
};

const findingsIn: FindingsIn = {
  schemaVersion: 1,
  packetId: HASH_A,
  runId: 'run-2026-12-11_01',
  producedBy: { client: 'claude', model: 'self-reported' },
  coverage: { partsRead: [0, 1] },
  findings: [finding],
};

const span = (offset: number) => ({ offset, line: 1, column: offset + 1 });

const accepted: AcceptedFindings = {
  schemaVersion: 1,
  findings: [
    {
      ...finding,
      id: HASH_B,
      citations: finding.citations.map((c, i) => ({
        ...c,
        nodeId: i === 0 ? 'instruction:CLAUDE.md' : 'instruction:AGENTS.md',
        start: span(0),
        end: span(c.quote.length),
      })),
      validatedAt: AT,
      runIds: ['run-2026-12-11_01'],
      hosts: ['claude', 'codex'],
      state: 'current',
    },
  ],
};

const manifest: Manifest = {
  schemaVersion: 1,
  toolVersion: '0.1.0',
  analyzedAt: AT,
  packetId: HASH_A,
  runIds: ['run-1'],
  rubrics: [{ id: 'cross-client', version: 1, hash: HASH_B }],
  configHash: HASH_A,
  files: [{ path: 'CLAUDE.md', contentHash: HASH_A, inclusion: 'full' }],
  partsCovered: [0, 1],
};

const triage: Triage = {
  schemaVersion: 1,
  entries: [
    { findingId: HASH_B, state: 'dismissed', note: 'intentional', at: AT },
    { findingId: HASH_A, state: 'accepted', at: AT },
  ],
};

const config: AnalysisConfig = {
  schemaVersion: 1,
  clients: ['claude', 'cursor'],
  rubricOverrides: ['rubrics/local.rubric.md'],
  exclude: ['docs/**'],
  budgetTokens: 20_000,
  annotationsDefault: 'on',
};

const rubric: RubricFrontmatter = {
  schemaVersion: 1,
  id: 'claude',
  client: 'claude',
  version: 1,
  verifiedAt: '2026-12-11',
  sources: [{ title: 'Claude Code memory', url: 'https://docs.example.com/memory' }],
  models: [{ match: 'opus*', note: 'advisory only' }],
};

describe('analysis schemas round-trip', () => {
  it.each([
    ['packet index', PacketIndexSchema, packet],
    ['findings in', FindingsInSchema, findingsIn],
    ['accepted findings', AcceptedFindingsSchema, accepted],
    ['manifest', ManifestSchema, manifest],
    ['triage', TriageSchema, triage],
    ['config', AnalysisConfigSchema, config],
    ['minimal config', AnalysisConfigSchema, { schemaVersion: 1 }],
    ['rubric frontmatter', RubricFrontmatterSchema, rubric],
  ] as const)('%s', (_name, schema, sample) => {
    const parsed = schema.parse(JSON.parse(JSON.stringify(sample)));
    expect(parsed).toEqual(sample);
  });
});

function withFinding(patch: Partial<FindingIn>): unknown {
  return { ...findingsIn, findings: [{ ...finding, ...patch }] };
}

describe('analysis schemas reject invalid input', () => {
  it.each([
    ['unknown finding kind', withFinding({ kind: 'bug' as FindingIn['kind'] })],
    ['more than 6 citations', withFinding({ citations: Array(7).fill(finding.citations[0]) })],
    ['no citations', withFinding({ citations: [] })],
    [
      'quote over 600 chars',
      withFinding({ citations: [{ ...finding.citations[0], quote: 'x'.repeat(601) }] as never }),
    ],
    ['title over 120 chars', withFinding({ title: 't'.repeat(121) })],
    ['rationale over 2000 chars', withFinding({ rationale: 'r'.repeat(2001) })],
    ['confidence above 1', withFinding({ confidence: 1.5 })],
    ['malformed rubric ref', withFinding({ rubricRefs: ['memory hierarchy'] })],
    [
      'path traversal in citation',
      withFinding({ citations: [{ ...finding.citations[0], path: '../etc/passwd' }] as never }),
    ],
    [
      'absolute citation path',
      withFinding({ citations: [{ ...finding.citations[0], path: '/etc/passwd' }] as never }),
    ],
    ['runId with path separator', { ...findingsIn, runId: '../x' }],
    ['more than 300 findings', { ...findingsIn, findings: Array(301).fill(finding) }],
    ['missing schemaVersion', (({ schemaVersion: _, ...rest }) => rest)(findingsIn)],
    ['wrong schemaVersion', { ...findingsIn, schemaVersion: 2 }],
  ])('findings in: %s', (_name, sample) => {
    expect(FindingsInSchema.safeParse(sample).success).toBe(false);
  });

  it('rejects an unknown pair reason and a missing schemaVersion in the packet index', () => {
    const badPair = { ...packet, pairs: [{ ...packet.pairs[0], reasons: ['vibes'] }] };
    expect(PacketIndexSchema.safeParse(badPair).success).toBe(false);
    const { schemaVersion: _, ...noVersion } = packet;
    expect(PacketIndexSchema.safeParse(noVersion).success).toBe(false);
  });

  it('rejects missing schemaVersion on every persisted file', () => {
    for (const [schema, sample] of [
      [AcceptedFindingsSchema, accepted],
      [ManifestSchema, manifest],
      [TriageSchema, triage],
      [AnalysisConfigSchema, config],
      [RubricFrontmatterSchema, rubric],
    ] as const) {
      const { schemaVersion: _, ...rest } = sample;
      expect(schema.safeParse(rest).success).toBe(false);
    }
  });

  it('rejects invalid config, triage, and rubric values', () => {
    expect(AnalysisConfigSchema.safeParse({ ...config, clients: ['gemini'] }).success).toBe(false);
    expect(AnalysisConfigSchema.safeParse({ ...config, budgetTokens: 0 }).success).toBe(false);
    expect(
      TriageSchema.safeParse({ ...triage, entries: [{ ...triage.entries[0], state: 'snoozed' }] })
        .success,
    ).toBe(false);
    expect(RubricFrontmatterSchema.safeParse({ ...rubric, sources: [] }).success).toBe(false);
    expect(
      RubricFrontmatterSchema.safeParse({
        ...rubric,
        sources: [{ title: 'x', url: 'javascript:alert(1)' }],
      }).success,
    ).toBe(false);
  });

  it('rejects an accepted finding with an unknown state', () => {
    const bad = { ...accepted, findings: [{ ...accepted.findings[0], state: 'fresh' }] };
    expect(AcceptedFindingsSchema.safeParse(bad).success).toBe(false);
  });
});
