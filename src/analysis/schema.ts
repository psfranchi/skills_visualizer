// Host-AI analysis contracts (docs/host-ai-plan.md §4). Pure: zod only, no node:* imports.
import { z } from 'zod';
import { NODE_KINDS, normalizeRepoPath, SCHEMA_VERSION, SEVERITIES, SpanSchema } from '../core';
import { ENGINES } from '../scanner/engine';

export const ANALYSIS_SCHEMA_VERSION = SCHEMA_VERSION;

/** v1 host clients whose loading rules are modelled. */
export const CLIENTS = ['claude', 'codex', 'cursor'] as const;
/** Rubric owners: host clients plus the shared Agent Skills format and cross-client rules. */
export const RUBRIC_CLIENTS = [...CLIENTS, 'agentskills', 'cross-client'] as const;

export const INCLUSIONS = ['full', 'sections', 'directives', 'omitted'] as const;
export const INVENTORY_FLAGS = [
  'secret-bearing',
  'redacted-spans',
  'suspicious-instructions',
  'too-large',
] as const;
export const PAIR_REASONS = [
  'same-stack',
  'shadowed-name',
  'overlapping-applies-to',
  'similar-skill-descriptions',
  'opposing-directives',
  'near-duplicate',
  'explicit-reference',
] as const;
export const FINDING_KINDS = [
  'conflict',
  'contradiction',
  'duplicate',
  'activation-ambiguity',
  'client-divergence',
  'unclear-activation',
  'dangling-intent',
] as const;
export const CITATION_ROLES = ['a', 'b', 'context'] as const;
export const FINDING_STATES = ['current', 'stale', 'stale-rubric'] as const;
/**
 * User triage of a finding (H4): `accepted` / `dismissed` decide it; `open` keeps only a note.
 * Dismissed findings stay hidden on re-run while their id is unchanged.
 */
export const TRIAGE_STATES = ['open', 'accepted', 'dismissed'] as const;
/** What `POST /api/triage` may do to one finding. */
export const TRIAGE_ACTIONS = ['accept', 'dismiss', 'reopen', 'note'] as const;
/** Longest triage note (characters). */
export const MAX_NOTE_CHARS = 2000;

export const MAX_FINDINGS = 300;
export const MAX_CITATIONS = 6;
export const MAX_QUOTE_CHARS = 600;
export const MAX_TITLE_CHARS = 120;
export const MAX_RATIONALE_CHARS = 2000;
export const MAX_RUBRIC_REFS = 16;
/** Manifest coverage rules (H5): see `ManifestSchema.coverageVersion`. */
export const COVERAGE_VERSION = 2 as const;
export const MAX_HOSTS = 16;
/** Per-run reports kept on one finding (newest last). */
export const MAX_REPORTS = 64;
/** Upper bound for per-repo lists (inventory, stacks, pairs, files, triage entries, ...). */
export const MAX_LIST_ENTRIES = 10_000;
/** Upper bound for packet parts and part-index lists. */
export const MAX_PARTS = 1000;
export const MAX_ID_CHARS = 512;

const SchemaVersion = z.literal(ANALYSIS_SCHEMA_VERSION);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const Count = z.number().int().nonnegative();
const ShortText = z.string().min(1).max(200);
/** Graph node ids (`instruction:CLAUDE.md`). */
const NodeId = z.string().min(1).max(MAX_ID_CHARS);
const PartIndexList = z.array(Count).max(MAX_PARTS);
/**
 * Ids that end up in file names (`inbox/<runId>.json`): 1-64 chars of `[A-Za-z0-9_-]`; no
 * separators, dots, or colons. A compact UTC stamp works as a runId (`20261211T100000Z-ab12`);
 * a raw ISO timestamp (`2026-12-11T10:00:00Z`) does not.
 */
export const SafeIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const SafeId = SafeIdSchema;
/** `"claude/memory-hierarchy@1"`: rubric id / rule id @ rubric version. */
const RubricRef = z
  .string()
  .max(200)
  .regex(/^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)+@[1-9][0-9]*$/);
const IsoDateTime = z.iso.datetime({ offset: true });

