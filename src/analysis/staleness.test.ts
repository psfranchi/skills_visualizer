import { describe, expect, it } from 'vitest';
import { MemoryFileSource } from '../core';
import { scan } from '../scanner';
import type { AcceptedFinding, Manifest } from './schema';
import { analysisStatus } from './staleness';

async function graphOf(files: Record<string, string>) {
  return scan(new MemoryFileSource(files));
}

function manifest(files: { path: string; contentHash: string }[]): Manifest {
  return {
    schemaVersion: 1,
    toolVersion: '0.0.0',
    analyzedAt: '2026-12-11T10:00:00.000Z',
    packetId: 'a'.repeat(64),
    runIds: ['run-1', 'run-2'],
    rubrics: [],
    configHash: 'b'.repeat(64),
    files: files.map((f) => ({ ...f, inclusion: 'full' as const })),
    partsCovered: [0],
  };
}

describe('analysisStatus', () => {
  it('is never without a manifest', async () => {
    const graph = await graphOf({ 'AGENTS.md': '- a\n' });
    expect(analysisStatus({ manifest: null, graph, findings: [], triage: [] })).toMatchObject({
      state: 'never',
      runs: 0,
    });
  });

  it('is fresh when every agent file has the analysed hash', async () => {
    const graph = await graphOf({ 'AGENTS.md': '- a\n' });
    const files = graph.nodes.flatMap((n) => (n.source ? [n.source] : []));
    const status = analysisStatus({ manifest: manifest(files), graph, findings: [], triage: [] });
    expect(status).toMatchObject({
      state: 'fresh',
      runs: 2,
      counts: { added: 0, changed: 0, removed: 0 },
    });
  });

  it('lists added, changed and removed files, never secret-bearing ones; counts stale and dismissed findings', async () => {
    const graph = await graphOf({ 'AGENTS.md': '- a\n', 'CLAUDE.md': '- b\n' });
    const agents = graph.nodes.find((n) => n.source?.path === 'AGENTS.md');
    const finding = { id: 'f'.repeat(64), state: 'stale' } as AcceptedFinding;
    const status = analysisStatus({
      manifest: manifest([
        { path: 'AGENTS.md', contentHash: 'c'.repeat(64) },
        { path: 'old.md', contentHash: 'c'.repeat(64) },
        { path: '.env', contentHash: 'c'.repeat(64) },
      ]),
      graph,
      findings: [finding],
      triage: [{ findingId: finding.id, state: 'dismissed', at: '2026-12-11T10:00:00.000Z' }],
    });
    expect(agents).toBeDefined();
    expect(status).toMatchObject({
      state: 'stale',
      added: ['CLAUDE.md'],
      changed: ['AGENTS.md'],
      removed: ['old.md'],
      findings: { total: 1, stale: 1, dismissed: 1 },
    });
  });

  it('never lists credential-shaped paths (the packet aliases them)', async () => {
    const secretDir = 'ghp_SENTINELNOTASECRET0123456789abcdef';
    const graph = await graphOf({
      'AGENTS.md': '- a\n',
      [`${secretDir}/AGENTS.md`]: '- b\n',
    });
    const status = analysisStatus({
      manifest: manifest([
        { path: 'AGENTS.md', contentHash: 'c'.repeat(64) },
        { path: 'mcp/AbCdEf0123456789XyZ0123/old.md', contentHash: 'c'.repeat(64) },
      ]),
      graph,
      findings: [],
      triage: [],
    });
    expect(JSON.stringify(status)).not.toContain(secretDir);
    expect(JSON.stringify(status)).not.toContain('AbCdEf0123456789XyZ0123');
    expect(status.changed).toEqual(['AGENTS.md']);
    expect(status.counts).toEqual({ added: 0, changed: 1, removed: 0 });
  });
});
