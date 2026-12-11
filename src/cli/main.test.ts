import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContextResponseSchema, PacketIndexSchema, StatusResponseSchema } from '../analysis/schema';
import { TOOL_VERSION } from '../analysis/version';
import { AgentGraphSchema } from '../core';
import { materializeFixture } from '../test-support/fixtures';
import { STALE_PATH, seedFindings } from '../test-support/seed-findings';
import {
  type CliIo,
  parseAnalyzePrepareArgs,
  parseAnalyzeSubmitArgs,
  parseCommand,
  parseContextArgs,
  parseScanArgs,
  parseServerArgs,
  parseStatusArgs,
  parseViewArgs,
  run,
  statusErrorMessage,
  terminalJson,
  viewUrl,
} from './main';

describe('parseCommand', () => {
  it.each(['scan', 'dev', 'serve', 'analyze', 'context', 'status', 'report', 'view'] as const)(
    'recognizes %s',
    (command) => {
      expect(parseCommand([command, 'fixtures/cursor-basic'])).toBe(command);
    },
  );

  it('returns null for unknown or missing commands', () => {
    expect(parseCommand(['deploy'])).toBeNull();
    expect(parseCommand([])).toBeNull();
  });
});

describe('parseScanArgs', () => {
  it('parses dir and --out', () => {
    expect(parseScanArgs(['.'])).toEqual({ dir: '.' });
    expect(parseScanArgs(['repo', '--out', 'g.json'])).toEqual({ dir: 'repo', out: 'g.json' });
    expect(parseScanArgs(['--out=g.json', 'repo'])).toEqual({ dir: 'repo', out: 'g.json' });
  });

  it('rejects missing dir, dangling --out, and unknown flags', () => {
    expect(parseScanArgs([])).toBeNull();
    expect(parseScanArgs([''])).toBeNull();
    expect(parseScanArgs(['repo', '--out='])).toBeNull();
    expect(parseScanArgs(['repo', '--out'])).toBeNull();
    expect(parseScanArgs(['repo', '--verbose'])).toBeNull();
  });
});

describe('parseServerArgs', () => {
  it('defaults dir to . and parses --port', () => {
    expect(parseServerArgs([])).toEqual({ dir: '.' });
    expect(parseServerArgs(['repo', '--port', '5000'])).toEqual({ dir: 'repo', port: 5000 });
    expect(parseServerArgs(['--port=6000'])).toEqual({ dir: '.', port: 6000 });
  });

  it('rejects bad ports, extra dirs, and unknown flags', () => {
    expect(parseServerArgs(['--port'])).toBeNull();
    expect(parseServerArgs(['--port', '0'])).toBeNull();
    expect(parseServerArgs(['--port', '70000'])).toBeNull();
    expect(parseServerArgs(['--port', '12ab'])).toBeNull();
    expect(parseServerArgs(['a', 'b'])).toBeNull();
    expect(parseServerArgs(['--host', '0.0.0.0'])).toBeNull();
  });
});

function captureIo(cwd: string) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (t) => out.push(t), stderr: (t) => err.push(t), cwd };
  return { io, out, err };
}