function repoPathString(allowRoot: boolean) {
  return z
    .string()
    .min(1)
    .max(4096)
    .refine((value) => {
      try {
        const normalized = normalizeRepoPath(value);
        return normalized === value && (allowRoot || normalized !== '.');
      } catch {
        return false;
      }
    }, 'Expected a normalized repo-relative path');
}

/** Canonical repo-relative POSIX path (already normalized; never `.`, absolute, or `..`). */
export const RepoPathStringSchema = repoPathString(false);
/** Canonical repo-relative POSIX directory; `.` is the repo root. Never absolute or `..`. */
export const RepoDirStringSchema = repoPathString(true);

// --- Rubrics -----------------------------------------------------------------

export const RubricRefSchema = z.object({
  id: ShortText,
  client: z.enum(RUBRIC_CLIENTS),
  version: z.number().int().positive(),
  hash: Sha256,
});

/** A rubric's or rule's verification date, or `unverified` (H6: never assert unverified facts). */
export const VerifiedAtSchema = z.union([z.iso.date(), z.literal('unverified')]);

/** H6: strict (unknown keys rejected), since overrides from the repo use the same format. */
export const RubricFrontmatterSchema = z
  .object({
    schemaVersion: SchemaVersion,
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
    client: z.enum(RUBRIC_CLIENTS),
    version: z.number().int().positive(),
    verifiedAt: VerifiedAtSchema,
    sources: z
      .array(z.object({ title: ShortText, url: z.url({ protocol: /^https$/ }).max(2000) }).strict())
      .min(1)
      .max(32),
    /** Model-behaviour notes; advisory only, never a loading rule. */
    models: z
      .array(z.object({ match: ShortText, note: z.string().min(1).max(1000) }).strict())
      .max(32)
      .optional(),
  })
  .strict();

// --- Packet index --------------------------------------------------------------

export const InventoryEntrySchema = z.object({
  path: RepoPathStringSchema,
  nodeId: NodeId,
  kind: z.enum(NODE_KINDS),
  engine: z.enum(ENGINES),
  contentHash: Sha256,
  bytes: Count,
  tokensEst: Count,
  inclusion: z.enum(INCLUSIONS),
  omittedReason: z.string().max(500).optional(),
  flags: z.array(z.enum(INVENTORY_FLAGS)).max(INVENTORY_FLAGS.length),
  /**
   * H5: for each block that lays the file out for reading (the full text, the directives
   * excerpt, or each section), the parts holding that exact block. Pair excerpts of a larger
   * file are not listed: reading only an excerpt does not cover the file. Absent on packets
   * written before H5 and on omitted files.
   */
  layoutParts: z.array(z.array(Count).max(MAX_PARTS)).max(MAX_PARTS).optional(),
});

export const ContextStackSchema = z.object({
  client: z.enum(CLIENTS),
  /** Repo-relative directory the stack applies at (`.` = root). */
  dir: RepoDirStringSchema,
  /**
   * Whether this order is a documented precedence (false: the tool's listing order only). Set by
   * H2.5 packets so `index.json` carries the same caveat as part 0.
   */
  orderVerified: z.boolean().optional(),
  /** Ordered by precedence (H2.5) when `orderVerified`; otherwise listing order. */
  nodeIds: z.array(NodeId).max(MAX_PARTS),
});

// --- Effective context (H2.5, `context` CLI / `GET /api/context`) ----------------------

/** What a layer is: an instruction file, an `@import`, a Codex override, a rule, or a skill. */
export const CONTEXT_LAYER_KINDS = ['instruction', 'import', 'override', 'rule', 'skill'] as const;
/** Why the layer is in the stack. */
export const CONTEXT_ACTIVATIONS = [
  'directory',
  'import',
  'always-apply',
  'apply-to-specific-files',
  'apply-intelligently',
  'apply-manually',
  'on-demand',
] as const;
/**
 * `always`: in context whenever the client works in the directory. `conditional`: only when a
 * trigger fires (matching file, description, mention, on-demand skill). `excluded`: present on
 * disk but not loaded here (replaced, empty, or beyond a size cap); kept so the UI can show it.
 */
export const CONTEXT_LOADS = ['always', 'conditional', 'excluded'] as const;

