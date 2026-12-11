import { describe, expect, it } from 'vitest';
import type { AgentNode, RepoPath } from '../core';
import {
  CODEX_PROJECT_DOC_MAX_BYTES,
  conflictDiagnostics,
  jaccard,
  type TextEntry,
} from './conflicts';

function entry(
  kind: AgentNode['kind'],
  path: string,
  text: string,
  attributes: Record<string, unknown> = {},
  extra: Partial<TextEntry> = {},
): TextEntry {
  return {
    node: {
      id: `${kind}:${path}`,
      kind,
      name: String(attributes.name ?? path),
      attributes: { path, scope: '.', ...attributes },
      diagnostics: [],
    },
    path: path as RepoPath,
    text,
    bytes: new TextEncoder().encode(text).length,
    contentHash: extra.contentHash ?? `hash-of-${text}`,
    ...extra,
  };
}

const PROSE =
  'The API package exposes the HTTP handlers for the service. Every handler validates its input ' +
  'with a schema before touching the database, returns typed errors, and logs the request id.';

function codes(entries: TextEntry[]): string[] {
  return conflictDiagnostics(entries).map((d) => `${d.code} ${d.path}`);
}

describe('jaccard', () => {
  it('is shared over union, 0 for two empty sets', () => {
    expect(jaccard(new Set(['a', 'b']), new Set(['b', 'c']))).toBeCloseTo(1 / 3);
    expect(jaccard(new Set(), new Set())).toBe(0);
  });
});

describe('duplicate / near-duplicate instructions', () => {
  it('flags byte-identical instruction files on the later path only', () => {
    const diagnostics = conflictDiagnostics([
      entry('instruction', 'b/AGENTS.md', PROSE, {}, { contentHash: 'same' }),
      entry('instruction', 'a/AGENTS.md', PROSE, {}, { contentHash: 'same' }),
    ]);
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: 'duplicate-instruction',
        path: 'b/AGENTS.md',
        nodeId: 'instruction:b/AGENTS.md',
        severity: 'warning',
      }),
    ]);
    expect(diagnostics[0]?.message).toContain('a/AGENTS.md');
  });

  it('flags near duplicates (5-gram Jaccard ≥ 0.6) with a span at the first shared shingle', () => {
    const edited = PROSE.replace('The API package', 'The web package');
    const [d] = conflictDiagnostics([
      entry('instruction', 'api/AGENTS.md', PROSE),
      entry('instruction', 'web/AGENTS.md', edited),
    ]);
    expect(d).toMatchObject({ code: 'near-duplicate-instruction', path: 'web/AGENTS.md' });
    expect(d?.span?.offset).toBe(edited.indexOf('package exposes'));
  });

  it('includes always-apply rules (body only) but not other rules or short files', () => {
    const rule = `---\nalwaysApply: true\n---\n${PROSE}`;
    expect(
      codes([
        entry('instruction', 'AGENTS.md', PROSE),
        entry('rule', '.cursor/rules/a.mdc', rule, { alwaysApply: true }),
        entry('rule', '.cursor/rules/b.mdc', rule, { alwaysApply: false }),
        entry('instruction', 'x/AGENTS.md', 'Use pnpm.'),
        entry('instruction', 'y/AGENTS.md', 'Use pnpm.'.replace('.', '!')),
      ]),
    ).toEqual(['near-duplicate-instruction AGENTS.md']);
  });

  it('does not flag unrelated or contradictory instructions', () => {
    expect(
      codes([
        entry('instruction', 'AGENTS.md', 'Never use npm, use pnpm for every install and script.'),
        entry(
          'instruction',
          'CLAUDE.md',
          'Always use npm to install dependencies and run scripts.',
        ),
      ]),
    ).toEqual([]);
  });
});