describe('scan command', () => {
  let repo = '';
  let outDir = '';

  beforeAll(async () => {
    repo = await materializeFixture('cursor-basic');
    outDir = await mkdtemp(path.join(tmpdir(), 'sv-out-'));
  });

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
    await rm(outDir, { recursive: true, force: true });
  });

  it('prints schema-v1 graph JSON for a materialized fixture', async () => {
    const { io, out, err } = captureIo(path.dirname(repo));
    expect(await run(['scan', path.basename(repo)], io)).toBe(0);
    const graph = AgentGraphSchema.parse(JSON.parse(out.join('')));
    expect(graph.schemaVersion).toBe(1);
    expect(graph.nodes.some((n) => n.id === 'skill:.cursor/skills/code-review')).toBe(true);
    expect(err.join('\n')).toMatch(/^nodes: \d+/);
    expect(out.join('')).not.toContain('SENTINEL-NOT-A-SECRET');
  });

  it('identifies the source by folder name only, never the absolute path', async () => {
    const { io, out, err } = captureIo(outDir);
    expect(await run(['scan', repo], io)).toBe(0);
    const graph = AgentGraphSchema.parse(JSON.parse(out.join('')));
    expect(graph.source.id).toBe(`local:${path.basename(repo)}`);
    expect(out.join('')).not.toContain(path.dirname(repo));
    expect(err.join('')).not.toContain(path.dirname(repo));
  });

  it('writes to --out instead of stdout', async () => {
    const { io, out } = captureIo(outDir);
    expect(await run(['scan', repo, '--out', 'graph.json'], io)).toBe(0);
    expect(out).toEqual([]);
    AgentGraphSchema.parse(JSON.parse(await readFile(path.join(outDir, 'graph.json'), 'utf8')));
  });

  it('fails with a message for a missing directory and usage for bad args', async () => {
    const missing = captureIo(outDir);
    expect(await run(['scan', 'does-not-exist'], missing.io)).toBe(1);
    expect(missing.err.join('')).toContain('skills-visualizer scan:');
    const usage = captureIo(outDir);
    expect(await run(['scan'], usage.io)).toBe(2);
    expect(usage.err.join('')).toContain('Usage:');
  });
});

describe('parseAnalyzePrepareArgs', () => {
  it('parses dir, budget, max pairs, and flags', () => {
    expect(parseAnalyzePrepareArgs([])).toEqual({ dir: '.', changedOnly: false });
    expect(
      parseAnalyzePrepareArgs(['repo', '--budget', '30000', '--max-pairs=10', '--changed-only']),
    ).toEqual({ dir: 'repo', budget: 30000, maxPairs: 10, changedOnly: true });
    expect(parseAnalyzePrepareArgs(['--json', '--budget=4000'])).toEqual({
      dir: '.',
      budget: 4000,
      changedOnly: false,
    });
  });

  it('rejects bad numbers, extra dirs, and unknown flags', () => {
    expect(parseAnalyzePrepareArgs(['--budget', '100'])).toBeNull();
    expect(parseAnalyzePrepareArgs(['--budget'])).toBeNull();
    expect(parseAnalyzePrepareArgs(['--max-pairs', '-1'])).toBeNull();
    expect(parseAnalyzePrepareArgs(['--max-pairs', '99999'])).toBeNull();
    expect(parseAnalyzePrepareArgs(['a', 'b'])).toBeNull();
    expect(parseAnalyzePrepareArgs(['--changed-only=yes'])).toBeNull();
    expect(parseAnalyzePrepareArgs(['--verbose'])).toBeNull();
  });
});