const DocRef = z.string().min(1).max(200);
const Note = z.string().min(1).max(500);

export const ContextLayerSchema = z.object({
  path: RepoPathStringSchema,
  /** Graph node, when the file is one (Codex overrides, `.claude/rules` and some imports are not). */
  nodeId: NodeId.optional(),
  kind: z.enum(CONTEXT_LAYER_KINDS),
  activation: z.enum(CONTEXT_ACTIVATIONS),
  load: z.enum(CONTEXT_LOADS),
  /** True only when docs/supported-formats.md states this loading fact; never assumed. */
  verified: z.boolean(),
  /** Skills only: whether discovery at this root/scope is documented (activation never is). */
  discoveryVerified: z.boolean().optional(),
  /** Where the fact (or the nearest documented surface) comes from, e.g. `docs/supported-formats.md#claude`. */
  docRef: DocRef,
  note: Note.optional(),
  /** For `import` layers: the file whose `@path` pulled this one in. */
  importedFrom: RepoPathStringSchema.optional(),
  /** Raw bytes counted toward a size cap (Codex project docs). */
  bytes: Count.optional(),
});

export const ContextResponseSchema = z.object({
  schemaVersion: SchemaVersion,
  client: z.enum(CLIENTS),
  /** Repo-relative directory the client is working in (`.` = root). */
  dir: RepoDirStringSchema,
  /** Ordered by precedence as far as documented (see `order`); later layers are more specific. */
  layers: z.array(ContextLayerSchema).max(MAX_LIST_ENTRIES),
  /** Whether the relative order of the layers is documented. */
  order: z.object({ verified: z.boolean(), docRef: DocRef, note: Note }),
  /** Stack-level caveats (unmodelled settings, skipped imports, caps). */
  notes: z.array(Note).max(100),
});

/** A client's aggregate over every computed stack (`none`: in no stack of that client). */
export const CONTEXT_MATRIX_LOADS = [...CONTEXT_LOADS, 'none'] as const;

export const ContextMatrixCellSchema = z.object({
  /** Strongest load over all directories: always > conditional > excluded > none. */
  load: z.enum(CONTEXT_MATRIX_LOADS),
  /** Every layer at that load is documented (always false for `none`). */
  verified: z.boolean(),
  /** Directories (of the response's `dirs`) whose stack has the file at that load. */
  dirs: Count,
  /** First note of an unverified layer at that load, when none is verified. */
  note: Note.optional(),
});

export const ContextMatrixRowSchema = z.object({
  path: RepoPathStringSchema,
  nodeId: NodeId.optional(),
  kind: z.enum(CONTEXT_LAYER_KINDS),
  /** File size from the listing (or a read); absent when unknown. */
  bytes: Count.optional(),
  cells: z.object({
    claude: ContextMatrixCellSchema,
    codex: ContextMatrixCellSchema,
    cursor: ContextMatrixCellSchema,
  }),
});

/** `GET /api/context/matrix`: which client loads which agent file, over every stack directory. */
export const ContextMatrixResponseSchema = z.object({
  schemaVersion: SchemaVersion,
  /** Directories whose stacks were computed (`contextDirs`), sorted. */
  dirs: z.array(RepoDirStringSchema).max(MAX_LIST_ENTRIES),
  rows: z.array(ContextMatrixRowSchema).max(MAX_LIST_ENTRIES),
  /** Whether the relative order of each client's layers is documented. */
  orderVerified: z.object({ claude: z.boolean(), codex: z.boolean(), cursor: z.boolean() }),
  /** Partial: rows were cut at the list limit, or the directory list reached its cap. */
  truncated: z.boolean(),
});

export const PairSchema = z.object({
  id: SafeId,
  a: NodeId,
  b: NodeId,
  score: z.number().nonnegative(),
  reasons: z.array(z.enum(PAIR_REASONS)).min(1).max(PAIR_REASONS.length),
  part: Count,
});

export const PacketPartSchema = z.object({
  n: Count,
  file: z.string().regex(/^part-\d{3}\.md$/),
  tokensEst: Count,
  paths: z.array(RepoPathStringSchema).max(MAX_LIST_ENTRIES),
  pairIds: z.array(SafeId).max(MAX_LIST_ENTRIES),
});

