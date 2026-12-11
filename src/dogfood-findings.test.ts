// Guard for `docs/dogfood-findings.md`: the document is derived from real host runs and must stay
// free of secrets, run-local identifiers and unsafe text.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { redactText } from './analysis/redact-text';
import { unsafeTextReason } from './analysis/text-safety';

const doc = readFileSync(
  fileURLToPath(new URL('../docs/dogfood-findings.md', import.meta.url)),
  'utf8',
);

describe('docs/dogfood-findings.md', () => {
  it('has no fixture sentinel, token or loopback URL', () => {
    expect(doc).not.toContain('SENTINEL-NOT-A-SECRET');
    expect(doc).not.toMatch(/token=/i);
    expect(doc).not.toContain('127.0.0.1:');
    expect(doc).not.toContain('localhost:');
  });

  it('has no absolute paths', () => {
    expect(doc).not.toMatch(/\/(?:home|tmp|Users|var|root)\//);
    expect(doc).not.toMatch(/[A-Za-z]:\\/);
  });

  it('has nothing the secret redactor or the text-safety check would flag', () => {
    expect(redactText(doc).text).toBe(doc);
    expect(unsafeTextReason(doc)).toBeNull();
  });
});
