import { execFileSync } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Packet, preparePacket } from '../../analysis/packet';
import { MemoryFileSource } from '../../core';
import {
  loadShippedRubrics,
  readAcceptedFindings,
  readBaseline,
  readManifest,
  readPacketIndex,
  type SubmitOptions,
  submitFindings,
  writePacket,
} from './analysis-store';

let root = '';

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sv-store-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function packetFor(text: string): Promise<Packet> {
  return preparePacket(new MemoryFileSource({ 'AGENTS.md': text }), {
    toolVersion: '0.0.0',
    rubrics: await loadShippedRubrics(),
  });
}

const state = () => path.join(root, '.skills-visualizer');

describe('writePacket', () => {
  it('switches the live generation atomically and removes the old one', async () => {
    const one = await packetFor('- Always one.\n');
    const two = await packetFor('- Always two.\n');
    await writePacket(root, one);
    const first = await readlink(path.join(state(), 'packet'));
    await writePacket(root, two);
    const second = await readlink(path.join(state(), 'packet'));
    expect(second).not.toBe(first);
    expect((await readPacketIndex(root))?.packetId).toBe(two.index.packetId);
    expect((await readdir(state())).sort()).toEqual(
      ['.gitignore', 'findings', 'packet', second].sort(),
    );
  });

  it('keeps the old generation live when publishing fails', async () => {
    const one = await packetFor('- Always one.\n');
    await writePacket(root, one);
    const broken = await packetFor('- Always two.\n');
    broken.parts.push({ file: 'missing-dir/part-999.md', text: 'x' });
    await expect(writePacket(root, broken)).rejects.toThrow();
    expect((await readPacketIndex(root))?.packetId).toBe(one.index.packetId);
    expect(await readdir(state())).toHaveLength(4);
  });

  it('migrates a legacy plain packet dir and removes a legacy graph.json', async () => {
    await mkdir(path.join(state(), 'packet'), { recursive: true, mode: 0o700 });
    await writeFile(path.join(state(), 'packet', 'index.json'), '{}');
    await writeFile(path.join(state(), 'graph.json'), '{"raw": true}');
    const one = await packetFor('- Always one.\n');
    await writePacket(root, one);
    expect((await lstat(path.join(state(), 'packet'))).isSymbolicLink()).toBe(true);
    expect((await readdir(state())).filter((n) => n === 'graph.json')).toEqual([]);
    expect(await readFile(path.join(state(), 'packet', 'index.json'), 'utf8')).toContain(
      one.index.packetId,
    );
  });

  it('ignores a packet link that points outside the generation naming', async () => {
    const one = await packetFor('- Always one.\n');
    await writePacket(root, one);
    await rm(path.join(state(), 'packet'));
    execFileSync('ln', ['-s', '..', path.join(state(), 'packet')]);
    expect(await readPacketIndex(root)).toBeNull();
  });
});

describe('readBaseline', () => {
  it('does not block on a FIFO manifest', async () => {
    await writePacket(root, await packetFor('- Always one.\n'));
    try {
      await mkdir(path.join(state(), 'results'), { mode: 0o700 });
      execFileSync('mkfifo', [path.join(state(), 'results', 'manifest.json')]);
    } catch {
      return; // mkfifo unavailable on this platform
    }
    expect(await readBaseline(root)).toBeNull();
  });
});

