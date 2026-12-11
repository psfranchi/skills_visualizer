import { describe, expect, it } from 'vitest';
import {
  type FileSource,
  type GraphDiagnostic,
  isSecretBearingPath,
  MemoryFileSource,
  type RepoPath,
} from '../core';
import { scan } from '../scanner';
import { CODEX_PROJECT_DOC_MAX_BYTES } from '../scanner/conflicts';
import { type FixtureName, loadFixture } from '../test-support/fixtures';
import {
  CONTEXT_DOC_REFS,
  contextDirs,
  contextInputs,
  effectiveContext,
  MAX_IMPORT_FILES,
  MAX_IMPORT_REFS,
  packetStacks,
} from './context-stack';
import { type Client, type ContextResponse, ContextResponseSchema } from './schema';

async function stackOf(source: FileSource, client: Client, dir = '.'): Promise<ContextResponse> {
  const inputs = await contextInputs(await scan(source), source);
  return effectiveContext(inputs, { client, dir: dir as RepoPath });
}

function fixture(name: FixtureName, client: Client, dir = '.') {
  return stackOf(loadFixture(name), client, dir);
}

/** `[path, kind, activation, load, verified]` per layer, in stack order. */
function summary(response: ContextResponse) {
  return response.layers.map((l) => [l.path, l.kind, l.activation, l.load, l.verified]);
}

function memory(files: Record<string, string>) {
  return new MemoryFileSource(files, { id: 'memory:context' });
}

/** Wraps a source: records reads; `unreadable` paths read as null; extra source diagnostics. */
function instrumented(
  inner: FileSource,
  options: { unreadable?: string[]; diagnostics?: GraphDiagnostic[] } = {},
) {
  const reads: string[] = [];
  const source: FileSource = {
    id: inner.id,
    capabilities: inner.capabilities,
    list: () => inner.list(),
    size: (path) => inner.size?.(path) ?? Promise.resolve(null),
    read: (path) => {
      reads.push(path);
      return options.unreadable?.includes(path) ? Promise.resolve(null) : inner.read(path);
    },
    diagnostics: async () => options.diagnostics ?? [],
  };
  return { source, reads };
}

const SKILL = ['skill', 'on-demand', 'conditional', false] as const;

describe('effectiveContext — Claude (fixtures)', () => {
  it('claude-basic: CLAUDE.md verified; .claude/rules and skill activation unverified', async () => {
    const response = await fixture('claude-basic', 'claude');
    expect(summary(response)).toEqual([
      ['CLAUDE.md', 'instruction', 'directory', 'always', true],
      ['.claude/rules/style.md', 'rule', 'always-apply', 'always', false],
      ['.claude/skills/code-review/SKILL.md', ...SKILL],
    ]);
    expect(response.layers[2]?.discoveryVerified).toBe(true);
    expect(response.layers[0]?.docRef).toBe(CONTEXT_DOC_REFS.claude);
    expect(response.layers[1]?.docRef).toBe(CONTEXT_DOC_REFS.claudeRules);
    expect(response.order.verified).toBe(false);
  });

  it('conflicts-basic: nested CLAUDE.md joins the root one below its scope only', async () => {
    expect(summary(await fixture('conflicts-basic', 'claude', 'packages/api')).slice(0, 2)).toEqual(
      [
        ['CLAUDE.md', 'instruction', 'directory', 'always', true],
        ['packages/api/CLAUDE.md', 'instruction', 'directory', 'always', true],
      ],
    );
    const web = await fixture('conflicts-basic', 'claude', 'packages/web');
    expect(web.layers.map((l) => l.path)).not.toContain('packages/api/CLAUDE.md');
  });

  it('CLAUDE.md and .claude/CLAUDE.md together, or an undocumented location: unverified', async () => {
    const source = memory({
      'CLAUDE.md': '# Root\n',
      '.claude/CLAUDE.md': '# Dotted\n',
      '.claude/skills/x/CLAUDE.md': '# Deep\n',
    });
    const layers = (await stackOf(source, 'claude')).layers.filter((l) => l.kind === 'instruction');
    expect(layers.map((l) => [l.path, l.verified])).toEqual([
      ['.claude/CLAUDE.md', false],
      ['.claude/skills/x/CLAUDE.md', false],
      ['CLAUDE.md', false],
    ]);
    expect(layers.every((l) => l.note)).toBe(true);
    const diagnosed = instrumented(memory({ 'CLAUDE.md': '# Root\n' }), {
      diagnostics: [
        {
          code: 'file-too-large',
          message: 'File is larger than 1048576 bytes and was skipped.',
          severity: 'warning',
          path: '.claude/CLAUDE.md',
        },
      ],
    });
    const withSibling = await stackOf(diagnosed.source, 'claude');
    expect(summary(withSibling)).toEqual([
      ['CLAUDE.md', 'instruction', 'directory', 'always', false],
    ]);
    const single = await stackOf(memory({ '.claude/CLAUDE.md': '# Dotted\n' }), 'claude', 'src');
    expect(summary(single)).toEqual([
      ['.claude/CLAUDE.md', 'instruction', 'directory', 'always', true],
    ]);
  });
});

