// Seeds host-AI findings into a materialized `conflicts-basic` fixture through the real H3 path
// (analyze prepare → submit, validated against the files), so the viewer has data for
// `pnpm ui-check`, `pnpm shots` and tests. Node-only test helper.
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { preparePacket, SnapshotSource } from '../analysis/packet';
import type { PacketIndex } from '../analysis/schema';
import { TOOL_VERSION } from '../analysis/version';
import {
  loadShippedRubrics,
  type SubmitResult,
  submitFindings,
  writePacket,
} from '../server/node/analysis-store';
import { LocalFileSource } from '../server/node/local-file-source';

type Role = 'a' | 'b' | 'context';
interface Cite {
  path: string;
  quote: string;
  role: Role;
}

/** The seeded findings (verbatim quotes from `fixtures/conflicts-basic`). */
export const SEEDED_FINDINGS = [
  {
    kind: 'contradiction',
    severity: 'error',
    title: 'CLAUDE.md says always use npm; AGENTS.md says never use npm',
    rationale:
      'Claude Code reads CLAUDE.md and is told to use npm for installs and scripts, while Codex and Cursor read AGENTS.md, which forbids npm and asks for pnpm. The same repo gives opposite package-manager rules per client.',
    clients: ['claude', 'codex', 'cursor'],
    rubricRefs: ['cross-client/contradictory-directives@2', 'cross-client/client-divergence@2'],
    confidence: 0.9,
    citations: [
      {
        path: 'CLAUDE.md',
        quote: 'Always use npm to install dependencies and to run scripts.',
        role: 'a',
      },
      {
        path: 'AGENTS.md',
        quote: 'Never use npm, use pnpm for every install and script.',
        role: 'b',
      },
    ],
  },
  {
    kind: 'duplicate',
    severity: 'warning',
    title: 'House-style rule repeats the AGENTS.md tooling list',
    rationale:
      'Cursor loads the always-apply house-style rule together with AGENTS.md, so the same three directives reach the model twice; the copies will drift when only one is edited.',
    clients: ['cursor'],
    rubricRefs: ['cross-client/duplicated-guidance@2'],
    confidence: 0.8,
    citations: [
      {
        path: 'AGENTS.md',
        quote: 'Run the full check suite before every commit and keep it green.',
        role: 'a',
      },
      {
        path: '.cursor/rules/house-style.mdc',
        quote: 'Run the full check suite before every commit and keep it green.',
        role: 'b',
      },
    ],
  },
  {
    kind: 'duplicate',
    severity: 'info',
    title: 'Claude and Cursor keep near-identical release-notes skills',
    rationale:
      'Both descriptions say they draft notes from merged pull requests and commit history. No single client is documented to load both folders, so this is guidance kept twice (it can drift), not activation ambiguity.',
    clients: ['claude', 'cursor'],
    rubricRefs: ['cross-client/duplicated-guidance@2'],
    confidence: 0.7,
    citations: [
      {
        path: '.cursor/skills/release-notes/SKILL.md',
        quote:
          'Draft release notes from merged pull requests and commit history for the next version.',
        role: 'a',
      },
      {
        path: '.claude/skills/changelog-writer/SKILL.md',
        quote:
          'Draft changelog entries from merged pull requests and commit history for the next release.',
        role: 'b',
      },
    ],
  },
  {
    kind: 'duplicate',
    severity: 'info',
    title: 'packages/api keeps the same guidance in AGENTS.md and CLAUDE.md',
    rationale:
      'Both files describe the API package with identical text; edit one and the clients diverge.',
    clients: ['claude', 'codex', 'cursor'],
    rubricRefs: ['cross-client/duplicated-guidance@2'],
    confidence: 0.6,
    citations: [
      {
        path: 'packages/api/AGENTS.md',
        quote: 'The API package exposes the HTTP handlers for the service.',
        role: 'a',
      },
      {
        path: 'packages/api/CLAUDE.md',
        quote: 'The API package exposes the HTTP handlers for the service.',
        role: 'b',
      },
    ],
  },
  {
    kind: 'unclear-activation',
    severity: 'info',
    title: 'When should answers be short?',
    rationale:
      'The directive has no trigger or scope, so the model cannot tell whether it applies to code review, planning or chat.',
    clients: ['claude'],
    rubricRefs: ['cross-client/unclear-or-dangling@2'],
    confidence: 0.4,
    citations: [
      {
        path: 'CLAUDE.md',
        quote: 'Prefer short answers and show the commands you ran.',
        role: 'a',
      },
    ],
  },
] as const satisfies readonly {
  kind: string;
  severity: 'info' | 'warning' | 'error';
  title: string;
  rationale: string;
  clients: readonly string[];
  rubricRefs: readonly string[];
  confidence: number;
  citations: readonly Cite[];
}[];

/** File the seeded "stale" finding cites; `seedFindings({ stale: true })` edits it afterwards. */
export const STALE_PATH = 'packages/api/CLAUDE.md';

const SEED_MODELS: Readonly<Record<string, string>> = { claude: 'claude-opus-5', codex: 'gpt-6' };

/**
 * A host's findings file for `index`: the seeded findings (or only those at `only`, indices into
 * `SEEDED_FINDINGS`) with the cited files' hashes from the packet inventory.
 */
export function inboxFor(
  index: PacketIndex,
  options: { client: string; runId: string; model?: string; only?: readonly number[] },
) {
  const hashOf = (p: string) => index.inventory.find((e) => e.path === p)?.contentHash;
  const findings = options.only
    ? options.only.map((i) => SEEDED_FINDINGS[i]).filter((f) => f !== undefined)
    : SEEDED_FINDINGS;
  return {
    schemaVersion: 1,
    packetId: index.packetId,
    runId: options.runId,
    producedBy: { client: options.client, model: options.model ?? SEED_MODELS[options.client] },
    coverage: { partsRead: index.parts.map((p) => p.n) },
    findings: findings.map((f) => ({
      ...f,
      citations: f.citations.map((c) => ({ ...c, contentHash: hashOf(c.path) })),
    })),
  };
}

/**
 * Runs `analyze prepare` and two `analyze submit` runs (Claude reports all findings, Codex the
 * first one again: cross-host agreement) in `root`. With `stale`, appends a line to
 * `STALE_PATH` afterwards, so its finding and file show as stale after a rescan.
 */
export async function seedFindings(
  root: string,
  options: {
    stale?: boolean;
    now?: string /** Run id prefix (a re-run uses a new one). */;
    runPrefix?: string;
  } = {},
): Promise<SubmitResult[]> {
  const rubrics = await loadShippedRubrics();
  const prefix = options.runPrefix ?? 'seed';
  const source = new SnapshotSource(await LocalFileSource.open(root));
  const packet = await preparePacket(await LocalFileSource.open(root), {
    toolVersion: TOOL_VERSION,
    rubrics,
  });
  await writePacket(root, packet);
  const submit = (json: unknown) =>
    submitFindings(root, {
      json,
      read: (p) => source.read(p),
      rubrics,
      toolVersion: TOOL_VERSION,
      ...(options.now ? { now: options.now } : {}),
    });
  const results = [
    await submit(inboxFor(packet.index, { client: 'claude', runId: `${prefix}-claude` })),
    await submit(inboxFor(packet.index, { client: 'codex', runId: `${prefix}-codex`, only: [0] })),
  ];
  if (options.stale) {
    await appendFile(path.join(root, STALE_PATH), '\nAlso document every endpoint.\n');
  }
  return results;
}
