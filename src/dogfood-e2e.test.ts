// H7 fake-host e2e: the loop a real host runs (status → prepare → inbox → submit → status →
// report), driven in-process with canned inboxes for a "claude" and a "codex" host.
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PacketIndexSchema } from './analysis/schema';
import { type CliIo, run } from './cli/main';
import { materializeFixture } from './test-support/fixtures';
import { inboxFor, SEEDED_FINDINGS, STALE_PATH } from './test-support/seed-findings';

/** The report escapes Markdown punctuation in titles. */
const escaped = (title: string) => title.replace(/[\\`*_{}[\]()#+!|~-]/g, '\\$&');

describe('H7 fake-host dogfood loop on conflicts-basic', () => {
  let repo = '';

  beforeAll(async () => {
    repo = await materializeFixture('conflicts-basic');
  });

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  async function sv(...args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { stdout: (t) => out.push(t), stderr: (t) => err.push(t), cwd: repo };
    const code = await run(args, io);
    return { code, out: out.join(''), err: err.join('\n') };
  }

  async function submit(inbox: unknown, name: string) {
    const dir = path.join(repo, '.skills-visualizer', 'findings', 'inbox');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${name}.json`);
    await writeFile(file, JSON.stringify(inbox));
    return sv('analyze', 'submit', file);
  }

  const reportText = () => readFile(path.join(repo, '.skills-visualizer', 'report.md'), 'utf8');

  it('runs the whole loop and shows cross-host agreement, then marks edits stale', async () => {
    // 1. Nothing analysed yet.
    const never = await sv('status', '--json');
    expect(never.code).toBe(3);
    expect(JSON.parse(never.out)).toMatchObject({ state: 'never' });

    // 2. Prepare, read the index like a host would.
    expect((await sv('analyze', 'prepare')).code).toBe(0);
    const index = PacketIndexSchema.parse(
      JSON.parse(await readFile(path.join(repo, '.skills-visualizer/packet/index.json'), 'utf8')),
    );

    // 3. A canned Claude host reports every seeded finding; all are accepted.
    const claude = await submit(
      inboxFor(index, { client: 'claude', runId: 'e2e-claude' }),
      'e2e-claude',
    );
    expect(claude.code).toBe(0);
    expect(JSON.parse(claude.out)).toMatchObject({
      accepted: SEEDED_FINDINGS.length,
      rejected: [],
    });

    // 4. A canned Codex host re-reports one identical finding.
    const codex = await submit(
      inboxFor(index, { client: 'codex', runId: 'e2e-codex', only: [0] }),
      'e2e-codex',
    );
    expect(codex.code).toBe(0);
    expect(JSON.parse(codex.out)).toMatchObject({ accepted: 1, rejected: [] });

    // 5. Fresh.
    expect((await sv('status', '--json')).code).toBe(0);

    // 6. Report lists every seeded title; only the re-reported one has two hosts.
    const report = await sv('report');
    expect(report.code).toBe(0);
    expect(JSON.parse(report.out)).toMatchObject({
      total: SEEDED_FINDINGS.length,
      stale: 0,
      hosts: ['claude', 'codex'],
    });
    const text = await reportText();
    for (const f of SEEDED_FINDINGS) expect(text).toContain(escaped(f.title));
    expect(text.match(/2 hosts \(self-reported\): claude, codex/g)).toHaveLength(1);
    expect(text.match(/1 host \(self-reported\): claude/g)).toHaveLength(
      SEEDED_FINDINGS.length - 1,
    );
    expect(text).not.toContain('SENTINEL-NOT-A-SECRET');
    expect(text).not.toContain(repo);
    // Writing the report leaves the analysis fresh.
    expect((await sv('status', '--json')).code).toBe(0);

    // 7. Edit a cited file: status and report go stale, the finding is marked.
    await appendFile(path.join(repo, STALE_PATH), '\nAlso document every endpoint.\n');
    expect((await sv('status', '--json')).code).toBe(3);
    expect((await sv('report')).code).toBe(3);
    expect(await reportText()).toContain('STALE (a cited file changed or was removed)');
  });
});
