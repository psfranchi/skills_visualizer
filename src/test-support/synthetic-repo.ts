/**
 * Synthetic large repository for scale tests and screenshots (UI5). Pure (no Node APIs), so web
 * tests can import it; `materializeFiles` in `fixtures.ts` writes it to disk for the browser.
 *
 * Shape: packages grouped in a few areas (`packages/<area>/<pkg>/`), each with an `AGENTS.md`,
 * Cursor rules (always / glob / agent-decides / manual), Cursor skills and a Claude subagent,
 * cross-linked with relative Markdown links (so the graph has edges inside and across
 * clusters), plus a root `AGENTS.md` / `CLAUDE.md` that link to every area. Deterministic for a
 * given seed.
 */
export interface SyntheticRepoOptions {
  /** Approximate number of agent files (the graph has about this many nodes). */
  files?: number;
  seed?: number;
}

/** Agent files per package: AGENTS.md + 4 rules + 4 skills + 1 subagent. */
const FILES_PER_PACKAGE = 10;
const AREAS = ['apps', 'libs', 'services', 'tools', 'infra', 'platform'] as const;
const WORDS = [
  'release',
  'review',
  'deploy',
  'lint',
  'schema',
  'migrate',
  'cache',
  'audit',
  'metrics',
  'search',
  'billing',
  'auth',
  'docs',
  'triage',
  'bench',
  'sync',
] as const;

/** Small seeded PRNG (mulberry32): the same seed always yields the same repository. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(items: readonly T[], random: () => number): T {
  return items[Math.floor(random() * items.length)] as T;
}

function pad(n: number): string {
  return String(n).padStart(3, '0');
}

const RULE_MODES = [
  'alwaysApply: true',
  'globs: "**/*.ts"\nalwaysApply: false',
  'alwaysApply: false',
  '',
] as const;

/** File map keyed by repo path (real agent-config names), values UTF-8 bytes. */
export function syntheticRepoFiles(options: SyntheticRepoOptions = {}): Map<string, Uint8Array> {
  const total = options.files ?? 2000;
  const random = prng(options.seed ?? 1);
  const packages = Math.max(1, Math.round(total / FILES_PER_PACKAGE));
  const text = new Map<string, string>();
  const pkgDirs: string[] = [];
  for (let p = 0; p < packages; p++) {
    const area = AREAS[p % AREAS.length] as string;
    pkgDirs.push(`packages/${area}/${pick(WORDS, random)}-${pad(p)}`);
  }
  pkgDirs.forEach((dir, p) => {
    const word = dir.split('/').at(-1) ?? dir;
    const rules = [0, 1, 2, 3].map((r) => `.cursor/rules/${word}-rule-${r}.mdc`);
    const skills = [0, 1, 2, 3].map((s) => `.cursor/skills/${word}-skill-${s}/SKILL.md`);
    // The next package of the same area: a link across clusters that stays local.
    const neighbour = pkgDirs[(p + AREAS.length) % pkgDirs.length] as string;
    const up = dir
      .split('/')
      .map(() => '..')
      .join('/');
    text.set(
      `${dir}/AGENTS.md`,
      `# ${word}\n\nFollow [the first rule](${rules[0]}) and use [the skill](${skills[0]}).\n` +
        `See also [the neighbour package](${up}/${neighbour}/AGENTS.md).\n`,
    );
    rules.forEach((rule, r) => {
      const mode = RULE_MODES[r % RULE_MODES.length] as string;
      const next =
        r + 1 < rules.length ? `See [the next rule](${rules[r + 1]?.split('/').at(-1)}).\n` : '';
      text.set(
        `${dir}/${rule}`,
        `---\ndescription: ${pick(WORDS, random)} conventions for ${word} (${r})\n${mode}\n---\n\n` +
          `# Rule ${r}\n\n- Keep ${pick(WORDS, random)} steps small.\n${next}`,
      );
    });
    skills.forEach((skill, s) => {
      const link =
        s === 0 ? `Apply [the house rule](../../rules/${rules[1]?.split('/').at(-1)}).\n` : '';
      text.set(
        `${dir}/${skill}`,
        `---\nname: ${word}-skill-${s}\ndescription: ${pick(WORDS, random)} helper ${s} for ${word}.\n---\n\n` +
          `Run the ${pick(WORDS, random)} checklist.\n${link}`,
      );
    });
    text.set(
      `${dir}/.claude/agents/${word}-agent.md`,
      `---\nname: ${word}-agent\ndescription: Reviews ${word} changes.\n---\n\n` +
        `Read [the package instructions](../../AGENTS.md) first.\n`,
    );
  });
  const areaLinks = AREAS.map((a) => {
    const first = pkgDirs.find((d) => d.startsWith(`packages/${a}/`));
    return first ? `- [${a}](${first}/AGENTS.md)` : '';
  }).filter(Boolean);
  text.set('AGENTS.md', `# Synthetic monorepo\n\n${areaLinks.join('\n')}\n`);
  text.set('CLAUDE.md', '@AGENTS.md\n');
  const encoder = new TextEncoder();
  return new Map(
    [...text].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, encoder.encode(v)]),
  );
}
