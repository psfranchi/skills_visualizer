import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type CliIo, run } from './cli/main';
import { MemoryFileSource } from './core';
import { scan } from './scanner';
import { LEAK_MARKER, leakyMcpConfig, leakyMcpJson } from './test-support/leaky-mcp';

const S = 'SENTINEL-NOT-A-SECRET-BODY';
/**
 * Secret-like prose no detector can recognise. File text is packed as written, so this may appear
 * inside data blocks, but never in graph.json, index.json, part 0, or CLI output.
 */
const P = 'PROSEMARK-NOT-A-SECRET';

/** Every MCP bypass shape (commands, args, URLs) as prose and code in Markdown bodies. */
function leakyMarkdown(): string {
  const lines: string[] = [];
  for (const [name, server] of Object.entries(leakyMcpConfig().mcpServers)) {
    const s = server as { command?: string; args?: string[]; url?: string };
    lines.push(`- ${name}: ${[s.command, ...(s.args ?? []), s.url].filter(Boolean).join(' ')}`);
  }
  return [
    '# Setup',
    '',
    ...lines,
    '',
    '```sh',
    `export GITHUB_TOKEN=${S}1`,
    `curl -H "Authorization: Bearer ${S}2" https://api.example.com`,
    `psql postgres://app:${S}3@db/app`,
    '```',
    '',
    `Use password: ${S}4 and "apiKey": "${S}5" in the config.`,
    `password: "correct horse ${S}6 staple"`,
    `See https://api.example.com/v1?user=me&access_token=${S}7&x=1`,
    `url: https://api.example.com/v1?token=${S}11&x=1`,
    `note: "rotate with api_key=${S}12 monthly"`,
    `password: "abc\\"${S}13\\" tail"`,
    '```yaml',
    'service:',
    '  api_key: |',
    `    ${S}8-block-one`,
    `    ${S}9 block two`,
    '  password: >-',
    `    folded ${S}10`,
    '```',
    '',
  ].join('\n');
}

describe('end to end: MCP redaction bypass shapes never leak', () => {
  let repo = '';

  beforeAll(async () => {
    repo = await mkdtemp(path.join(tmpdir(), 'sv-leak-'));
    await mkdir(path.join(repo, '.cursor'));
    await writeFile(path.join(repo, '.cursor', 'mcp.json'), leakyMcpJson());
  });

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('the fixture really contains the secrets', () => {
    expect(leakyMcpJson().split(LEAK_MARKER).length - 1).toBeGreaterThanOrEqual(26);
  });

  it('keeps them out of the serialized graph', async () => {
    const graph = await scan(new MemoryFileSource({ '.cursor/mcp.json': leakyMcpJson() }));
    const servers = graph.nodes.filter((n) => n.kind === 'mcp-server');
    expect(servers.map((n) => n.name).sort()).toEqual(
      Object.keys(leakyMcpConfig().mcpServers).sort(),
    );
    expect(JSON.stringify(graph)).not.toContain(LEAK_MARKER);
  });

  it('keeps them out of CLI stdout and stderr', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { stdout: (t) => out.push(t), stderr: (t) => err.push(t), cwd: repo };
    expect(await run(['scan', '.'], io)).toBe(0);
    expect(out.join('')).toContain('mcp-server:.cursor/mcp.json#positional');
    expect(out.join('')).not.toContain(LEAK_MARKER);
    expect(err.join('')).not.toContain(LEAK_MARKER);
  });
});

