import { describe, expect, it } from 'vitest';
import { type FileSource, MemoryFileSource, type RepoPath } from '../core';
import { scan } from '../scanner';
import { CODEX_PROJECT_DOC_MAX_BYTES } from '../scanner/conflicts';
import { type FixtureName, loadFixture } from '../test-support/fixtures';
import {
  CONTEXT_DOC_REFS,
  contextDirs,
  contextInputs,
  effectiveContext,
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

describe('effectiveContext — Claude (fixtures)', () => {
  it('claude-basic: CLAUDE.md verified; .claude/rules listed but unverified; skills on demand', async () => {
    const response = await fixture('claude-basic', 'claude');
    expect(summary(response)).toEqual([
      ['CLAUDE.md', 'instruction', 'directory', 'always', true],
      ['.claude/rules/style.md', 'rule', 'always-apply', 'always', false],
      ['.claude/skills/code-review/SKILL.md', 'skill', 'on-demand', 'conditional', true],
    ]);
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
  });

  it('codex-basic: .codex skills on demand; no Claude or Cursor files', async () => {
    expect(summary(await fixture('codex-basic', 'codex'))).toEqual([
      ['.codex/skills/ship/SKILL.md', 'skill', 'on-demand', 'conditional', true],
    ]);
    expect((await fixture('codex-basic', 'claude')).layers).toEqual([]);
  });
});

describe('effectiveContext — Cursor (fixtures)', () => {
  it('cursor-basic: nested AGENTS.md + rules by mode; unmatched glob rule left out', async () => {
    const response = await fixture('cursor-basic', 'cursor', 'packages/api');
    expect(summary(response)).toEqual([
      ['AGENTS.md', 'instruction', 'directory', 'always', true],
      ['packages/api/AGENTS.md', 'instruction', 'directory', 'always', true],
      ['.cursor/rules/core.mdc', 'rule', 'always-apply', 'always', true],
      ['.cursor/rules/frontend/testing.mdc', 'rule', 'apply-intelligently', 'conditional', true],
      ['.cursor/rules/manual.mdc', 'rule', 'apply-manually', 'conditional', true],
      ['.cursor/skills/code-review/SKILL.md', 'skill', 'on-demand', 'conditional', true],
      ['.cursor/skills/release-notes/SKILL.md', 'skill', 'on-demand', 'conditional', true],
      ['.cursor/skills/write-tests/SKILL.md', 'skill', 'on-demand', 'conditional', true],
    ]);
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
    expect(response.notes.some((n) => n.includes('@missing.md'))).toBe(true);
    expect(response.notes.some((n) => n.includes('secret-bearing'))).toBe(true);
    expect(JSON.stringify(response)).not.toContain('.env.local');
    expect(JSON.stringify(response)).not.toContain('credentials');
    expect(JSON.stringify(response)).not.toContain('auth.json');
    expect(JSON.stringify(response)).not.toContain('SENTINEL-NOT-A-SECRET');
  });

  it('keeps notes within the schema limit for very long unresolved imports', async () => {
    const response = await stackOf(memory({ 'CLAUDE.md': `@${'a/'.repeat(400)}x.md\n` }), 'claude');
    expect(response.notes.some((n) => n.length === 500 && n.endsWith('…'))).toBe(true);
  });

  it('stops at the import depth limit and says so', async () => {
    const files: Record<string, string> = { 'CLAUDE.md': '@d1.md\n' };
    for (let i = 1; i <= 8; i++) files[`d${i}.md`] = `@d${i + 1}.md\n`;
    const response = await stackOf(memory(files), 'claude');
    expect(response.layers.filter((l) => l.kind === 'import')).toHaveLength(5);
    expect(response.notes.some((n) => n.includes('depth'))).toBe(true);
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
      ['apps/x/.cursor/skills/t/SKILL.md', 'skill', 'on-demand', 'conditional', true],
    ]);
    expect(cursor.layers[0]?.docRef).toBe(CONTEXT_DOC_REFS.cursorUnverified);
    const claude = await stackOf(source, 'claude', 'apps/x');
    expect(summary(claude)).toEqual([
      ['apps/x/.claude/skills/s/SKILL.md', 'skill', 'on-demand', 'conditional', false],
    ]);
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
});

describe('packetStacks', () => {
  it('lists only unconditional graph nodes per client and directory', async () => {
    const source = loadFixture('conflicts-basic');
    const stacks = await packetStacks(await scan(source), source);
    expect(stacks).toContainEqual({
      client: 'cursor',
      dir: 'packages/api',
      nodeIds: [
        'instruction:AGENTS.md',
        'instruction:packages/api/AGENTS.md',
        'rule:.cursor/rules/house-style.mdc',
      ],
    });
    expect(stacks).toContainEqual({
      client: 'claude',
      dir: 'packages/api',
      nodeIds: ['instruction:CLAUDE.md', 'instruction:packages/api/CLAUDE.md'],
    });
    const ids = stacks.flatMap((s) => s.nodeIds);
    expect(ids.some((id) => id.startsWith('skill:'))).toBe(false);
  });

  it('is deterministic', async () => {
    const source = loadFixture('cursor-basic');
    const graph = await scan(source);
    expect(await packetStacks(graph, source)).toEqual(await packetStacks(graph, source));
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
