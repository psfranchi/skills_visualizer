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
import { loadShippedRubrics, readBaseline, readPacketIndex, writePacket } from './analysis-store';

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
    expect((await readdir(state())).sort()).toEqual(['.gitignore', 'packet', second].sort());
  });

  it('keeps the old generation live when publishing fails', async () => {
    const one = await packetFor('- Always one.\n');
    await writePacket(root, one);
    const broken = await packetFor('- Always two.\n');
    broken.parts.push({ file: 'missing-dir/part-999.md', text: 'x' });
    await expect(writePacket(root, broken)).rejects.toThrow();
    expect((await readPacketIndex(root))?.packetId).toBe(one.index.packetId);
    expect(await readdir(state())).toHaveLength(3);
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
      execFileSync('mkfifo', [path.join(state(), 'manifest.json')]);
    } catch {
      return; // mkfifo unavailable on this platform
    }
    expect(await readBaseline(root)).toBeNull();
  });
});