describe('similar-skill-descriptions', () => {
  const skill = (path: string, name: string, description: string) =>
    entry('skill', path, `---\nname: ${name}\ndescription: ${description}\n---\nBody`, {
      name,
      description,
    });

  it('flags overlapping descriptions of differently named skills at the description key', () => {
    const [d, ...rest] = conflictDiagnostics([
      skill(
        'a/SKILL.md',
        'release-notes',
        'Draft release notes from merged pull requests and commit history for the next version.',
      ),
      skill(
        'b/SKILL.md',
        'changelog-writer',
        'Draft changelog entries from merged pull requests and commit history for the next release.',
      ),
    ]);
    expect(rest).toEqual([]);
    expect(d).toMatchObject({
      code: 'similar-skill-descriptions',
      path: 'b/SKILL.md',
      span: { line: 3, column: 1 },
    });
    expect(d?.message).toContain('0.67');
  });

  it('skips same-name skills (shadowing) and dissimilar or too-short descriptions', () => {
    expect(
      codes([
        skill('a/SKILL.md', 'x', 'Draft release notes from merged pull requests.'),
        skill('b/SKILL.md', 'x', 'Draft release notes from merged pull requests.'),
        skill('c/SKILL.md', 'y', 'Review code for security issues.'),
        skill('d/SKILL.md', 'z', 'Review code.'),
        skill('e/SKILL.md', 'w', 'Review code.'),
      ]),
    ).toEqual([]);
  });
});

describe('rule-duplicates-agents-md', () => {
  const agents = [
    '# Guide',
    '- Run the full check suite before every commit and keep it green.',
    '- Keep functions small and name them after what they return.',
    '- Short line.',
  ].join('\n');
  const rule = (lines: string[], alwaysApply = true) =>
    entry(
      'rule',
      '.cursor/rules/style.mdc',
      `---\nalwaysApply: ${alwaysApply}\n---\n${lines.join('\n')}`,
      {
        alwaysApply,
      },
    );

  it('flags ≥ 2 shared long lines with a span at the first one', () => {
    const r = rule([
      '* Keep   functions small and name them after what they return.',
      '1. Run the full check suite before every commit and keep it green.',
    ]);
    const [d] = conflictDiagnostics([entry('instruction', 'AGENTS.md', agents), r]);
    expect(d).toMatchObject({ code: 'rule-duplicates-agents-md', path: '.cursor/rules/style.mdc' });
    expect(d?.span?.offset).toBe(r.text.indexOf('* Keep'));
  });

  it('ignores one shared line, non-always rules, and AGENTS.md outside the rule scope', () => {
    const lines = [
      'Run the full check suite before every commit and keep it green.',
      'Keep functions small and name them after what they return.',
    ];
    expect(codes([entry('instruction', 'AGENTS.md', agents), rule(lines.slice(0, 1))])).toEqual([]);
    expect(codes([entry('instruction', 'AGENTS.md', agents), rule(lines, false)])).toEqual([]);
    expect(
      codes([entry('instruction', 'apps/x/AGENTS.md', agents), rule(lines)]).filter((c) =>
        c.startsWith('rule-duplicates'),
      ),
    ).toEqual([]);
  });
});

describe('codex-project-doc-cap', () => {
  const big = (path: string, bytes: number) =>
    entry('instruction', path, 'x'.repeat(bytes), {}, { contentHash: path });

  it('flags the AGENTS.md whose root→dir chain first crosses 32 KiB', () => {
    const half = CODEX_PROJECT_DOC_MAX_BYTES / 2;
    expect(
      codes([
        big('AGENTS.md', half),
        big('a/AGENTS.md', half),
        big('a/b/AGENTS.md', 1),
        big('c/AGENTS.md', half + 1),
      ]),
    ).toEqual(['codex-project-doc-cap a/b/AGENTS.md', 'codex-project-doc-cap c/AGENTS.md']);
  });

  it('flags only the root when it alone is over the cap, and ignores CLAUDE.md', () => {
    expect(
      codes([
        big('AGENTS.md', CODEX_PROJECT_DOC_MAX_BYTES + 1),
        big('a/AGENTS.md', 10),
        big('CLAUDE.md', CODEX_PROJECT_DOC_MAX_BYTES * 2),
      ]),
    ).toEqual(['codex-project-doc-cap AGENTS.md']);
  });
});

describe('determinism', () => {
  it('gives the same output for any input order', () => {
    const items = [
      entry('instruction', 'b/AGENTS.md', PROSE, {}, { contentHash: 'same' }),
      entry('instruction', 'a/AGENTS.md', PROSE, {}, { contentHash: 'same' }),
      entry('instruction', 'c/AGENTS.md', PROSE.replace('API', 'CLI')),
    ];
    expect(conflictDiagnostics([...items].reverse())).toEqual(conflictDiagnostics(items));
  });
});
