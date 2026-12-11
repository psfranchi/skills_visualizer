import { describe, expect, it } from 'vitest';
import type { AgentNode, RepoPath } from '../core';
import {
  CODEX_PROJECT_DOC_MAX_BYTES,
  conflictDiagnostics,
  jaccard,
  MAX_DIAGNOSTICS_PER_CODE,
  MAX_PAIRS_PER_CHECK,
  MAX_TEXT_COMPARE_BYTES,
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
  const skill = (path: string, name: string, description: string, root = '.cursor') =>
    entry('skill', path, `---\nname: ${name}\ndescription: ${description}\n---\nBody`, {
      name,
      description,
      root,
    });
  const RELEASE =
    'Draft release notes from merged pull requests and commit history for the next version.';
  const CHANGELOG =
    'Draft changelog entries from merged pull requests and commit history for the next release.';

  it('flags overlapping descriptions of differently named skills at the description key', () => {
    const [d, ...rest] = conflictDiagnostics([
      skill('a/SKILL.md', 'release-notes', RELEASE),
      skill('b/SKILL.md', 'changelog-writer', CHANGELOG),
    ]);
    expect(rest).toEqual([]);
    expect(d).toMatchObject({
      code: 'similar-skill-descriptions',
      path: 'b/SKILL.md',
      span: { line: 3, column: 1 },
    });
    expect(d?.message).toContain('0.67');
    expect(d?.message).toContain('both load in cursor');
  });

  it('warns only when one client loads both roots; otherwise info-level textual overlap', () => {
    const pair = (rootA: string, rootB: string) =>
      conflictDiagnostics([
        skill('a/SKILL.md', 'release-notes', RELEASE, rootA),
        skill('b/SKILL.md', 'changelog-writer', CHANGELOG, rootB),
      ]).map((d) => `${d.code} ${d.severity}`);
    expect(pair('.cursor', '.agents')).toEqual(['similar-skill-descriptions warning']);
    expect(pair('.agents', '.codex')).toEqual(['similar-skill-descriptions warning']);
    expect(pair('.cursor', '.claude')).toEqual(['similar-skill-descriptions-cross-client info']);
    expect(pair('.claude', '.codex')).toEqual(['similar-skill-descriptions-cross-client info']);
  });

  it('warns only when the scopes overlap too (sibling nested skill folders do not)', () => {
    const scoped = (path: string, name: string, description: string, scope: string) =>
      entry('skill', path, `---\nname: ${name}\ndescription: ${description}\n---\nBody`, {
        name,
        description,
        root: '.cursor',
        scope,
      });
    const run = (scopeA: string, scopeB: string) =>
      conflictDiagnostics([
        scoped('a/SKILL.md', 'release-notes', RELEASE, scopeA),
        scoped('b/SKILL.md', 'changelog-writer', CHANGELOG, scopeB),
      ]);
    expect(run('apps/web', 'apps/api').map((d) => `${d.code} ${d.severity}`)).toEqual([
      'similar-skill-descriptions-cross-client info',
    ]);
    expect(run('apps/web', 'apps/api')[0]?.message).toContain(
      'their scopes do not overlap (apps/web vs apps/api)',
    );
    expect(run('.', 'apps/api').map((d) => d.code)).toEqual(['similar-skill-descriptions']);
    expect(run('apps', 'apps/api').map((d) => d.code)).toEqual(['similar-skill-descriptions']);
  });

  it('puts the span on the parsed description key, quoted or indented', () => {
    for (const fm of [
      `name: b\n"description": ${CHANGELOG}`,
      `  name: b\n  description: ${CHANGELOG}`,
      `name: b\nnotes: "description: not this"\ndescription: ${CHANGELOG}`,
    ]) {
      const text = `---\n${fm}\n---\nBody`;
      const b = entry('skill', 'b/SKILL.md', text, {
        name: 'changelog-writer',
        description: CHANGELOG,
        root: '.cursor',
      });
      const [d] = conflictDiagnostics([skill('a/SKILL.md', 'release-notes', RELEASE), b]);
      const keyAt = text.lastIndexOf('description');
      const expected = text[keyAt - 1] === '"' ? keyAt - 1 : keyAt;
      expect(d?.span?.offset, fm).toBe(expected);
    }
  });

  it('compares NFC and NFD descriptions as equal tokens', () => {
    const nfc = 'Résumé café naïveté façade rendering helper.'.normalize('NFC');
    const nfd = nfc.normalize('NFD');
    expect(nfc).not.toBe(nfd);
    const [d] = conflictDiagnostics([
      skill('a/SKILL.md', 'one', nfc),
      skill('b/SKILL.md', 'two', nfd),
    ]);
    expect(d?.message).toContain('Jaccard 1.00');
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

  it('compares a root rule with nested AGENTS.md too, and words it as textual overlap', () => {
    const r = rule([
      'Keep functions small and name them after what they return.',
      'Run the full check suite before every commit and keep it green.',
    ]);
    const found = conflictDiagnostics([entry('instruction', 'apps/x/AGENTS.md', agents), r]);
    expect(found.map((d) => `${d.code} ${d.path}`)).toEqual([
      'rule-duplicates-agents-md .cursor/rules/style.mdc',
    ]);
    expect(found[0]?.message).toContain('shares 2 line(s) with apps/x/AGENTS.md');
    expect(found[0]?.message).not.toContain('always in context');
  });

  it('keeps body text after empty frontmatter followed by a --- divider', () => {
    const text = [
      '---',
      '---',
      'Keep functions small and name them after what they return.',
      '---',
      'Run the full check suite before every commit and keep it green.',
    ].join('\n');
    const r = entry('rule', '.cursor/rules/style.mdc', text, { alwaysApply: true });
    const [d] = conflictDiagnostics([entry('instruction', 'AGENTS.md', agents), r]);
    expect(d?.message).toContain('shares 2 line(s)');
    expect(d?.span?.offset).toBe(text.indexOf('Keep'));
  });

  it('matches NFC and NFD lines', () => {
    const lines = [
      'Préfère les fonctions courtes et nomme-les selon leur résultat.',
      'Exécute toute la suite de vérifications avant chaque commit.',
    ];
    const nfd = rule(lines.map((l) => l.normalize('NFD')));
    const nfcAgents = entry(
      'instruction',
      'AGENTS.md',
      [...lines.map((l) => l.normalize('NFC')), PROSE, PROSE.replace('API', 'CLI')].join('\n'),
    );
    expect(codes([nfcAgents, nfd])).toEqual(['rule-duplicates-agents-md .cursor/rules/style.mdc']);
    // The same text pair is a near duplicate when nothing else differs (NFC shingles).
    expect(codes([entry('instruction', 'AGENTS.md', lines.join('\n')), nfd])).toEqual([
      'near-duplicate-instruction AGENTS.md',
    ]);
  });

  it('ignores one shared line, non-always rules, and AGENTS.md in a sibling scope', () => {
    const lines = [
      'Run the full check suite before every commit and keep it green.',
      'Keep functions small and name them after what they return.',
    ];
    expect(codes([entry('instruction', 'AGENTS.md', agents), rule(lines.slice(0, 1))])).toEqual([]);
    expect(codes([entry('instruction', 'AGENTS.md', agents), rule(lines, false)])).toEqual([]);
    const scoped = entry('rule', 'apps/y/.cursor/rules/style.mdc', rule(lines).text, {
      alwaysApply: true,
      scope: 'apps/y',
    });
    expect(
      codes([entry('instruction', 'apps/x/AGENTS.md', agents), scoped]).filter((c) =>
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
      ]).filter((c) => c.startsWith('codex')),
    ).toEqual(['codex-project-doc-cap AGENTS.md']);
  });
});