describe('effectiveContext — Codex (fixtures)', () => {
  it('conflicts-basic: AGENTS.md root → directory, with bytes, verified order', async () => {
    const response = await fixture('conflicts-basic', 'codex', 'packages/api');
    expect(summary(response)).toEqual([
      ['AGENTS.md', 'instruction', 'directory', 'always', true],
      ['packages/api/AGENTS.md', 'instruction', 'directory', 'always', true],
    ]);
    expect(response.layers.every((l) => (l.bytes ?? 0) > 0)).toBe(true);
    expect(response.order).toMatchObject({ verified: true, docRef: CONTEXT_DOC_REFS.codexCap });
    expect(response.order.note).toContain('project docs only');
  });

  it('codex-basic: .codex skills discovered; no Claude files', async () => {
    const response = await fixture('codex-basic', 'codex');
    expect(summary(response)).toEqual([['.codex/skills/ship/SKILL.md', ...SKILL]]);
    expect(response.layers[0]?.discoveryVerified).toBe(true);
    expect((await fixture('codex-basic', 'claude')).layers).toEqual([]);
  });
});

describe('effectiveContext — Cursor (fixtures)', () => {
  it('cursor-basic: nested AGENTS.md + rules by mode; unmatched glob rule left out', async () => {
    const response = await fixture('cursor-basic', 'cursor', 'packages/api');
    expect(summary(response)).toEqual([
      ['AGENTS.md', 'instruction', 'directory', 'always', true],
      ['packages/api/AGENTS.md', 'instruction', 'directory', 'always', true],
      // description + alwaysApply: true — mixed activation fields, precedence undocumented.
      ['.cursor/rules/core.mdc', 'rule', 'always-apply', 'always', false],
      ['.cursor/rules/frontend/testing.mdc', 'rule', 'apply-intelligently', 'conditional', true],
      ['.cursor/rules/manual.mdc', 'rule', 'apply-manually', 'conditional', true],
      ['.cursor/skills/code-review/SKILL.md', ...SKILL],
      ['.cursor/skills/release-notes/SKILL.md', ...SKILL],
      ['.cursor/skills/write-tests/SKILL.md', ...SKILL],
    ]);
    expect(response.layers[2]?.note).toContain('alwaysApply, description');
    // react.mdc globs (src/**/*.tsx, src/**/*.ts) match no scanned file.
    expect(response.layers.map((l) => l.path)).not.toContain('.cursor/rules/frontend/react.mdc');
    expect(response.order.verified).toBe(false);
  });

  it('a glob rule attaches (conditionally) only where a matching file lives', async () => {
    const source = memory({
      '.cursor/rules/py.mdc': '---\nglobs: "**/*.py"\n---\nUse type hints.\n',
      'tools/run.py': 'print(1)\n',
      'web/app.ts': '',
    });
    expect(summary(await stackOf(source, 'cursor', 'tools'))).toEqual([
      ['.cursor/rules/py.mdc', 'rule', 'apply-to-specific-files', 'conditional', true],
    ]);
    expect((await stackOf(source, 'cursor', 'web')).layers).toEqual([]);
  });

  it('keeps a globs + description rule without matches, unverified (not dropped)', async () => {
    const source = memory({
      '.cursor/rules/py.mdc': '---\ndescription: Python help\nglobs: "**/*.py"\n---\nHints.\n',
      'web/app.ts': '',
    });
    const response = await stackOf(source, 'cursor', 'web');
    expect(summary(response)).toEqual([
      ['.cursor/rules/py.mdc', 'rule', 'apply-to-specific-files', 'conditional', false],
    ]);
    expect(response.layers[0]?.note).toContain('globs, description');
    expect(response.layers[0]?.note).toContain('match no scanned file');
  });

  it('matches globs against the full listing, not the capped graph edges', async () => {
    const files: Record<string, string> = {
      '.cursor/rules/py.mdc': '---\nglobs: "**/*.py"\n---\nUse type hints.\n',
      'zzz/last.py': '',
    };
    for (let i = 0; i < 60; i++) files[`aaa/f${String(i).padStart(2, '0')}.py`] = '';
    const response = await stackOf(memory(files), 'cursor', 'zzz');
    expect(response.layers.map((l) => l.path)).toEqual(['.cursor/rules/py.mdc']);
  });
});

