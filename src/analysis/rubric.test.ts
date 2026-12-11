import { describe, expect, it } from 'vitest';
import { loadShippedRubrics } from '../test-support/rubrics';
import { loadRubric, rubricRules } from './rubric';

const encode = (text: string) => new TextEncoder().encode(text);

const VALID = `---
schemaVersion: 1
id: demo
client: claude
version: 2
verifiedAt: 2026-12-11
sources:
  - title: Docs
    url: https://example.com/docs
---
# Demo
`;

describe('loadRubric', () => {
  it('reads the reference data and hashes the bytes', async () => {
    const rubric = await loadRubric(encode(VALID));
    expect(rubric.ref).toEqual({
      id: 'demo',
      client: 'claude',
      version: 2,
      hash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect((await loadRubric(encode(`${VALID}\nmore\n`))).ref.hash).not.toBe(rubric.ref.hash);
  });

  it('rejects missing or invalid frontmatter', async () => {
    await expect(loadRubric(encode('# no frontmatter\n'))).rejects.toThrow(/frontmatter/);
    await expect(loadRubric(encode(VALID.replace('https://', 'http://')))).rejects.toThrow();
  });
});

describe('rubricRules', () => {
  it('reads each rule with its statement and source from the shipped rubric', async () => {
    const [rubric] = await loadShippedRubrics();
    if (!rubric) throw new Error('no shipped rubric');
    const rules = rubricRules(rubric);
    const contradictory = rules.find((r) => r.title === 'contradictory-directives');
    expect(contradictory).toMatchObject({
      ref: 'cross-client/contradictory-directives@1',
      source: 'https://learn.chatgpt.com/docs/agent-configuration/agents-md',
    });
    expect(contradictory?.statement).toMatch(/^Cursor combines nested/);
    expect(rules.every((r) => r.statement.length > 0 && r.source?.startsWith('https://'))).toBe(
      true,
    );
  });
});
