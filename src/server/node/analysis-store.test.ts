import { execFileSync } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_RESULTS_BYTES } from '../../analysis/merge';
import { type Packet, preparePacket } from '../../analysis/packet';
import { MAX_NOTE_CHARS } from '../../analysis/schema';
import { MemoryFileSource } from '../../core';
import {
  acquireStateLock,
  acquireSubmitLock,
  ensureStateDir,
  loadShippedRubrics,
  MAX_STATE_FILE_BYTES,
  MAX_TRIAGE_FILE_BYTES,
  readAcceptedFindings,
  readBaseline,
  readManifest,
  readPacketIndex,
  readResults,
  readTriage,
  STATE_LOCKS,
  StateBusyError,
  type SubmitOptions,
  submitFindings,
  TriageTooLargeError,
  TriageUnreadableError,
  updateTriage,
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

async function stored() {
  const read = await readAcceptedFindings(root);
  if (read.state !== 'ok') throw new Error(`accepted.json is ${read.state}`);
  return read.findings;
}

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

  it('keeps a dismissal across a re-run (stable finding id, triage outside results)', async () => {
    const packet = await packetFor(AGENTS);
    await writePacket(root, packet);
    await submit(await inbox(packet, 'run-1', ['Always use npm.']));
    const [finding] = await stored();
    if (!finding) throw new Error('no finding');
    await updateTriage(root, { findingId: finding.id, action: 'dismiss' });
    await updateTriage(root, { findingId: finding.id, action: 'note', note: 'intended' });
    // Re-run: prepare again (same bytes) and the host reports the same finding.
    await writePacket(root, await packetFor(AGENTS));
    const again = await submit(await inbox(packet, 'run-2', ['Always use npm.'], 'codex'));
    expect(again).toMatchObject({ ok: true, updated: 1, total: 1 });
    expect((await stored()).map((f) => f.id)).toEqual([finding.id]);
    const triage = await readTriage(root);
    expect(triage).toMatchObject({
      state: 'ok',
      triage: { entries: [{ findingId: finding.id, state: 'dismissed', note: 'intended' }] },
    });
    expect((await lstat(path.join(state(), 'triage.json'))).mode & 0o077).toBe(0);
  });

  it('reads absent triage as empty and refuses to replace an unreadable one', async () => {
    expect(await readTriage(root)).toEqual({
      state: 'absent',
      triage: { schemaVersion: 1, entries: [] },
    });
    await writePacket(root, await packetFor(AGENTS));
    await writeFile(path.join(state(), 'triage.json'), '{broken');
    expect(await readTriage(root)).toEqual({ state: 'unreadable' });
    await expect(
      updateTriage(root, { findingId: 'a'.repeat(64), action: 'dismiss' }),
    ).rejects.toThrow(/unreadable/);
    expect(await readFile(path.join(state(), 'triage.json'), 'utf8')).toBe('{broken');
  });

  it('refuses a triage write that would outgrow the store (many long CJK notes); the file stays readable', async () => {
    await writePacket(root, await packetFor(AGENTS));
    const note = '漢'.repeat(MAX_NOTE_CHARS);
    const at = '2026-12-11T10:00:00.000Z';
    const entries = [];
    let bytes = 60;
    for (let i = 0; bytes < MAX_TRIAGE_FILE_BYTES - 4000; i++) {
      const entry = { findingId: i.toString(16).padStart(64, '0'), state: 'open', note, at };
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      entries.push(entry);
    }
    entries.pop();
    const file = path.join(state(), 'triage.json');
    await writeFile(file, `${JSON.stringify({ schemaVersion: 1, entries })}\n`);
    const before = await readFile(file, 'utf8');
    await expect(
      updateTriage(root, { findingId: 'f'.repeat(64), action: 'note', note }),
    ).rejects.toBeInstanceOf(TriageTooLargeError);
    expect(await readFile(file, 'utf8')).toBe(before);
    expect((await readTriage(root)).state).toBe('ok');
    // A write that still fits (a decision without a note) goes through.
    await updateTriage(root, { findingId: 'f'.repeat(64), action: 'dismiss' });
    const read = await readTriage(root);
    expect(read.state === 'ok' && read.triage.entries.length).toBe(entries.length + 1);
    expect(MAX_TRIAGE_FILE_BYTES).toBeLessThan(MAX_STATE_FILE_BYTES);

    // A store already above the write cap (still readable) can be shrunk, never grown.
    const over = [
      ...entries,
      ...entries.slice(0, 40).map((e) => ({ ...e, findingId: `e${e.findingId.slice(1)}` })),
    ];
    await writeFile(file, `${JSON.stringify({ schemaVersion: 1, entries: over })}\n`);
    expect((await readFile(file)).byteLength).toBeGreaterThan(MAX_TRIAGE_FILE_BYTES);
    await expect(
      updateTriage(root, { findingId: 'd'.repeat(64), action: 'dismiss' }),
    ).rejects.toBeInstanceOf(TriageTooLargeError);
    const target = over[0]?.findingId ?? '';
    await updateTriage(root, { findingId: target, action: 'note', note: '' });
    const shrunk = await readTriage(root);
    expect(shrunk.state === 'ok' && shrunk.triage.entries.some((e) => e.findingId === target)).toBe(
      false,
    );
  });

  it('reports a rejected state directory as unreadable (never a server error)', async () => {
    const elsewhere = await mkdtemp(path.join(tmpdir(), 'sv-elsewhere-'));
    await rm(state(), { recursive: true, force: true });
    execFileSync('ln', ['-s', elsewhere, state()]);
    await expect(
      updateTriage(root, { findingId: 'a'.repeat(64), action: 'dismiss' }),
    ).rejects.toBeInstanceOf(TriageUnreadableError);
    expect((await readTriage(root)).state).toBe('unreadable');
    await rm(elsewhere, { recursive: true, force: true });
  });

  it('waits for the file lock another process holds, then gives up with StateBusyError', async () => {
    await writePacket(root, await packetFor(AGENTS));
    const lock = path.join(state(), '.triage.lock');
    await writeFile(lock, 'other-process\n');
    await expect(
      updateTriage(root, { findingId: 'a'.repeat(64), action: 'accept' }, { lockWaitMs: 200 }),
    ).rejects.toBeInstanceOf(StateBusyError);
    const pending = updateTriage(
      root,
      { findingId: 'a'.repeat(64), action: 'accept' },
      { lockWaitMs: 2000 },
    );
    setTimeout(() => void rm(lock, { force: true }), 100);
    await pending;
    const read = await readTriage(root);
    expect(read.state === 'ok' && read.triage.entries.map((e) => e.state)).toEqual(['accepted']);
    expect(await readdir(state())).not.toContain('.triage.lock');
  });

  it('serializes concurrent triage writes (no lost update)', async () => {
    await writePacket(root, await packetFor(AGENTS));
    const ids = ['a', 'b', 'c', 'd'].map((c) => c.repeat(64));
    await Promise.all(ids.map((id) => updateTriage(root, { findingId: id, action: 'accept' })));
    const read = await readTriage(root);
    expect(read.state === 'ok' && read.triage.entries.map((e) => e.findingId).sort()).toEqual(ids);
  });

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
    expect(await stored()).toHaveLength(2);

    // Another host reporting the same finding: hosts merge; unreported findings carry forward.
    const codex = await submit(await inbox(packet, 'run-2', ['Always use npm.'], 'Codex'));
    expect(codex).toMatchObject({ ok: true, updated: 1, carriedForward: 1, total: 2 });
    expect((await stored()).map((f) => f.hosts)).toContainEqual(['claude', 'codex']);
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

  it.each([
    ['corrupt', '{not json'],
    ['schema-invalid', '{"schemaVersion":1,"findings":[{"id":"x"}]}'],
    ['oversized', ' '.repeat(16 * 1024 * 1024 + 1)],
  ])('refuses to overwrite %s stored findings; old results stay intact', async (_name, text) => {
    const packet = await packetFor(AGENTS);
    await writePacket(root, packet);
    await submit(await inbox(packet, 'run-1', ['Always use npm.']));
    const live = await readlink(path.join(state(), 'results'));
    const file = path.join(state(), live, 'accepted.json');
    await rm(file);
    await writeFile(file, text, { mode: 0o600 });
    expect(await readAcceptedFindings(root)).toEqual({ state: 'unreadable' });
    const result = await submit(await inbox(packet, 'run-2', ['Never use npm.']));
    expect(result).toMatchObject({ ok: false, reason: 'results-unreadable' });
    expect(await readlink(path.join(state(), 'results'))).toBe(live);
    expect((await readFile(file, 'utf8')).length).toBe(text.length);
    expect(await readdir(path.join(state(), 'findings'))).not.toContain('rejected-run-2.json');
  });

  it('readResults reads manifest and findings from one generation (H5)', async () => {
    expect(await readResults(root)).toEqual({ state: 'absent' });
    const packet = await packetFor(AGENTS);
    await writePacket(root, packet);
    await submit(await inbox(packet, 'run-1', ['Always use npm.']));
    const first = await readResults(root);
    expect(first).toMatchObject({ state: 'ok', manifest: { runIds: ['run-1'] } });
    if (first.state !== 'ok') throw new Error('expected results');
    expect(first.findings).toEqual(await stored());
    expect(first.manifest).toEqual(await readManifest(root));
    // A second submit switches the generation; both files come from the new one.
    await submit(await inbox(packet, 'run-2', ['Never use npm.']));
    const second = await readResults(root);
    if (second.state !== 'ok') throw new Error('expected results');
    expect(second.manifest.runIds).toEqual(['run-1', 'run-2']);
    expect(second.findings.some((f) => f.runIds.includes('run-2'))).toBe(true);
    // Either file corrupt → the pair is unreadable (not absent, not half of it).
    const live = await readlink(path.join(state(), 'results'));
    const manifest = path.join(state(), live, 'manifest.json');
    await rm(manifest);
    await writeFile(manifest, '{not json', { mode: 0o600 });
    expect(await readResults(root)).toEqual({ state: 'unreadable' });
  });

  it('a plain (non-generation) results directory is unreadable, never read', async () => {
    await ensureStateDir(root);
    expect(await readResults(root)).toEqual({ state: 'absent' });
    await mkdir(path.join(state(), 'results'), { mode: 0o700 });
    await writeFile(path.join(state(), 'results', 'manifest.json'), '{}', { mode: 0o600 });
    await writeFile(path.join(state(), 'results', 'accepted.json'), '{}', { mode: 0o600 });
    expect(await readResults(root)).toEqual({ state: 'unreadable' });
  });

  it('reports absent results as absent, not unreadable', async () => {
    expect(await readAcceptedFindings(root)).toEqual({ state: 'absent' });
    await writePacket(root, await packetFor(AGENTS));
    expect(await readAcceptedFindings(root)).toEqual({ state: 'absent' });
  });

  it('caps the stored file below the read cap', async () => {
    const packet = await packetFor(AGENTS);
    await writePacket(root, packet);
    const result = await submit(await inbox(packet, 'run-1', ['Always use npm.']));
    const live = await readlink(path.join(state(), 'results'));
    const size = (await lstat(path.join(state(), live, 'accepted.json'))).size;
    expect(result).toMatchObject({ ok: true, evicted: 0 });
    expect(size).toBeLessThan(MAX_RESULTS_BYTES);
    expect(MAX_RESULTS_BYTES).toBeLessThan(MAX_STATE_FILE_BYTES);
  });

  it('counts the attempt before publishing, and refuses an over-limit run before reading files', async () => {
    const packet = await packetFor(AGENTS);
    await writePacket(root, packet);
    // An invalid manifest (empty toolVersion) makes the publish step throw after validation.
    await expect(
      submit(await inbox(packet, 'run-1', ['Always use npm.']), { toolVersion: '' }),
    ).rejects.toThrow();
    expect(await readdir(state())).not.toContain('results');
    const record = path.join(state(), 'findings', 'rejected-run-1.json');
    expect(JSON.parse(await readFile(record, 'utf8')).attempt).toBe(1);
    expect(await submit(await inbox(packet, 'run-1', ['Always use npm.']))).toMatchObject({
      ok: true,
      attempt: 2,
    });
    let reads = 0;
    const files = source();
    const refused = await submit(await inbox(packet, 'run-1', ['Always use npm.']), {
      read: (p) => {
        reads++;
        return files.read(p);
      },
    });
    expect(refused).toMatchObject({ ok: false, reason: 'resubmit-limit' });
    expect(reads).toBe(0);
  });

  describe('state locks (no automatic recovery)', () => {
    const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const lockPath = (name: string) => path.join(state(), name);

    it('never removes a lock whose holder is alive (busy)', async () => {
      await writePacket(root, await packetFor(AGENTS));
      const lock = lockPath('.submit.lock');
      await writeFile(lock, `pid:${process.pid} live\n`, { mode: 0o600 });
      await utimes(lock, old, old);
      await expect(acquireSubmitLock(root)).rejects.toBeInstanceOf(StateBusyError);
      expect(await readFile(lock, 'utf8')).toBe(`pid:${process.pid} live\n`);
    });

    it('does not remove an old lock whose holder pid is dead; the message says how to recover', async () => {
      await writePacket(root, await packetFor(AGENTS));
      const lock = lockPath('.submit.lock');
      await writeFile(lock, 'pid:999999999 crashed\n', { mode: 0o600 });
      await utimes(lock, old, old);
      const error = await acquireSubmitLock(root).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StateBusyError);
      expect((error as Error).message).toContain(lock);
      expect((error as Error).message).toContain('holder pid 999999999 is not running');
      expect((error as Error).message).toContain('delete');
      expect(await readFile(lock, 'utf8')).toBe('pid:999999999 crashed\n');
    });

    it.each([
      ['submit', STATE_LOCKS.submit],
      ['triage', STATE_LOCKS.triage],
    ] as const)(
      'gives a free %s lock to exactly one of two concurrent takers',
      async (_n, name) => {
        await writePacket(root, await packetFor(AGENTS));
        const results = await Promise.allSettled([
          acquireStateLock(root, name),
          acquireStateLock(root, name),
        ]);
        const won = results.filter((r) => r.status === 'fulfilled');
        const lost = results.filter((r) => r.status === 'rejected');
        expect(won).toHaveLength(1);
        expect(lost).toHaveLength(1);
        expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(StateBusyError);
        await (won[0] as PromiseFulfilledResult<() => Promise<void>>).value();
      },
    );

    it('releases only a lock that still holds its own token', async () => {
      await writePacket(root, await packetFor(AGENTS));
      const lock = lockPath('.submit.lock');
      const release = await acquireSubmitLock(root);
      await rm(lock);
      await writeFile(lock, 'successor\n', { mode: 0o600 });
      await release();
      expect(await readFile(lock, 'utf8')).toBe('successor\n');
      await rm(lock);
    });

    it('can be taken again after release', async () => {
      await writePacket(root, await packetFor(AGENTS));
      for (const name of Object.values(STATE_LOCKS)) {
        const first = await acquireStateLock(root, name);
        await expect(acquireStateLock(root, name)).rejects.toBeInstanceOf(StateBusyError);
        await first();
        expect(await readdir(state())).not.toContain(name);
        const second = await acquireStateLock(root, name);
        await second();
      }
    });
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
    expect(await stored()).toHaveLength(1);
  });
});