describe('submitFindings', () => {
  const AGENTS = '- Always use npm.\n- Never use npm.\n';
  const source = () => new MemoryFileSource({ 'AGENTS.md': AGENTS });

  async function inbox(packet: Packet, runId: string, quotes: string[], client = 'claude') {
    const hash = packet.index.inventory.find((e) => e.path === 'AGENTS.md')?.contentHash;
    return {
      schemaVersion: 1,
      packetId: packet.index.packetId,
      runId,
      producedBy: { client },
      coverage: { partsRead: packet.index.parts.map((p) => p.n) },
      findings: quotes.map((quote) => ({
        kind: 'unclear-activation',
        severity: 'info',
        title: 't',
        rationale: 'r',
        clients: ['codex'],
        rubricRefs: [],
        citations: [{ path: 'AGENTS.md', contentHash: hash, quote, role: 'a' }],
        confidence: 0.5,
      })),
    };
  }

  async function submit(json: unknown, extra: Partial<SubmitOptions> = {}) {
    const files = source();
    return submitFindings(root, {
      json,
      read: (p) => files.read(p),
      rubrics: await loadShippedRubrics(),
      toolVersion: '0.0.0',
      now: '2026-12-11T10:00:00.000Z',
      ...extra,
    });
  }

  it('publishes accepted findings and the manifest as one generation, records each attempt', async () => {
    const packet = await packetFor(AGENTS);
    await writePacket(root, packet);
    const first = await submit(await inbox(packet, 'run-1', ['Always use npm.', 'nope']));
    expect(first).toMatchObject({ ok: true, attempt: 1, accepted: 1, added: 1, total: 1 });
    if (!first.ok) throw new Error('rejected');
    expect(first.rejected).toEqual([
      expect.objectContaining({ index: 1, reason: 'quote-not-found' }),
    ]);
    const link = await readlink(path.join(state(), 'results'));
    expect(link).toMatch(/^results-gen-[0-9a-f-]{36}$/);
    expect((await readdir(path.join(state(), 'results'))).sort()).toEqual([
      'accepted.json',
      'manifest.json',
    ]);
    expect((await readManifest(root))?.files.every((f) => f.covered)).toBe(true);
    const record = JSON.parse(
      await readFile(path.join(state(), 'findings', 'rejected-run-1.json'), 'utf8'),
    );
    expect(record).toMatchObject({ attempt: 1, accepted: 1, producedBy: { client: 'claude' } });

    // Resubmit once (fixed quote): same finding merges, the new one is added; old generation removed.
    const second = await submit(
      await inbox(packet, 'run-1', ['Always use npm.', 'Never use npm.']),
    );
    expect(second).toMatchObject({
      ok: true,
      attempt: 2,
      accepted: 2,
      added: 1,
      updated: 1,
      total: 2,
    });
    expect(await readlink(path.join(state(), 'results'))).not.toBe(link);
    expect((await readdir(state())).filter((n) => n.startsWith('results-gen-'))).toHaveLength(1);
    // A third submission of the same run is refused and changes nothing.
    const third = await submit(await inbox(packet, 'run-1', ['Always use npm.']));
    expect(third).toMatchObject({ ok: false, reason: 'resubmit-limit' });
    expect(await readAcceptedFindings(root)).toHaveLength(2);

    // Another host reporting the same finding: hosts merge; unreported findings carry forward.
    const codex = await submit(await inbox(packet, 'run-2', ['Always use npm.'], 'Codex'));
    expect(codex).toMatchObject({ ok: true, updated: 1, carriedForward: 1, total: 2 });
    const stored = await readAcceptedFindings(root);
    expect(stored.map((f) => f.hosts)).toContainEqual(['claude', 'codex']);
    expect((await readManifest(root))?.runIds).toEqual(['run-1', 'run-2']);
  });

  it('writes nothing for a run-level rejection', async () => {
    const packet = await packetFor(AGENTS);
    await writePacket(root, packet);
    const json = {
      ...(await inbox(packet, 'run-1', ['Always use npm.'])),
      packetId: 'f'.repeat(64),
    };
    expect(await submit(json)).toMatchObject({ ok: false, reason: 'packet-mismatch' });
    expect(await readdir(state())).not.toContain('results');
    expect(await readdir(state())).not.toContain('.submit.lock');
  });

  it('refuses to run while another submit holds the lock', async () => {
    const packet = await packetFor(AGENTS);
    await writePacket(root, packet);
    await writeFile(path.join(state(), '.submit.lock'), '1\n');
    await expect(submit(await inbox(packet, 'run-1', ['Always use npm.']))).rejects.toThrow(
      'another `analyze submit` is running',
    );
  });

  it('keeps the old results live when publishing fails', async () => {
    const packet = await packetFor(AGENTS);
    await writePacket(root, packet);
    await submit(await inbox(packet, 'run-1', ['Always use npm.']));
    const before = await readlink(path.join(state(), 'results'));
    // A planted symlink as the findings dir makes the run record write fail after validation.
    await rm(path.join(state(), 'findings'), { recursive: true });
    execFileSync('ln', ['-s', root, path.join(state(), 'findings')]);
    await expect(submit(await inbox(packet, 'run-2', ['Never use npm.']))).rejects.toThrow();
    expect(await readlink(path.join(state(), 'results'))).toBe(before);
    expect(await readAcceptedFindings(root)).toHaveLength(1);
  });
});