describe('analyze prepare command', () => {
  let repo = '';

  beforeAll(async () => {
    repo = await materializeFixture('conflicts-basic');
  });

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('writes graph, index, and parts under .skills-visualizer and prints a summary', async () => {
    const { io, out, err } = captureIo(repo);
    expect(await run(['analyze', 'prepare', '.'], io)).toBe(0);
    const summary = JSON.parse(out.join(''));
    const state = path.join(repo, '.skills-visualizer');
    const index = PacketIndexSchema.parse(
      JSON.parse(await readFile(path.join(state, 'packet', 'index.json'), 'utf8')),
    );
    expect(summary).toEqual({
      packetId: index.packetId,
      dir: '.skills-visualizer/packet',
      parts: index.parts.map((p) => ({ file: p.file, tokensEst: p.tokensEst })),
      indexTokensEst: expect.any(Number),
      pairs: index.pairs.length,
      pairsCapped: false,
      omitted: 0,
      tokensTotal: index.parts.reduce((sum, p) => sum + p.tokensEst, summary.indexTokensEst),
    });
    expect(summary.indexTokensEst).toBeGreaterThan(0);
    expect(index.toolVersion).toBe(TOOL_VERSION);
    expect((await readdir(path.join(state, 'packet'))).sort()).toEqual([
      'graph.json',
      'index.json',
      ...index.parts.map((p) => p.file),
    ]);
    // One published generation, no staging or retired directories left behind.
    const entries = (await readdir(state)).sort();
    expect(entries).toHaveLength(4);
    expect(entries.slice(0, 3)).toEqual(['.gitignore', 'findings', 'packet']);
    expect(entries[3]).toMatch(/^packet-gen-[0-9a-f-]{36}$/);
    expect(await readdir(path.join(state, 'findings'))).toEqual(['inbox']);
    const written = JSON.parse(await readFile(path.join(state, 'packet', 'graph.json'), 'utf8'));
    expect(written.schemaVersion).toBe(1);
    expect(JSON.stringify(written)).not.toContain('frontmatter');
    expect(await readFile(path.join(state, '.gitignore'), 'utf8')).toBe(
      '*\n!config.json\n!.gitignore\n',
    );
    expect(err.join('')).toContain('analyze prepare:');
    expect(out.join('') + err.join('')).not.toContain(path.dirname(repo));
  });

  it('is repeatable: a second run (state dir present) gives the same packet', async () => {
    const first = captureIo(repo);
    const second = captureIo(repo);
    expect(await run(['analyze', 'prepare'], first.io)).toBe(0);
    expect(await run(['analyze', 'prepare'], second.io)).toBe(0);
    expect(second.out.join('')).toBe(first.out.join(''));
  });

  it('--changed-only falls back to everything without a manifest, uses it when present', async () => {
    const none = captureIo(repo);
    expect(await run(['analyze', 'prepare', '--changed-only'], none.io)).toBe(0);
    expect(none.err.join('')).toContain('no previous analysis');
    const state = path.join(repo, '.skills-visualizer');
    const index = PacketIndexSchema.parse(
      JSON.parse(await readFile(path.join(state, 'packet', 'index.json'), 'utf8')),
    );
    // A results generation as `analyze submit` publishes it (link → results-gen-<uuid>).
    const generation = 'results-gen-00000000-0000-4000-8000-000000000000';
    await mkdir(path.join(state, generation), { mode: 0o700 });
    await symlink(generation, path.join(state, 'results'));
    await writeFile(
      path.join(state, generation, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        toolVersion: TOOL_VERSION,
        analyzedAt: '2026-12-11T10:00:00.000Z',
        packetId: index.packetId,
        runIds: ['run-1'],
        rubrics: index.rubrics.map(({ id, version, hash }) => ({ id, version, hash })),
        configHash: '0'.repeat(64),
        coverageVersion: 2,
        files: index.inventory.map((e) => ({
          path: e.path,
          contentHash: e.contentHash,
          inclusion: e.inclusion,
          covered: true,
        })),
        partsCovered: [0, 1],
      }),
      { mode: 0o600 },
    );
    const unchanged = captureIo(repo);
    expect(await run(['analyze', 'prepare', '--changed-only'], unchanged.io)).toBe(0);
    const summary = JSON.parse(unchanged.out.join(''));
    expect(summary.parts).toHaveLength(1);
    expect(summary.omitted).toBe(index.inventory.length);
    // Fewer, stale part files are removed.
    expect((await readdir(path.join(state, 'packet'))).sort()).toEqual([
      'graph.json',
      'index.json',
      'part-000.md',
    ]);
    await rm(path.join(state, 'results'));
    await rm(path.join(state, generation), { recursive: true });
  });

  it('refuses a symlinked state directory and reports usage errors', async () => {
    const other = await mkdtemp(path.join(tmpdir(), 'sv-target-'));
    const linked = await materializeFixture('conflicts-basic');
    try {
      await symlink(other, path.join(linked, '.skills-visualizer'));
      const { io, err } = captureIo(linked);
      expect(await run(['analyze', 'prepare'], io)).toBe(1);
      expect(err.join('')).toContain('not a private plain directory');
      expect(await readdir(other)).toEqual([]);
    } finally {
      await rm(other, { recursive: true, force: true });
      await rm(linked, { recursive: true, force: true });
    }
    const shared = await materializeFixture('conflicts-basic');
    try {
      await mkdir(path.join(shared, '.skills-visualizer'), { mode: 0o777 });
      await chmod(path.join(shared, '.skills-visualizer'), 0o777);
      const { io, err } = captureIo(shared);
      expect(await run(['analyze', 'prepare'], io)).toBe(1);
      expect(err.join('')).toContain('not a private plain directory');
    } finally {
      await rm(shared, { recursive: true, force: true });
    }
    const usage = captureIo(repo);
    expect(await run(['analyze'], usage.io)).toBe(2);
    expect(await run(['analyze', 'bogus'], usage.io)).toBe(2);
    expect(await run(['analyze', 'submit'], usage.io)).toBe(2);
    expect(usage.err.join('')).toContain('Usage:');
  });
});