describe('effectiveContext — Claude @imports (unverified)', () => {
  it('follows imports in reading order, relative to the importing file, once each', async () => {
    const source = memory({
      'CLAUDE.md':
        '# Notes\n\n@AGENTS.md\n@docs/a.md\n@missing.md\n@.env.local\n@.claude/.credentials.json\n@.codex/auth.json\n\n`@docs/code.md`\n',
      'AGENTS.md': '# Agents\n',
      'docs/a.md': 'See @b.md and @../CLAUDE.md.\n',
      'docs/b.md': 'Leaf.\n',
      'docs/code.md': 'Only named in code.\n',
      '.env.local': 'TOKEN=SENTINEL-NOT-A-SECRET-env\n',
      '.claude/.credentials.json': '{"t":"SENTINEL-NOT-A-SECRET-claude"}\n',
      '.codex/auth.json': '{"t":"SENTINEL-NOT-A-SECRET-codex"}\n',
    });
    const response = await stackOf(source, 'claude');
    expect(summary(response)).toEqual([
      ['CLAUDE.md', 'instruction', 'directory', 'always', true],
      ['AGENTS.md', 'import', 'import', 'always', false],
      ['docs/a.md', 'import', 'import', 'always', false],
      ['docs/b.md', 'import', 'import', 'always', false],
    ]);
    expect(response.layers[3]?.importedFrom).toBe('docs/a.md');
    expect(response.layers[1]?.nodeId).toBe('instruction:AGENTS.md');
    expect(response.notes).toContain(
      'CLAUDE.md: 1 @reference(s) do not resolve to a scanned file inside the repo; not listed.',
    );
    expect(response.notes).toContain(
      'CLAUDE.md: 3 @import(s) name a secret-bearing file; never read or listed.',
    );
    const text = JSON.stringify(response);
    for (const hidden of ['missing.md', '.env.local', 'credentials', 'auth.json', 'SENTINEL']) {
      expect(text).not.toContain(hidden);
    }
  });

  it('never echoes unresolved or out-of-repo reference text', async () => {
    const response = await stackOf(
      memory({ 'CLAUDE.md': `@${'a/'.repeat(400)}x.md\n@../../outside/SECRET-NAME.md\n` }),
      'claude',
    );
    expect(response.notes).toContain(
      'CLAUDE.md: 2 @reference(s) do not resolve to a scanned file inside the repo; not listed.',
    );
    expect(JSON.stringify(response)).not.toContain('SECRET-NAME');
  });

  it('stops at the import depth limit and says so', async () => {
    const files: Record<string, string> = { 'CLAUDE.md': '@d1.md\n' };
    for (let i = 1; i <= 8; i++) files[`d${i}.md`] = `@d${i + 1}.md\n`;
    const response = await stackOf(memory(files), 'claude');
    expect(response.layers.filter((l) => l.kind === 'import')).toHaveLength(5);
    expect(response.notes.some((n) => n.includes('hops'))).toBe(true);
  });

  it('a later, shorter route still expands a file first seen at the depth limit', async () => {
    const files: Record<string, string> = {
      'CLAUDE.md': '@c1.md\n@x.md\n',
      'c1.md': '@c2.md\n',
      'c2.md': '@c3.md\n',
      'c3.md': '@c4.md\n',
      'c4.md': '@x.md\n',
      'x.md': '@y.md\n',
      'y.md': 'Leaf.\n',
    };
    const paths = (await stackOf(memory(files), 'claude')).layers.map((l) => l.path);
    expect(paths).toContain('y.md');
  });

  it('an import never hides a scoped CLAUDE.md, which stays a verified instruction', async () => {
    const source = memory({ 'CLAUDE.md': '@pkg/CLAUDE.md\n', 'pkg/CLAUDE.md': '# Pkg\n' });
    expect(summary(await stackOf(source, 'claude', 'pkg'))).toEqual([
      ['CLAUDE.md', 'instruction', 'directory', 'always', true],
      ['pkg/CLAUDE.md', 'instruction', 'directory', 'always', true],
    ]);
  });

  it('lists non-Markdown imports (e.g. MCP configs) without reading or expanding them', async () => {
    const { source, reads } = instrumented(
      memory({
        'CLAUDE.md': '@.cursor/mcp.json\n',
        '.cursor/mcp.json': '{"mcpServers":{"x":{"command":"@leak.md"}}}\n',
        'leak.md': 'Should not be reached.\n',
      }),
    );
    const response = await stackOf(source, 'claude');
    expect(response.layers.map((l) => l.path)).toEqual(['CLAUDE.md', '.cursor/mcp.json']);
    expect(response.layers[1]?.note).toContain('never read or expanded');
    const before = reads.length;
    const inputs = await contextInputs(await scan(source), source);
    reads.length = 0;
    await effectiveContext(inputs, { client: 'claude', dir: '.' as RepoPath });
    expect(reads).toEqual(['CLAUDE.md']);
    expect(before).toBeGreaterThan(0);
  });

  it('enforces cumulative file and reference budgets', async () => {
    const files: Record<string, string> = {
      'CLAUDE.md': Array.from({ length: 100 }, (_, i) => `@f${i}.md`).join('\n'),
    };
    for (let i = 0; i < 100; i++) files[`f${i}.md`] = `@g${i}.md\n`;
    for (let i = 0; i < 100; i++) files[`g${i}.md`] = 'Leaf.\n';
    const { source, reads } = instrumented(memory(files));
    const inputs = await contextInputs(await scan(source), source);
    reads.length = 0;
    const response = await effectiveContext(inputs, { client: 'claude', dir: '.' as RepoPath });
    expect(reads.length).toBeLessThanOrEqual(MAX_IMPORT_FILES);
    expect(response.notes.some((n) => n.includes('work budget'))).toBe(true);

    const many = memory({
      'CLAUDE.md': Array.from({ length: 3000 }, (_, i) => `@m${i}.md`).join('\n'),
    });
    const refs = await stackOf(many, 'claude');
    expect(refs.notes.some((n) => n.includes('work budget'))).toBe(true);
    expect(
      refs.notes.some((n) => n.includes(`${MAX_IMPORT_REFS} @reference(s) do not resolve`)),
    ).toBe(true);
  });

  it('checks the listed size against the byte budget before reading', async () => {
    const big = `# Big\n${'x'.repeat(600 * 1024)}\n`;
    const { source, reads } = instrumented(
      memory({ 'CLAUDE.md': '@big1.md\n@big2.md\n', 'big1.md': big, 'big2.md': big }),
    );
    const inputs = await contextInputs(await scan(source), source);
    reads.length = 0;
    const response = await effectiveContext(inputs, { client: 'claude', dir: '.' as RepoPath });
    expect(reads).toContain('big1.md');
    expect(reads).not.toContain('big2.md');
    // Both are still listed (named in a file that was read); only expansion was skipped.
    expect(response.layers.map((l) => l.path)).toEqual(['CLAUDE.md', 'big1.md', 'big2.md']);
    expect(response.notes.some((n) => n.includes('further expansion was skipped'))).toBe(true);
  });

  it('keeps an unreadable-target note when a Markdown import fails to decode', async () => {
    const source = new MemoryFileSource([
      ['CLAUDE.md', '@bad.md\n'],
      ['bad.md', new Uint8Array([0x23, 0x20, 0xff, 0xfe, 0x0a])],
    ]);
    const response = await stackOf(source, 'claude');
    expect(response.layers[1]).toMatchObject({ path: 'bad.md', verified: false });
    expect(response.layers[1]?.note).toContain('Could not be read as UTF-8 text');
  });

  it('drops an overlong node id on an import layer instead of failing', async () => {
    const long = `${'d'.repeat(260)}/${'e'.repeat(260)}/f.md`;
    const source = memory({ 'CLAUDE.md': `[f](${long})\n\n@${long}\n`, [long]: '# F\n' });
    const response = await stackOf(source, 'claude');
    expect(response.layers[1]).toMatchObject({ path: long, kind: 'import' });
    expect(response.layers[1]?.nodeId).toBeUndefined();
  });

  it('.claude/CLAUDE.md counts at its project scope; path-scoped rules are conditional', async () => {
    const source = memory({
      '.claude/CLAUDE.md': '# Project\n',
      '.claude/rules/api.md': '---\npaths: ["src/api/**"]\n---\nAPI rule.\n',
    });
    expect(summary(await stackOf(source, 'claude', 'src'))).toEqual([
      ['.claude/CLAUDE.md', 'instruction', 'directory', 'always', true],
      ['.claude/rules/api.md', 'rule', 'apply-to-specific-files', 'conditional', false],
    ]);
  });
});

