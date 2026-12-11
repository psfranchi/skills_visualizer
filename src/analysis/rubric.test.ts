import { describe, expect, it } from 'vitest';
import { loadRubric } from './rubric';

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
