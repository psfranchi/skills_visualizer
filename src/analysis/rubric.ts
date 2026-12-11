// Rubric headers (frontmatter + hash). H2 needs only the reference data; H6 adds rule parsing.
// Pure: no node:* imports.
import { sha256Hex } from '../core';
import { parseMarkdown } from '../scanner/markdown';
import { type RubricFrontmatter, RubricFrontmatterSchema, type RubricRef } from './schema';

export interface LoadedRubric {
  ref: RubricRef;
  frontmatter: RubricFrontmatter;
  /** Full rubric text as shipped (trusted: it comes with the tool, not from the repo). */
  text: string;
}

/** Parses a `.rubric.md` header; throws when the frontmatter is missing or invalid. */
export async function loadRubric(bytes: Uint8Array): Promise<LoadedRubric> {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const fm = parseMarkdown(text).frontmatter;
  if (fm.status !== 'ok') throw new Error('Rubric has no valid YAML frontmatter');
  const frontmatter = RubricFrontmatterSchema.parse(fm.data);
  return {
    ref: {
      id: frontmatter.id,
      client: frontmatter.client,
      version: frontmatter.version,
      hash: await sha256Hex(bytes),
    },
    frontmatter,
    text,
  };
}

/**
 * Whether a rubric applies to a repo whose agent files use `engines`: cross-client and
 * agentskills rubrics always do, a client rubric when that client's files are present.
 * Shared by `analyze prepare` (which rubrics a packet uses) and `status` (H5: did they change).
 */
export function rubricApplies(client: string, engines: ReadonlySet<string>): boolean {
  return client === 'cross-client' || client === 'agentskills' || engines.has(client);
}

/**
 * The rubrics (`id`, `version`, `hash`) among `rubrics` that `refs` (`rubric/rule@version`)
 * cite, sorted by id (H5: stored on each accepted finding).
 */
export function citedRubricHashes(
  refs: readonly string[],
  rubrics: readonly { id: string; version: number; hash: string }[],
): { id: string; version: number; hash: string }[] {
  const cited = new Set(
    refs.map((ref) => `${ref.slice(0, ref.indexOf('/'))}${ref.slice(ref.lastIndexOf('@'))}`),
  );
  return rubrics
    .filter((r) => cited.has(`${r.id}@${r.version}`))
    .map(({ id, version, hash }) => ({ id, version, hash }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface RubricRuleText {
  /** `rubric/rule@version`, as findings cite it. */
  ref: string;
  title: string;
  statement: string;
  source?: string;
}

/**
 * The `## <rule-id>` sections of a shipped rubric with their `Statement` and `Source` lines
 * (minimal reader for the viewer; H6 adds the full rule parser and validation).
 */
export function rubricRules(rubric: LoadedRubric): RubricRuleText[] {
  const rules: RubricRuleText[] = [];
  let current: RubricRuleText | null = null;
  for (const line of rubric.text.split(/\r?\n/)) {
    const heading = /^## ([a-z0-9][a-z0-9._-]*)\s*$/.exec(line);
    if (heading) {
      current = {
        ref: `${rubric.ref.id}/${heading[1]}@${rubric.ref.version}`,
        title: heading[1] as string,
        statement: '',
      };
      rules.push(current);
      continue;
    }
    if (!current) continue;
    const field = /^- \*\*(Statement|Source):\*\*\s*(.*)$/.exec(line);
    if (field?.[1] === 'Statement') current.statement = (field[2] ?? '').trim();
    else if (field?.[1] === 'Source') current.source = (field[2] ?? '').trim();
  }
  return rules;
}