describe('effectiveContext — Codex override and size cap', () => {
  it('a non-empty AGENTS.override.md replaces AGENTS.md in its directory; empty ones are skipped', async () => {
    const source = memory({
      'AGENTS.md': '# Root\n',
      'AGENTS.override.md': '',
      'pkg/AGENTS.md': '# Pkg\n',
      'pkg/AGENTS.override.md': '# Override\n',
    });
    expect(summary(await stackOf(source, 'codex', 'pkg'))).toEqual([
      ['AGENTS.override.md', 'override', 'directory', 'excluded', true],
      ['AGENTS.md', 'instruction', 'directory', 'always', true],
      ['pkg/AGENTS.override.md', 'override', 'directory', 'always', true],
      ['pkg/AGENTS.md', 'instruction', 'directory', 'excluded', true],
    ]);
  });

  it('respects the 32 KiB cap: crossing file unverified, files beyond it excluded', async () => {
    const big = `# Big\n${'x'.repeat(20_000)}\n`;
    const source = memory({ 'AGENTS.md': big, 'a/AGENTS.md': big, 'a/b/AGENTS.md': '# Small\n' });
    const response = await stackOf(source, 'codex', 'a/b');
    expect(summary(response)).toEqual([
      ['AGENTS.md', 'instruction', 'directory', 'always', true],
      ['a/AGENTS.md', 'instruction', 'directory', 'always', false],
      ['a/b/AGENTS.md', 'instruction', 'directory', 'excluded', true],
    ]);
    expect(response.layers[1]?.note).toContain(String(CODEX_PROJECT_DOC_MAX_BYTES));
    expect(response.layers[1]?.note).toContain('not documented');
  });

  it('a chain at exactly 32 KiB has reached the cap: the next file is excluded', async () => {
    const source = memory({
      'AGENTS.md': 'x'.repeat(CODEX_PROJECT_DOC_MAX_BYTES),
      'a/AGENTS.md': '# Next\n',
    });
    expect(summary(await stackOf(source, 'codex', 'a'))).toEqual([
      ['AGENTS.md', 'instruction', 'directory', 'always', true],
      ['a/AGENTS.md', 'instruction', 'directory', 'excluded', true],
    ]);
  });

  it('an unreadable file never re-opens a reached cap; before the cap it makes later files unknown', async () => {
    const files = {
      'AGENTS.md': 'x'.repeat(CODEX_PROJECT_DOC_MAX_BYTES),
      'a/AGENTS.md': '# A\n',
      'a/b/AGENTS.md': '# B\n',
    };
    const reached = instrumented(memory(files), { unreadable: ['a/AGENTS.md'] });
    expect(summary(await stackOf(reached.source, 'codex', 'a/b')).map((r) => r[3])).toEqual([
      'always',
      'excluded',
      'excluded',
    ]);
    const early = instrumented(memory({ ...files, 'AGENTS.md': '# Root\n' }), {
      unreadable: ['a/AGENTS.md'],
    });
    expect(summary(await stackOf(early.source, 'codex', 'a/b'))).toEqual([
      ['AGENTS.md', 'instruction', 'directory', 'always', true],
      ['a/AGENTS.md', 'instruction', 'directory', 'always', false],
      ['a/b/AGENTS.md', 'instruction', 'directory', 'always', false],
    ]);
  });

  it('invalid UTF-8 AGENTS.md is not counted: unverified, and the cap is unknown below it', async () => {
    const source = new MemoryFileSource([
      ['AGENTS.md', new Uint8Array([0x23, 0xff, 0xfe, 0x0a])],
      ['a/AGENTS.md', '# A\n'],
    ]);
    const response = await stackOf(source, 'codex', 'a');
    expect(summary(response)).toEqual([
      ['AGENTS.md', 'instruction', 'directory', 'always', false],
      ['a/AGENTS.md', 'instruction', 'directory', 'always', false],
    ]);
    expect(response.layers[0]?.bytes).toBeUndefined();
  });

  it('an oversized override (diagnosed, not listed) shadows AGENTS.md only unverified', async () => {
    const { source } = instrumented(memory({ 'AGENTS.md': '# Root\n' }), {
      diagnostics: [
        {
          code: 'file-too-large',
          message: 'File is larger than 1048576 bytes and was skipped.',
          severity: 'warning',
          path: 'AGENTS.override.md',
        },
      ],
    });
    expect(summary(await stackOf(source, 'codex'))).toEqual([
      ['AGENTS.override.md', 'override', 'directory', 'always', false],
      ['AGENTS.md', 'instruction', 'directory', 'excluded', false],
    ]);
  });
});