describe('codex-project-doc-cap with AGENTS.override.md', () => {
  const big = (path: string, bytes: number) =>
    entry('instruction', path, 'x'.repeat(bytes), {}, { contentHash: path });
  const half = CODEX_PROJECT_DOC_MAX_BYTES / 2;
  const run = (entries: TextEntry[], overrides: { path: string; bytes: number }[]) =>
    conflictDiagnostics(entries, {
      codexOverrides: overrides.map((o) => ({ ...o, path: o.path as RepoPath })),
    }).map((d) => `${d.code} ${d.path}`);

  it('uses the override instead of AGENTS.md in the same directory (byte boundary)', () => {
    // a/AGENTS.md alone would cross the cap; the override replaces it and lands exactly on it.
    const entries = [big('AGENTS.md', half), big('a/AGENTS.md', half + 1)];
    expect(run(entries, [])).toEqual(['codex-project-doc-cap a/AGENTS.md']);
    expect(run(entries, [{ path: 'a/AGENTS.override.md', bytes: half }])).toEqual([]);
    expect(run(entries, [{ path: 'a/AGENTS.override.md', bytes: half + 1 }])).toEqual([
      'codex-project-doc-cap a/AGENTS.override.md',
    ]);
  });

  it('counts the override for descendants, skips empty overrides, and names it in the message', () => {
    const entries = [big('AGENTS.md', half), big('a/b/AGENTS.md', 1)];
    expect(run(entries, [{ path: 'a/AGENTS.override.md', bytes: half - 1 }])).toEqual([]);
    const found = conflictDiagnostics(entries, {
      codexOverrides: [{ path: 'a/AGENTS.override.md' as RepoPath, bytes: half }],
    });
    expect(found.map((d) => `${d.code} ${d.path}`)).toEqual([
      'codex-project-doc-cap a/b/AGENTS.md',
    ]);
    expect(found[0]?.message).toContain('a/AGENTS.override.md');
    expect(found[0]?.message).toContain('replaces AGENTS.md');
    // Empty override: Codex skips empty files and falls back to AGENTS.md.
    expect(
      run(
        [big('AGENTS.md', half), big('a/AGENTS.md', half + 1)],
        [{ path: 'a/AGENTS.override.md', bytes: 0 }],
      ),
    ).toEqual(['codex-project-doc-cap a/AGENTS.md']);
  });
});