describe('end to end: analysis packet never carries secrets', () => {
  let repo = '';

  beforeAll(async () => {
    repo = await mkdtemp(path.join(tmpdir(), 'sv-leak-packet-'));
    await mkdir(path.join(repo, '.cursor', 'skills', 'setup'), { recursive: true });
    await mkdir(path.join(repo, '.cursor', 'rules'), { recursive: true });
    await writeFile(path.join(repo, '.cursor', 'mcp.json'), leakyMcpJson());
    await writeFile(
      path.join(repo, 'AGENTS.md'),
      `${leakyMarkdown()}\nSee [env](.env) and [notes](docs/notes.md).\n`,
    );
    await writeFile(path.join(repo, 'CLAUDE.md'), leakyMarkdown());
    await writeFile(
      path.join(repo, '.cursor', 'skills', 'setup', 'SKILL.md'),
      `---\nname: setup\ndescription: Set up the token ${P}1 for the API\napi_key: ${S}F2\nnotes: "call with password=${S}F3"\n---\n${leakyMarkdown()}`,
    );
    await mkdir(path.join(repo, 'docs'));
    await writeFile(path.join(repo, 'docs', 'notes.md'), `- Always export API_KEY=${S}7\n`);
    await writeFile(
      path.join(repo, '.cursor', 'rules', 'r.mdc'),
      `---\ndescription: rotate secret ${P}2 weekly\nglobs: "**/${P}3/*.ts"\nalwaysApply: false\n---\nSee [missing](https://u:${S}F6@example.com/x.md) and [gone](missing-${P}4.md).\n`,
    );
    await writeFile(path.join(repo, '.env'), `API_TOKEN=${S}8\n`);
  });

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('the fixture really contains the secrets', () => {
    expect(leakyMarkdown().split(LEAK_MARKER).length - 1).toBeGreaterThanOrEqual(30);
  });

  it('keeps them out of every part, the index, graph.json, and CLI output', async () => {
    for (const budget of ['40000', '4000']) {
      const out: string[] = [];
      const err: string[] = [];
      const io: CliIo = { stdout: (t) => out.push(t), stderr: (t) => err.push(t), cwd: repo };
      expect(await run(['analyze', 'prepare', '.', '--budget', budget], io)).toBe(0);
      expect(out.join('') + err.join('')).not.toContain(LEAK_MARKER);
      const state = path.join(repo, '.skills-visualizer');
      const files = [
        ...(await readdir(path.join(state, 'packet'))).map((f) => path.join(state, 'packet', f)),
      ];
      expect(files.filter((f) => f.endsWith('.md')).length).toBeGreaterThanOrEqual(2);
      for (const file of files) {
        const text = await readFile(file, 'utf8');
        expect(text, file).not.toContain(LEAK_MARKER);
        if (!/part-(?!000)\d{3}\.md$/.test(file)) expect(text, file).not.toContain(P);
      }
      expect(out.join('') + err.join('')).not.toContain(P);
      const parts = (await readdir(path.join(state, 'packet'))).filter((f) => f.endsWith('.md'));
      const packed = (
        await Promise.all(parts.map((f) => readFile(path.join(state, 'packet', f), 'utf8')))
      ).join('');
      // The redacted files were packed, not skipped.
      expect(packed).toContain('path="AGENTS.md"');
      expect(packed).toContain('path=".cursor/mcp.json"');
      expect(packed).toContain('[redacted]');
    }
  });

  it('keeps them out of report.md, even from a host that echoes a secret in its prose', async () => {
    const cli = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const io: CliIo = { stdout: (t) => out.push(t), stderr: (t) => err.push(t), cwd: repo };
      return { code: await run(args, io), text: out.join('') + err.join('') };
    };
    expect((await cli(['analyze', 'prepare', '.'])).code).toBe(0);
    const state = path.join(repo, '.skills-visualizer');
    const index = JSON.parse(await readFile(path.join(state, 'packet', 'index.json'), 'utf8'));
    const hash = index.inventory.find((e: { path: string }) => e.path === 'AGENTS.md').contentHash;
    const inbox = path.join(state, 'findings', 'inbox', 'leak-1.json');
    await writeFile(
      inbox,
      JSON.stringify({
        schemaVersion: 1,
        packetId: index.packetId,
        runId: 'leak-1',
        producedBy: { client: 'claude' },
        coverage: { partsRead: index.parts.map((p: { n: number }) => p.n) },
        findings: [
          {
            kind: 'dangling-intent',
            severity: 'info',
            title: `Setup heading with password: ${S}R1`,
            rationale: `The host echoes export GITHUB_TOKEN=${S}R2 and curl -H "Authorization: Bearer ${S}R3".`,
            clients: ['claude'],
            rubricRefs: [],
            confidence: 0.5,
            citations: [{ path: 'AGENTS.md', contentHash: hash, quote: '# Setup', role: 'a' }],
          },
        ],
      }),
    );
    await cli(['analyze', 'submit', inbox, '.']);
    const report = await cli(['report', '.']);
    const text = await readFile(path.join(state, 'report.md'), 'utf8');
    expect(text).toContain('Skills Visualizer report');
    // The finding was accepted and listed (redacted), not silently dropped.
    expect(text).toContain('Setup heading');
    for (const output of [text, report.text]) {
      expect(output).not.toContain(LEAK_MARKER);
      expect(output).not.toContain(S);
      expect(output).not.toContain(repo);
    }
  });
});