describe('unverified semantics are flagged, never asserted', () => {
  it('nested .cursor/rules and nested .claude skills are verified:false with a note', async () => {
    const source = memory({
      'apps/x/.cursor/rules/r.mdc': '---\nalwaysApply: true\n---\nRule.\n',
      'apps/x/.claude/skills/s/SKILL.md': '---\nname: s\ndescription: A nested skill here\n---\n',
      'apps/x/.cursor/skills/t/SKILL.md': '---\nname: t\ndescription: A nested cursor skill\n---\n',
    });
    const cursor = await stackOf(source, 'cursor', 'apps/x');
    expect(summary(cursor)).toEqual([
      ['apps/x/.cursor/rules/r.mdc', 'rule', 'always-apply', 'always', false],
      ['apps/x/.cursor/skills/t/SKILL.md', ...SKILL],
    ]);
    expect(cursor.layers[0]?.docRef).toBe(CONTEXT_DOC_REFS.cursorUnverified);
    expect(cursor.layers[1]?.discoveryVerified).toBe(true);
    const claude = await stackOf(source, 'claude', 'apps/x');
    expect(summary(claude)).toEqual([['apps/x/.claude/skills/s/SKILL.md', ...SKILL]]);
    expect(claude.layers[0]?.discoveryVerified).toBe(false);
  });

  it('every unverified layer in every fixture stack carries a note and a doc reference', async () => {
    const names: FixtureName[] = [
      'claude-basic',
      'codex-basic',
      'conflicts-basic',
      'cursor-basic',
      'cursor-edge',
      'agentic-base-snapshot',
    ];
    for (const name of names) {
      const source = loadFixture(name);
      const inputs = await contextInputs(await scan(source), source);
      for (const dir of contextDirs(inputs)) {
        for (const client of ['claude', 'codex', 'cursor'] as const) {
          const response = await effectiveContext(inputs, { client, dir });
          expect(ContextResponseSchema.safeParse(response).success).toBe(true);
          for (const l of response.layers) {
            expect(l.docRef.startsWith('docs/supported-formats.md#')).toBe(true);
            if (!l.verified) expect(l.note).toBeTruthy();
          }
        }
      }
    }
  });

  it('drops node ids over the schema limit instead of failing', async () => {
    const long = 'k'.repeat(600);
    const source = memory({ [`.cursor/skills/${long}/SKILL.md`]: '---\nname: x\n---\n' });
    const response = await stackOf(source, 'cursor');
    expect(response.layers).toHaveLength(1);
    expect(response.layers[0]?.nodeId).toBeUndefined();
  });
});