export const PacketIndexSchema = z.object({
  schemaVersion: SchemaVersion,
  /** sha256 of all packet inputs. */
  packetId: Sha256,
  toolVersion: ShortText,
  budgetTokens: z.number().int().positive(),
  rubrics: z.array(RubricRefSchema).max(MAX_PARTS),
  inventory: z.array(InventoryEntrySchema).max(MAX_LIST_ENTRIES),
  stacks: z.array(ContextStackSchema).max(MAX_LIST_ENTRIES),
  pairs: z.array(PairSchema).max(MAX_LIST_ENTRIES),
  parts: z.array(PacketPartSchema).min(1).max(MAX_PARTS),
});

// --- Findings ------------------------------------------------------------------

export const CitationInSchema = z.object({
  path: RepoPathStringSchema,
  contentHash: Sha256,
  /** Verbatim text from the file; the validator resolves it to offsets. */
  quote: z.string().min(1).max(MAX_QUOTE_CHARS),
  lineHint: z.number().int().positive().optional(),
  role: z.enum(CITATION_ROLES),
});

export const FindingInSchema = z.object({
  kind: z.enum(FINDING_KINDS),
  severity: z.enum(SEVERITIES),
  title: z.string().min(1).max(MAX_TITLE_CHARS),
  rationale: z.string().max(MAX_RATIONALE_CHARS),
  /**
   * Real host clients the finding affects (`claude | codex | cursor`). `agentskills` and
   * `cross-client` are rubric namespaces, not clients: cite them via `rubricRefs`.
   */
  clients: z.array(z.enum(CLIENTS)).min(1).max(CLIENTS.length),
  rubricRefs: z.array(RubricRef).max(MAX_RUBRIC_REFS),
  pairId: SafeId.optional(),
  citations: z.array(CitationInSchema).min(1).max(MAX_CITATIONS),
  confidence: z.number().min(0).max(1),
});

/**
 * What the host model writes to `.skills-visualizer/findings/inbox/<runId>.json`. The envelope
 * is strict; `findings` items are left as `unknown` so one bad item does not reject the whole
 * run. Use `parseFindingsIn` to validate each item with `FindingInSchema`.
 */
export const FindingsInSchema = z.object({
  schemaVersion: SchemaVersion,
  packetId: Sha256,
  runId: SafeId,
  producedBy: z.object({
    client: ShortText,
    /** Self-reported; never trusted. */
    model: ShortText.optional(),
  }),
  coverage: z.object({ partsRead: PartIndexList }),
  findings: z.array(z.unknown()).max(MAX_FINDINGS),
});

export type FindingsInEnvelope = Omit<z.infer<typeof FindingsInSchema>, 'findings'>;
export type FindingItemResult =
  | { index: number; ok: true; finding: FindingIn; warnings: string[] }
  | { index: number; ok: false; issues: z.ZodError['issues']; warnings: string[] };
export type ParseFindingsInResult =
  | { ok: true; envelope: FindingsInEnvelope; items: FindingItemResult[] }
  | { ok: false; issues: z.ZodError['issues'] };