describe('work limits', () => {
  it('skips files over the text-compare size limit for near duplicates', () => {
    const long = `${PROSE} `.repeat(Math.ceil(MAX_TEXT_COMPARE_BYTES / PROSE.length) + 1);
    expect(
      codes([
        entry('instruction', 'a/AGENTS.md', long),
        entry('instruction', 'b/AGENTS.md', `${long}extra words here`),
      ]).filter((c) => c.startsWith('near-duplicate')),
    ).toEqual([]);
    const capped = conflictDiagnostics([
      entry('instruction', 'a/AGENTS.md', long),
      entry('instruction', 'b/AGENTS.md', `${long}extra words here`),
      entry('rule', '.cursor/rules/r.mdc', long, { alwaysApply: true }),
      entry('instruction', 'c/AGENTS.md', PROSE),
    ]).filter((d) => d.code === 'conflict-checks-capped');
    expect(capped).toEqual([
      {
        code: 'conflict-checks-capped',
        message: `Text comparison skipped 3 file(s) over ${MAX_TEXT_COMPARE_BYTES} bytes (near duplicates, rule lines); byte-identical copies are still found by hash.`,
        severity: 'info',
      },
    ]);
  });

  it('caps a large generated catalog deterministically', () => {
    const SKILLS = 3000;
    const DOCS = 1500;
    const items: TextEntry[] = [];
    for (let i = 0; i < SKILLS; i++) {
      const name = `skill-${String(i).padStart(5, '0')}`;
      const description = `Draft release notes from merged pull requests for package ${i}.`;
      items.push(
        entry('skill', `.agents/skills/${name}/SKILL.md`, `---\nname: ${name}\n---\n`, {
          name,
          description,
          root: '.agents',
        }),
      );
    }
    for (let i = 0; i < DOCS; i++) {
      const dir = `pkg/${String(i).padStart(5, '0')}`;
      items.push(entry('instruction', `${dir}/AGENTS.md`, `${PROSE} Package ${i}.`));
      items.push(
        entry('rule', `${dir}/.cursor/rules/r.mdc`, `---\nalwaysApply: true\n---\n${PROSE}`, {
          alwaysApply: true,
          scope: '.',
        }),
      );
    }
    const started = Date.now();
    const result = conflictDiagnostics(items);
    expect(Date.now() - started).toBeLessThan(15_000);

    const byCode = new Map<string, number>();
    for (const d of result) byCode.set(d.code, (byCode.get(d.code) ?? 0) + 1);
    expect(byCode.get('similar-skill-descriptions')).toBe(MAX_DIAGNOSTICS_PER_CODE);
    expect(byCode.get('near-duplicate-instruction')).toBe(MAX_DIAGNOSTICS_PER_CODE);
    expect(byCode.get('duplicate-instruction')).toBe(MAX_DIAGNOSTICS_PER_CODE);
    const capped = result.filter((d) => d.code === 'conflict-checks-capped').map((d) => d.message);
    const pairs = (check: string, total: number) =>
      `${check}: visited the first ${MAX_PAIRS_PER_CHECK} of ${total} candidate pairs (sorted by path); later pairs were not checked.`;
    const shown = (code: string, more: number) =>
      `${code}: showing the first ${MAX_DIAGNOSTICS_PER_CODE} diagnostics; ${more} more were suppressed.`;
    expect(capped).toEqual([
      // 1500 AGENTS.md + the one rule that is not an exact duplicate of another rule.
      pairs('near-duplicate-instruction', ((DOCS + 1) * DOCS) / 2),
      pairs('similar-skill-descriptions', (SKILLS * (SKILLS - 1)) / 2),
      pairs('rule-duplicates-agents-md', DOCS * DOCS),
      shown('duplicate-instruction', DOCS - 1 - MAX_DIAGNOSTICS_PER_CODE),
      shown('near-duplicate-instruction', MAX_PAIRS_PER_CHECK - MAX_DIAGNOSTICS_PER_CODE),
      shown('similar-skill-descriptions', MAX_PAIRS_PER_CHECK - MAX_DIAGNOSTICS_PER_CODE),
    ]);
    expect(conflictDiagnostics([...items].reverse())).toEqual(result);
  });
});