describe('analyze prepare --changed-only manifest reading', () => {
  it('ignores a symlinked or oversized manifest', async () => {
    const repo = await materializeFixture('conflicts-basic');
    const outside = await mkdtemp(path.join(tmpdir(), 'sv-manifest-'));
    try {
      expect(await run(['analyze', 'prepare'], captureIo(repo).io)).toBe(0);
      const state = path.join(repo, '.skills-visualizer');
      const results = path.join(state, 'results');
      await mkdir(results, { mode: 0o700 });
      await writeFile(path.join(outside, 'manifest.json'), '{}');
      await symlink(path.join(outside, 'manifest.json'), path.join(results, 'manifest.json'));
      const linked = captureIo(repo);
      expect(await run(['analyze', 'prepare', '--changed-only'], linked.io)).toBe(0);
      expect(linked.err.join('')).toContain('no previous analysis');
      await rm(path.join(results, 'manifest.json'));
      await writeFile(path.join(results, 'manifest.json'), ' '.repeat(16 * 1024 * 1024 + 1));
      const big = captureIo(repo);
      expect(await run(['analyze', 'prepare', '--changed-only'], big.io)).toBe(0);
      expect(big.err.join('')).toContain('no previous analysis');
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe('parseContextArgs', () => {
  it('parses dir, --client, and --at (normalized); defaults dir and --at to .', () => {
    expect(parseContextArgs(['--client', 'codex'])).toEqual({ dir: '.', client: 'codex', at: '.' });
    expect(parseContextArgs(['repo', '--client=claude', '--at', 'src/./foo/', '--json'])).toEqual({
      dir: 'repo',
      client: 'claude',
      at: 'src/foo',
    });
  });

  it('rejects a missing or unknown client, paths outside the repo, and unknown flags', () => {
    expect(parseContextArgs([])).toBeNull();
    expect(parseContextArgs(['--client', 'gemini'])).toBeNull();
    expect(parseContextArgs(['--client', 'cursor', '--at', '../x'])).toBeNull();
    expect(parseContextArgs(['--client', 'cursor', '--at', '/etc'])).toBeNull();
    expect(parseContextArgs(['--client', 'cursor', '--at'])).toBeNull();
    expect(parseContextArgs(['--client', 'cursor', '--bogus'])).toBeNull();
    expect(parseContextArgs(['a', 'b', '--client', 'cursor'])).toBeNull();
  });
});

describe('context command', () => {
  let repo: string;

  beforeAll(async () => {
    repo = await materializeFixture('conflicts-basic');
  });

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('prints the ordered stack for a client at a directory', async () => {
    const { io, out, err } = captureIo(repo);
    expect(await run(['context', '--client', 'codex', '--at', 'packages/api'], io)).toBe(0);
    const response = ContextResponseSchema.parse(JSON.parse(out.join('')));
    expect(response.dir).toBe('packages/api');
    expect(response.layers.map((l) => l.path)).toEqual(['AGENTS.md', 'packages/api/AGENTS.md']);
    expect(err.join('')).toContain('codex at packages/api: 2 layer(s), 0 unverified');
  });

  it('uses the directory of a file given to --at', async () => {
    const { io, out } = captureIo(repo);
    expect(
      await run(['context', '.', '--client', 'claude', '--at', 'packages/api/AGENTS.md'], io),
    ).toBe(0);
    const response = ContextResponseSchema.parse(JSON.parse(out.join('')));
    expect(response.dir).toBe('packages/api');
    expect(response.layers.map((l) => l.path)).toContain('packages/api/CLAUDE.md');
  });

  it('reports usage errors', async () => {
    const { io, err } = captureIo(repo);
    expect(await run(['context', '--client', 'nope'], io)).toBe(2);
    expect(err.join('')).toContain('Usage:');
  });
});

describe('TOOL_VERSION', () => {
  it('matches package.json', async () => {
    const pkg = JSON.parse(
      await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    expect(TOOL_VERSION).toBe(pkg.version);
  });
});

describe('parseAnalyzeSubmitArgs', () => {
  it.each([
    [['f.json'], { file: 'f.json', dir: '.' }],
    [['-', 'repo', '--json'], { file: '-', dir: 'repo' }],
    [[], null],
    [['a', 'b', 'c'], null],
    [['f.json', '--bogus'], null],
    [['f.json', '-'], null],
  ] as const)('%j', (args, expected) => {
    expect(parseAnalyzeSubmitArgs(args)).toEqual(expected);
  });
});

describe('analyze submit command', () => {
  let repo = '';

  beforeAll(async () => {
    repo = await materializeFixture('conflicts-basic');
  });

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  async function inbox(runId: string, extra: Record<string, unknown> = {}) {
    const state = path.join(repo, '.skills-visualizer');
    const index = PacketIndexSchema.parse(
      JSON.parse(await readFile(path.join(state, 'packet', 'index.json'), 'utf8')),
    );
    const hash = (p: string) => index.inventory.find((e) => e.path === p)?.contentHash;
    return {
      schemaVersion: 1,
      packetId: index.packetId,
      runId,
      producedBy: { client: 'claude', model: 'self-reported' },
      coverage: { partsRead: index.parts.map((p) => p.n) },
      findings: [
        {
          kind: 'contradiction',
          severity: 'error',
          title: 'npm vs pnpm',
          rationale: 'CLAUDE.md says always npm; AGENTS.md says never npm.',
          clients: ['claude', 'codex'],
          rubricRefs: ['cross-client/contradictory-directives@2'],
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
          confidence: 0.9,
        },
        { kind: 'nonsense' },
      ],
      ...extra,
    };
  }

  it('validates, merges and prints a summary; scan output never gains annotation edges', async () => {
    expect(await run(['analyze', 'prepare'], captureIo(repo).io)).toBe(0);
    // `analyze prepare` created the private inbox.
    const dir = path.join(repo, '.skills-visualizer', 'findings', 'inbox');
    await writeFile(path.join(dir, 'run-1.json'), JSON.stringify(await inbox('run-1')));
    const { io, out, err } = captureIo(repo);
    expect(
      await run(['analyze', 'submit', '.skills-visualizer/findings/inbox/run-1.json'], io),
    ).toBe(0);
    const summary = JSON.parse(out.join(''));
    expect(summary).toMatchObject({
      runId: 'run-1',
      attempt: 1,
      accepted: 1,
      added: 1,
      rejected: [{ index: 1, reason: 'invalid-finding' }],
      carriedForward: 0,
      total: 1,
    });
    expect(err.join('')).toContain('resubmit once');
    expect(out.join('') + err.join('')).not.toContain(path.dirname(repo));

    // Next --changed-only run: every covered, unchanged file is omitted.
    const changed = captureIo(repo);
    expect(await run(['analyze', 'prepare', '--changed-only'], changed.io)).toBe(0);
    expect(JSON.parse(changed.out.join('')).parts).toHaveLength(1);

    const scanned = captureIo(repo);
    expect(await run(['scan', '.'], scanned.io)).toBe(0);
    const graph = AgentGraphSchema.parse(JSON.parse(scanned.out.join('')));
    expect(
      graph.edges.filter((e) => e.relation === 'annotation' || e.linkKind === 'ai-finding'),
    ).toEqual([]);
    expect(graph.nodes.some((n) => n.source?.path.startsWith('.skills-visualizer'))).toBe(false);
  });

  it('reads stdin with `-` and rejects whole runs with exit 1', async () => {
    expect(await run(['analyze', 'prepare'], captureIo(repo).io)).toBe(0);
    const piped = (text: string): CliIo['stdin'] =>
      async function* () {
        yield new TextEncoder().encode(text);
      };
    const ok = captureIo(repo);
    ok.io.stdin = piped(JSON.stringify(await inbox('run-stdin')));
    expect(await run(['analyze', 'submit', '-'], ok.io)).toBe(0);
    expect(JSON.parse(ok.out.join('')).accepted).toBe(1);

    const cases: [string, string][] = [
      ['{not json', 'invalid-json'],
      [JSON.stringify(await inbox('run-x', { packetId: 'f'.repeat(64) })), 'packet-mismatch'],
      [' '.repeat(4 * 1024 * 1024 + 1), 'too-large'],
    ];
    for (const [text, reason] of cases) {
      const bad = captureIo(repo);
      bad.io.stdin = piped(text);
      expect(await run(['analyze', 'submit', '-'], bad.io)).toBe(1);
      expect(JSON.parse(bad.out.join(''))).toEqual({
        rejectedRun: { reason, detail: expect.any(String) },
      });
    }
    const big = path.join(repo, 'big.json');
    await writeFile(big, ' '.repeat(4 * 1024 * 1024 + 1));
    const file = captureIo(repo);
    expect(await run(['analyze', 'submit', 'big.json'], file.io)).toBe(1);
    expect(JSON.parse(file.out.join('')).rejectedRun.reason).toBe('too-large');
    await rm(big);
  });
});

describe('parseStatusArgs', () => {
  it('parses dir and --json; defaults dir to .', () => {
    expect(parseStatusArgs([])).toEqual({ dir: '.', json: false });
    expect(parseStatusArgs(['repo', '--json'])).toEqual({ dir: 'repo', json: true });
  });

  it('rejects extra dirs and unknown flags', () => {
    expect(parseStatusArgs(['a', 'b'])).toBeNull();
    expect(parseStatusArgs(['--quiet'])).toBeNull();
    expect(parseStatusArgs(['-j'])).toBeNull();
    expect(parseStatusArgs([''])).toBeNull();
  });
});

describe('status command (H5)', () => {
  let repo = '';

  beforeAll(async () => {
    repo = await materializeFixture('conflicts-basic');
  });

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  async function status(json = true) {
    const { io, out, err } = captureIo(repo);
    const code = await run(json ? ['status', '--json'] : ['status'], io);
    return { code, out: out.join(''), err: err.join('\n') };
  }

  it('exits 2 on usage errors', async () => {
    const { io, err } = captureIo(repo);
    expect(await run(['status', 'a', 'b'], io)).toBe(2);
    expect(await run(['status', '--verbose'], io)).toBe(2);
    expect(err.join('\n')).toContain('skills-visualizer status [dir] [--json]');
  });

  it('exits 3 and says `never` before any analysis', async () => {
    const result = await status();
    expect(result.code).toBe(3);
    expect(StatusResponseSchema.parse(JSON.parse(result.out))).toMatchObject({
      state: 'never',
      upToDate: false,
    });
    const human = await status(false);
    expect(human.code).toBe(3);
    expect(human.out).toContain('skills-visualizer status: never analysed');
    expect(human.out).toContain('analyze prepare --changed-only');
  });

  it('exits 0 after a full analysis; writes under .skills-visualizer/ keep it at 0', async () => {
    await seedFindings(repo);
    const fresh = await status();
    expect(fresh.code).toBe(0);
    const body = StatusResponseSchema.parse(JSON.parse(fresh.out));
    expect(body).toMatchObject({
      state: 'fresh',
      upToDate: true,
      counts: { added: 0, changed: 0, removed: 0, unanalyzed: 0 },
      rubricChanged: [],
      findings: { stale: 0, staleRubric: 0 },
    });
    expect(body.findings.total).toBeGreaterThan(0);

    // The tool's own state, and agent-looking files planted inside it, are never scanned.
    const state = path.join(repo, '.skills-visualizer');
    await writeFile(path.join(state, 'report.md'), '# Report\n\nAlways use npm.\n');
    await writeFile(path.join(state, 'findings', 'inbox', 'run-9.json'), '{}');
    await mkdir(path.join(state, '.claude', 'skills', 'x'), { recursive: true });
    await writeFile(
      path.join(state, '.claude', 'skills', 'x', 'SKILL.md'),
      '---\nname: x\ndescription: X.\n---\n',
    );
    await writeFile(path.join(state, 'AGENTS.md'), '- planted\n');
    expect((await status()).code).toBe(0);
    // `status` itself writes nothing: a second run is still clean.
    const human = await status(false);
    expect(human.code).toBe(0);
    expect(human.out).toContain('skills-visualizer status: up to date');
    expect(human.out).toContain('Analysis is up to date.');
  });

  it('exits 3 when an agent file changed; JSON names it and the stale findings', async () => {
    await appendFile(path.join(repo, STALE_PATH), '\nOne more line.\n');
    const result = await status();
    expect(result.code).toBe(3);
    expect(StatusResponseSchema.parse(JSON.parse(result.out))).toMatchObject({
      state: 'stale',
      upToDate: false,
      changed: [STALE_PATH],
      findings: { stale: 1 },
    });
    const human = await status(false);
    expect(human.code).toBe(3);
    expect(human.out).toContain('1 file changed since analysis, 1 finding stale.');
    expect(human.out).toContain(`changed:    ${STALE_PATH}`);
  });

  it('a complete re-analysis after the edit exits 0; the old finding is still counted stale', async () => {
    await seedFindings(repo, { runPrefix: 'rerun' });
    const result = await status();
    expect(result.code).toBe(0);
    expect(StatusResponseSchema.parse(JSON.parse(result.out))).toMatchObject({
      state: 'fresh',
      upToDate: true,
      changed: [],
      findings: { stale: 1 },
    });
  });

  it('ignores case variants of the state directory and symlinks into it, on disk', async () => {
    await mkdir(path.join(repo, '.Skills-Visualizer'), { recursive: true });
    await writeFile(path.join(repo, '.Skills-Visualizer', 'AGENTS.md'), '- planted\n');
    await mkdir(path.join(repo, 'pkg', '.SKILLS-VISUALIZER', '.claude', 'skills', 'y'), {
      recursive: true,
    });
    await writeFile(
      path.join(repo, 'pkg', '.SKILLS-VISUALIZER', '.claude', 'skills', 'y', 'SKILL.md'),
      '---\nname: y\ndescription: Y.\n---\n',
    );
    // A symlinked directory pointing at the state, and a symlinked agent file inside it.
    await symlink('.skills-visualizer', path.join(repo, 'state-link'));
    await writeFile(path.join(repo, '.skills-visualizer', 'CLAUDE.md'), '- planted\n');
    await mkdir(path.join(repo, '.cursor', 'rules'), { recursive: true }).catch(() => undefined);
    await symlink(
      path.join(repo, '.skills-visualizer', 'CLAUDE.md'),
      path.join(repo, '.cursor', 'rules', 'linked.mdc'),
    );
    const result = await status();
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ state: 'fresh', added: [] });
  });

  it('exits 1 (not 3) when the results are corrupt', async () => {
    const results = path.join(repo, '.skills-visualizer', 'results');
    const manifest = path.join(results, 'manifest.json');
    const saved = await readFile(manifest, 'utf8');
    await chmod(manifest, 0o600);
    await writeFile(manifest, '{not json');
    try {
      const result = await status();
      expect(result.code).toBe(1);
      expect(result.err).toContain('results is unreadable');
      expect(result.err).not.toContain(repo);
    } finally {
      await writeFile(manifest, saved);
    }
    expect((await status()).code).toBe(0);
  });
});

describe('status output safety', () => {
  it('escapes C1, bidi and separator characters in JSON', () => {
    const json = terminalJson({ p: 'a\u0085b\u202ec\u2066d\u2028e' });
    expect(json).toBe('{\n  "p": "a\\u0085b\\u202ec\\u2066d\\u2028e"\n}');
    expect(JSON.parse(json)).toEqual({ p: 'a\u0085b\u202ec\u2066d\u2028e' });
  });

  it('reports errors without the raw message (no absolute paths or control characters)', () => {
    const error = Object.assign(new Error('ENOENT: /home/user/\u001b[31mrepo'), { code: 'ENOENT' });
    expect(statusErrorMessage(error)).toBe(
      'status: could not read the repository or its analysis state (ENOENT)',
    );
    expect(statusErrorMessage(new Error('/abs/path'))).not.toContain('/abs/path');
    expect(statusErrorMessage({ code: '\u001b[0m' })).not.toContain('\u001b');
  });

  it('a missing directory exits 1 with the safe message', async () => {
    const { io, err } = captureIo(tmpdir());
    expect(await run(['status', 'does-not-exist-sv-h5'], io)).toBe(1);
    expect(err.join('\n')).toBe(
      'status: could not read the repository or its analysis state (ENOENT)',
    );
  });
});

describe('report command (H7)', () => {
  let repo = '';

  beforeAll(async () => {
    repo = await materializeFixture('conflicts-basic');
  });

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  async function report(args: string[] = []) {
    const { io, out, err } = captureIo(repo);
    const code = await run(['report', ...args], io);
    return { code, out: out.join(''), err: err.join('\n') };
  }

  it('exits 2 on usage errors', async () => {
    expect((await report(['a', 'b'])).code).toBe(2);
    expect((await report(['--verbose'])).code).toBe(2);
    expect((await report(['a', 'b'])).err).toContain('skills-visualizer report [dir]');
  });

  it('writes an empty report and exits 3 before any analysis', async () => {
    const result = await report();
    expect(result.code).toBe(3);
    expect(JSON.parse(result.out)).toEqual({
      path: '.skills-visualizer/report.md',
      total: 0,
      current: 0,
      stale: 0,
      hosts: [],
    });
    expect(await readFile(path.join(repo, '.skills-visualizer', 'report.md'), 'utf8')).toContain(
      'No findings.',
    );
  });

  it('exits 0 after a full analysis, lists the findings and hosts; exits 3 once a cited file changed', async () => {
    await seedFindings(repo);
    const fresh = await report();
    expect(fresh.code).toBe(0);
    const summary = JSON.parse(fresh.out);
    expect(summary).toMatchObject({ total: 5, current: 5, stale: 0, hosts: ['claude', 'codex'] });
    const text = await readFile(path.join(repo, '.skills-visualizer', 'report.md'), 'utf8');
    expect(text).toContain('2 hosts (self-reported): claude, codex');
    expect(text).not.toContain(repo);
    // Writing the report never makes the analysis stale.
    expect(await run(['status'], captureIo(repo).io)).toBe(0);

    await appendFile(path.join(repo, STALE_PATH), '\nAlso document every endpoint.\n');
    const stale = await report();
    expect(stale.code).toBe(3);
    expect(JSON.parse(stale.out)).toMatchObject({ stale: expect.any(Number) });
    expect(JSON.parse(stale.out).stale).toBeGreaterThan(0);
    expect(await readFile(path.join(repo, '.skills-visualizer', 'report.md'), 'utf8')).toContain(
      'STALE',
    );
  });
});

describe('parseViewArgs', () => {
  it('parses dir, --port and --annotations; defaults dir to .', () => {
    expect(parseViewArgs([])).toEqual({ dir: '.' });
    expect(parseViewArgs(['repo', '--port', '5000', '--annotations', 'on'])).toEqual({
      dir: 'repo',
      port: 5000,
      annotations: 'on',
    });
    expect(parseViewArgs(['--annotations=off'])).toEqual({ dir: '.', annotations: 'off' });
  });

  it('rejects bad annotation values and unknown flags', () => {
    expect(parseViewArgs(['--annotations'])).toBeNull();
    expect(parseViewArgs(['--annotations', 'maybe'])).toBeNull();
    expect(parseViewArgs(['--detach'])).toBeNull();
    expect(parseViewArgs(['a', 'b'])).toBeNull();
  });
});

describe('view command (H7)', () => {
  it('prints the token URL with the annotation switch only when asked', () => {
    const server = { url: 'http://127.0.0.1:4173/', token: 't0k' };
    expect(viewUrl(server)).toBe('http://127.0.0.1:4173/?token=t0k');
    expect(viewUrl(server, 'on')).toBe('http://127.0.0.1:4173/?token=t0k&annotations=on');
  });

  it('exits 2 on usage errors', async () => {
    const { io, err } = captureIo('.');
    expect(await run(['view', '--annotations', 'maybe'], io)).toBe(2);
    expect(err.join('\n')).toContain('skills-visualizer view [dir]');
  });
});