describe('packetStacks', () => {
  it('lists only verified, unconditional graph nodes per client and directory', async () => {
    const source = loadFixture('conflicts-basic');
    const graph = await scan(source);
    const stacks = await packetStacks(graph, source);
    expect(stacks).toContainEqual({
      client: 'claude',
      dir: 'packages/api',
      orderVerified: false,
      nodeIds: ['instruction:CLAUDE.md', 'instruction:packages/api/CLAUDE.md'],
    });
    // house-style.mdc sets description + alwaysApply (unverified precedence): left out.
    expect(stacks).toContainEqual({
      client: 'cursor',
      dir: 'packages/api',
      orderVerified: false,
      nodeIds: ['instruction:AGENTS.md', 'instruction:packages/api/AGENTS.md'],
    });
    const inputs = await contextInputs(graph, source);
    for (const stack of stacks) {
      const { layers } = await effectiveContext(inputs, {
        client: stack.client,
        dir: stack.dir as RepoPath,
      });
      for (const id of stack.nodeIds) {
        expect(layers.find((l) => l.nodeId === id)).toMatchObject({
          verified: true,
          load: 'always',
        });
      }
    }
  });

  it('never includes unverified imports or cap-crossing files', async () => {
    const big = `# Big\n${'x'.repeat(20_000)}\n`;
    const source = memory({ 'CLAUDE.md': '@AGENTS.md\n', 'AGENTS.md': big, 'a/AGENTS.md': big });
    const stacks = await packetStacks(await scan(source), source);
    expect(stacks.find((s) => s.client === 'claude' && s.dir === '.')?.nodeIds).toEqual([
      'instruction:CLAUDE.md',
    ]);
    expect(stacks.find((s) => s.client === 'codex' && s.dir === 'a')?.nodeIds).toEqual([
      'instruction:AGENTS.md',
    ]);
  });

  it('is deterministic and reads no secret-bearing path', async () => {
    const { source, reads } = instrumented(loadFixture('cursor-basic'));
    const graph = await scan(source);
    expect(await packetStacks(graph, source)).toEqual(await packetStacks(graph, source));
    expect(reads.filter((p) => isSecretBearingPath(p))).toEqual([]);
  });
});

describe('ContextResponseSchema', () => {
  it('rejects non-normalized directories and unknown clients', async () => {
    const ok = await fixture('claude-basic', 'claude');
    expect(ContextResponseSchema.safeParse(ok).success).toBe(true);
    for (const dir of ['../x', '/abs', 'a\\b', './a']) {
      expect(ContextResponseSchema.safeParse({ ...ok, dir }).success).toBe(false);
    }
    expect(ContextResponseSchema.safeParse({ ...ok, client: 'gemini' }).success).toBe(false);
  });
});
