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
