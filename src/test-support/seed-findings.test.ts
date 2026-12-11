import { rm } from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { readAcceptedFindings } from '../server/node/analysis-store';
import { materializeFixture } from './fixtures';
import { SEEDED_FINDINGS, seedFindings } from './seed-findings';

let root = '';
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe('seedFindings', () => {
  it('submits every seeded finding through the H3 validator, with cross-host agreement', async () => {
    root = await materializeFixture('conflicts-basic');
    const [claude, codex] = await seedFindings(root);
    expect(claude).toMatchObject({ ok: true, accepted: SEEDED_FINDINGS.length, rejected: [] });
    expect(codex).toMatchObject({ ok: true, accepted: 1, updated: 1 });
    const read = await readAcceptedFindings(root);
    if (read.state !== 'ok') throw new Error(read.state);
    expect(read.findings).toHaveLength(SEEDED_FINDINGS.length);
    expect(read.findings.filter((f) => f.hosts.length === 2)).toHaveLength(1);
  });
});