describe('pair visits are bounded even when most pairs are skipped', () => {
  it('charges same-name skills and disjoint-scope rule/AGENTS.md pairs to the budget', () => {
    const N = 3000;
    const items: TextEntry[] = [];
    for (let i = 0; i < N; i++) {
      const n = String(i).padStart(5, '0');
      items.push(
        entry('skill', `s${n}/.cursor/skills/dup/SKILL.md`, '---\nname: dup\n---\n', {
          name: 'dup',
          description: 'Draft release notes from merged pull requests.',
          root: '.cursor',
        }),
        entry('instruction', `docs/${n}/AGENTS.md`, `Short ${n}.`),
        entry('rule', `rules/${n}/.cursor/rules/r.mdc`, `---\nalwaysApply: true\n---\nr ${n}`, {
          alwaysApply: true,
          scope: `rules/${n}`,
        }),
      );
    }
    const visits = new Map<string, number>();
    const result = conflictDiagnostics(items, {
      onPairVisit: (check) => visits.set(check, (visits.get(check) ?? 0) + 1),
    });
    expect(Object.fromEntries(visits)).toEqual({
      'similar-skill-descriptions': MAX_PAIRS_PER_CHECK,
      'rule-duplicates-agents-md': MAX_PAIRS_PER_CHECK,
    });
    expect(result.map((d) => d.code)).toEqual(['conflict-checks-capped', 'conflict-checks-capped']);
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