/** Keys the schemas would silently strip, as paths (`extra`, `citations.0.extra`). */
function unknownFindingKeys(item: unknown): string[] {
  if (!isRecord(item)) return [];
  const warnings = Object.keys(item).filter((key) => !(key in FindingInSchema.shape));
  if (Array.isArray(item.citations)) {
    item.citations.forEach((citation, i) => {
      if (!isRecord(citation)) return;
      for (const key of Object.keys(citation)) {
        if (!(key in CitationInSchema.shape)) warnings.push(`citations.${i}.${key}`);
      }
    });
  }
  return warnings;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate an inbox file: the envelope must pass `FindingsInSchema`; each finding is then
 * checked on its own, so invalid items are reported (with their index) instead of rejecting the
 * run. Unknown keys in an item are stripped and listed as non-fatal `warnings`.
 */
export function parseFindingsIn(json: unknown): ParseFindingsInResult {
  const envelope = FindingsInSchema.safeParse(json);
  if (!envelope.success) return { ok: false, issues: envelope.error.issues };
  const { findings, ...rest } = envelope.data;
  const items = findings.map((item, index): FindingItemResult => {
    const warnings = unknownFindingKeys(item);
    const parsed = FindingInSchema.safeParse(item);
    return parsed.success
      ? { index, ok: true, finding: parsed.data, warnings }
      : { index, ok: false, issues: parsed.error.issues, warnings };
  });
  return { ok: true, envelope: rest, items };
}

export const AcceptedCitationSchema = CitationInSchema.extend({
  nodeId: NodeId,
  /** UTF-16 offsets into the BOM-stripped text, same convention as `SpanSchema`. */
  start: SpanSchema,
  end: SpanSchema,
}).refine(
  ({ start, end }) =>
    end.offset >= start.offset &&
    (end.line > start.line || (end.line === start.line && end.column >= start.column)),
  { message: 'Citation end must not precede start', path: ['end'] },
);

export const AcceptedFindingSchema = FindingInSchema.extend({
  /** sha256 of kind + sorted resolved spans + rubricRefs; stable across runs. */
  id: Sha256,
  citations: z.array(AcceptedCitationSchema).min(1).max(MAX_CITATIONS),
  validatedAt: IsoDateTime,
  runIds: z.array(SafeId).min(1).max(MAX_LIST_ENTRIES),
  /**
   * Host clients that reported this finding, as each run declared itself (`producedBy.client`,
   * lower-cased). Self-declared and unverified: the UI must label agreement as self-reported.
   */
  hosts: z.array(ShortText).min(1).max(MAX_HOSTS),
  /** One entry per run that reported this finding: self-declared client and model, run, time. */
  reports: z
    .array(
      z.object({
        host: ShortText,
        model: ShortText.optional(),
        runId: SafeId,
        at: IsoDateTime,
        selfReported: z.literal(true),
      }),
    )
    .max(MAX_REPORTS)
    .optional(),
  /**
   * H5: the rubrics (`id`, `version`, file `hash`) the cited refs named when the finding was last
   * validated, so a rubric edited without a version bump makes it `stale-rubric` even after a
   * later analysis that did not report it again. Absent on findings stored before H5.
   */
  rubricHashes: z
    .array(z.object({ id: ShortText, version: z.number().int().positive(), hash: Sha256 }))
    .max(MAX_RUBRIC_REFS)
    .optional(),
  state: z.enum(FINDING_STATES),
});

/** `.skills-visualizer/findings/accepted.json`. */
export const AcceptedFindingsSchema = z.object({
  schemaVersion: SchemaVersion,
  findings: z.array(AcceptedFindingSchema).max(MAX_LIST_ENTRIES),
});

/**
 * Why `analyze submit` rejected a whole run (`run`) or one finding. Enumerated with their
 * meaning in docs/host-ai-plan.md (H3 as built). Reason details never echo repo or host text.
 */
export const RUN_REJECTION_REASONS = [
  'too-large',
  'invalid-json',
  'invalid-envelope',
  'no-packet',
  'packet-mismatch',
  'unknown-part',
  'resubmit-limit',
  'results-unreadable',
  'rubrics-changed',
] as const;
export const FINDING_REJECTION_REASONS = [
  'invalid-finding',
  'suspicious-text',
  'unsafe-text',
  'unknown-pair',
  'unknown-rubric-ref',
  'secret-path',
  'unknown-path',
  'not-packed',
  'not-verbatim',
  'not-read',
  'hash-mismatch',
  'file-unreadable',
  'file-changed',
  'quote-redacted',
  'line-hint-out-of-range',
  'quote-not-found',
  'quote-ambiguous',
  'quote-too-long',
  'too-few-nodes',
  'duplicate-in-run',
] as const;

export const FindingRejectionSchema = z.object({
  /** Index of the finding in the submitted `findings` array. */
  index: Count,
  reason: z.enum(FINDING_REJECTION_REASONS),
  /** Index of the offending citation, for citation-level reasons. */
  citation: Count.optional(),
  detail: z.string().max(500),
});

/**
 * `.skills-visualizer/findings/rejected-<runId>.json`: one record per run, rewritten on each
 * attempt (`attempt` counts submissions of this `runId`; the host may resubmit once).
 */
export const RunRecordSchema = z.object({
  schemaVersion: SchemaVersion,
  runId: SafeId,
  packetId: Sha256,
  attempt: z.number().int().positive(),
  submittedAt: IsoDateTime,
  producedBy: z.object({ client: ShortText, model: ShortText.optional() }),
  accepted: Count,
  rejected: z.array(FindingRejectionSchema).max(MAX_FINDINGS),
});

/** Per-node badge data for the viewer (computed at serve time from accepted findings). */
export const NodeBadgeSchema = z.object({
  nodeId: NodeId,
  total: Count,
  error: Count,
  warning: Count,
  info: Count,
  /** Findings on this node whose state is not `current`. */
  stale: Count,
  findingIds: z.array(Sha256).max(MAX_LIST_ENTRIES),
});

/** `GET /api/findings`: accepted findings (state computed at serve time) and node badges. */
export const FindingsResponseSchema = z.object({
  schemaVersion: SchemaVersion,
  findings: z.array(AcceptedFindingSchema).max(MAX_LIST_ENTRIES),
  badges: z.array(NodeBadgeSchema).max(MAX_LIST_ENTRIES),
  /** User triage of these findings (H4; absent from older servers). */
  triage: z.lazy(() => z.array(TriageEntrySchema).max(MAX_LIST_ENTRIES)).optional(),
  /** The shipped rubric rules the findings cite (statement + source). */
  rules: z.lazy(() => z.array(RubricRuleSchema).max(MAX_LIST_ENTRIES)).optional(),
});

// --- Manifest, triage, config --------------------------------------------------

export const ManifestSchema = z.object({
  schemaVersion: SchemaVersion,
  toolVersion: ShortText,
  analyzedAt: IsoDateTime,
  packetId: Sha256,
  runIds: z.array(SafeId).max(MAX_LIST_ENTRIES),
  rubrics: z
    .array(z.object({ id: ShortText, version: z.number().int().positive(), hash: Sha256 }))
    .max(MAX_PARTS),
  configHash: Sha256,
  /**
   * H5: how `files[].covered` was computed. `2` = every layout block of the file was in a read
   * part, under the manifest's rubrics. Older manifests (absent) count as not covered.
   */
  coverageVersion: z.literal(COVERAGE_VERSION).optional(),
  files: z
    .array(
      z.object({
        path: RepoPathStringSchema,
        contentHash: Sha256,
        inclusion: z.enum(INCLUSIONS),
        /**
         * Written by `analyze submit` (H3): the file at this hash was packed in a part the host
         * read, now or in an earlier analysis (`--changed-only` omits unchanged files). When set
         * on any file, `--changed-only` uses it instead of re-deriving coverage from the index.
         */
        covered: z.boolean().optional(),
      }),
    )
    .max(MAX_LIST_ENTRIES),
  partsCovered: PartIndexList,
});

export const TriageEntrySchema = z.object({
  findingId: Sha256,
  state: z.enum(TRIAGE_STATES),
  note: z.string().max(MAX_NOTE_CHARS).optional(),
  at: IsoDateTime,
});

/** `.skills-visualizer/triage.json`: one entry per finding id the user triaged. */
export const TriageSchema = z.object({
  schemaVersion: SchemaVersion,
  entries: z.array(TriageEntrySchema).max(MAX_LIST_ENTRIES),
});

/** `POST /api/triage` body: one action on one finding (`note` sets or clears the note). */
export const TriageRequestSchema = z
  .object({
    findingId: Sha256,
    action: z.enum(TRIAGE_ACTIONS),
    note: z.string().max(MAX_NOTE_CHARS).optional(),
  })
  .strict();

/** A shipped rubric rule as the viewer shows it (trusted text: it ships with the tool). */
export const RubricRuleSchema = z.object({
  /** `rubric/rule@version`, as findings cite it. */
  ref: z.string().max(200),
  title: z.string().max(200),
  statement: z.string().max(4000),
  /** Vendor doc URL from the rule's `Source` line; the viewer links it only via `safeHref`. */
  source: z.string().max(2000).optional(),
  /** H6: replaced by a repo override (`config.rubricOverrides`); repo-authored, not shipped. */
  overridden: z.boolean().optional(),
  /** H6: hash of the rubric this text belongs to; matched with a finding's `rubricHashes`. */
  hash: Sha256.optional(),
});

/** How a rubric differs from the one the last analysis used (H5 `status`). */
export const RUBRIC_CHANGES = ['version', 'content', 'added', 'removed'] as const;
/** Rubric changes listed in a status response (`counts.rubricChanged` has the total). */
export const MAX_RUBRIC_CHANGES = 100;
/** A rubric id as shipped rubrics spell it (the id part of a `RubricRef`). */
export const RUBRIC_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Most override files `config.rubricOverrides` may list (H6). */
export const MAX_RUBRIC_OVERRIDES = 16;

/**
 * `GET /api/status` and `skills-visualizer status --json` (H4 minimal; H5 added fields, never
 * renames the H4 ones): the last analysis against the current scan.
 */
export const StatusResponseSchema = z.object({
  schemaVersion: SchemaVersion,
  /**
   * `never`: no analysis stored; `stale`: a file or rubric changed since the latest analysis (H4
   * also counted stale findings; H5 does not, since findings kept from earlier analyses stay
   * stale after a complete re-run); else `fresh`. Unanalysed files do not make it `stale`
   * (nothing changed); see `upToDate`. `unreadable` (H5): the stored results exist but cannot
   * be used (corrupt, oversized, half of a generation); nothing is served from them.
   */
  state: z.enum(['never', 'fresh', 'stale', 'unreadable']),
  /**
   * H5: `state` is `fresh` and no packed file is left unanalysed (the CLI exits 0 only then).
   * Optional so an H4-era response still parses.
   */
  upToDate: z.boolean().optional(),
  analyzedAt: IsoDateTime.optional(),
  packetId: Sha256.optional(),
  runs: Count,
  /** Repo paths compared with the manifest (capped lists; counts are exact). */
  added: z.array(RepoPathStringSchema).max(MAX_LIST_ENTRIES),
  changed: z.array(RepoPathStringSchema).max(MAX_LIST_ENTRIES),
  removed: z.array(RepoPathStringSchema).max(MAX_LIST_ENTRIES),
  /**
   * H5: files at their analysed hash that the packet packed but no read part covered (the host
   * did not read them), so they have never been analysed.
   */
  unanalyzed: z.array(RepoPathStringSchema).max(MAX_LIST_ENTRIES).optional(),
  counts: z.object({
    added: Count,
    changed: Count,
    removed: Count,
    unanalyzed: Count.optional(),
    rubricChanged: Count.optional(),
  }),
  /** H5: rubrics the last analysis used (or that apply now) that changed since. */
  rubricChanged: z
    .array(
      z.object({
        /** A shipped-grammar rubric id; anything else is served as `redacted-rubric-<n>`. */
        id: z.string().regex(RUBRIC_ID),
        change: z.enum(RUBRIC_CHANGES),
        /** Version the analysis used (absent for `added`). */
        analysed: z.number().int().positive().optional(),
        /** Version shipped now (absent for `removed`). */
        shipped: z.number().int().positive().optional(),
      }),
    )
    .max(MAX_RUBRIC_CHANGES)
    .optional(),
  /** `stale` counts every finding not `current`; `staleRubric` (H5) the `stale-rubric` ones. */
  findings: z.object({
    total: Count,
    stale: Count,
    staleRubric: Count.optional(),
    dismissed: Count,
  }),
  /** Commands that refresh the analysis (the host then re-reads the packet and submits). */
  rerun: z.array(z.string().max(500)).max(8),
  /**
   * H6: rubric overrides listed in config.json (when any). `applied: false` means not applied
   * (opt-in): only `analyze prepare --allow-rubric-overrides` or
   * `SKILLS_VISUALIZER_ALLOW_RUBRIC_OVERRIDES=1` applies them.
   */
  rubricOverrides: z
    .object({ configured: z.number().int().min(0).max(MAX_RUBRIC_OVERRIDES), applied: z.boolean() })
    .optional(),
});

/** `.skills-visualizer/config.json` (optional, committed). */
export const AnalysisConfigSchema = z.object({
  schemaVersion: SchemaVersion,
  clients: z.array(z.enum(CLIENTS)).min(1).optional(),
  /** Repo-relative `.rubric.md` files that replace shipped rules with the same `id/rule-id`. */
  rubricOverrides: z
    .array(
      RepoPathStringSchema.refine((p) => p.endsWith('.rubric.md') && p.length <= 500, {
        message: 'Expected a repo-relative .rubric.md path',
      }),
    )
    .max(MAX_RUBRIC_OVERRIDES)
    .optional(),
  /** Glob patterns excluded from the packet. */
  exclude: z.array(z.string().min(1).max(1000)).optional(),
  budgetTokens: z.number().int().positive().optional(),
  annotationsDefault: z.enum(['on', 'off']).optional(),
});

export type Client = (typeof CLIENTS)[number];
export type RubricClient = (typeof RUBRIC_CLIENTS)[number];
export type Inclusion = (typeof INCLUSIONS)[number];
export type InventoryFlag = (typeof INVENTORY_FLAGS)[number];
export type PairReason = (typeof PAIR_REASONS)[number];
export type FindingKind = (typeof FINDING_KINDS)[number];
export type CitationRole = (typeof CITATION_ROLES)[number];
export type FindingState = (typeof FINDING_STATES)[number];
export type TriageState = (typeof TRIAGE_STATES)[number];
export type RubricRef = z.infer<typeof RubricRefSchema>;
export type RubricFrontmatter = z.infer<typeof RubricFrontmatterSchema>;
export type InventoryEntry = z.infer<typeof InventoryEntrySchema>;
export type ContextStack = z.infer<typeof ContextStackSchema>;
export type ContextLayer = z.infer<typeof ContextLayerSchema>;
export type ContextResponse = z.infer<typeof ContextResponseSchema>;
export type ContextLayerKind = (typeof CONTEXT_LAYER_KINDS)[number];
export type ContextActivation = (typeof CONTEXT_ACTIVATIONS)[number];
export type ContextLoad = (typeof CONTEXT_LOADS)[number];
export type ContextMatrixLoad = (typeof CONTEXT_MATRIX_LOADS)[number];
export type ContextMatrixCell = z.infer<typeof ContextMatrixCellSchema>;
export type ContextMatrixRow = z.infer<typeof ContextMatrixRowSchema>;
export type ContextMatrixResponse = z.infer<typeof ContextMatrixResponseSchema>;
export type Pair = z.infer<typeof PairSchema>;
export type PacketPart = z.infer<typeof PacketPartSchema>;
export type PacketIndex = z.infer<typeof PacketIndexSchema>;
export type CitationIn = z.infer<typeof CitationInSchema>;
export type FindingIn = z.infer<typeof FindingInSchema>;
export type FindingsIn = z.infer<typeof FindingsInSchema>;
export type AcceptedCitation = z.infer<typeof AcceptedCitationSchema>;
export type AcceptedFinding = z.infer<typeof AcceptedFindingSchema>;
export type AcceptedFindings = z.infer<typeof AcceptedFindingsSchema>;
export type Manifest = z.infer<typeof ManifestSchema>;
export type Triage = z.infer<typeof TriageSchema>;
export type TriageEntry = z.infer<typeof TriageEntrySchema>;
export type TriageAction = (typeof TRIAGE_ACTIONS)[number];
export type TriageRequest = z.infer<typeof TriageRequestSchema>;
export type RubricRule = z.infer<typeof RubricRuleSchema>;
export type StatusResponse = z.infer<typeof StatusResponseSchema>;
export type AnalysisConfig = z.infer<typeof AnalysisConfigSchema>;
export type RunRejectionReason = (typeof RUN_REJECTION_REASONS)[number];
export type FindingRejectionReason = (typeof FINDING_REJECTION_REASONS)[number];
export type FindingRejection = z.infer<typeof FindingRejectionSchema>;
export type RunRecord = z.infer<typeof RunRecordSchema>;
export type NodeBadge = z.infer<typeof NodeBadgeSchema>;
export type FindingsResponse = z.infer<typeof FindingsResponseSchema>;
