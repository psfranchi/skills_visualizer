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
export const TRIAGE_STATES = ['accepted', 'dismissed'] as const;

export const MAX_FINDINGS = 300;
export const MAX_CITATIONS = 6;
export const MAX_QUOTE_CHARS = 600;
export const MAX_TITLE_CHARS = 120;
export const MAX_RATIONALE_CHARS = 2000;

const SchemaVersion = z.literal(ANALYSIS_SCHEMA_VERSION);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const Count = z.number().int().nonnegative();
const ShortText = z.string().min(1).max(200);
/** Ids that end up in file names (`inbox/<runId>.json`): no separators, no dots. */
const SafeId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/** `"claude/memory-hierarchy@1"`: rubric id / rule id @ rubric version. */
const RubricRef = z
  .string()
  .max(200)
  .regex(/^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)+@[1-9][0-9]*$/);
const IsoDateTime = z.iso.datetime({ offset: true });

/** Canonical repo-relative POSIX path (already normalized; never `.`, absolute, or `..`). */
export const RepoPathStringSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => {
    try {
      const normalized = normalizeRepoPath(value);
      return normalized === value && normalized !== '.';
    } catch {
      return false;
    }
  }, 'Expected a normalized repo-relative path');

// --- Rubrics -----------------------------------------------------------------

export const RubricRefSchema = z.object({
  id: ShortText,
  client: z.enum(RUBRIC_CLIENTS),
  version: z.number().int().positive(),
  hash: Sha256,
});

export const RubricFrontmatterSchema = z.object({
  schemaVersion: SchemaVersion,
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  client: z.enum(RUBRIC_CLIENTS),
  version: z.number().int().positive(),
  verifiedAt: z.iso.date(),
  sources: z.array(z.object({ title: ShortText, url: z.url({ protocol: /^https$/ }) })).min(1),
  /** Model-behaviour notes; advisory only, never a loading rule. */
  models: z.array(z.object({ match: ShortText, note: z.string().min(1).max(1000) })).optional(),
});

// --- Packet index --------------------------------------------------------------

export const InventoryEntrySchema = z.object({
  path: RepoPathStringSchema,
  nodeId: z.string().min(1),
  kind: z.enum(NODE_KINDS),
  engine: z.enum(ENGINES),
  contentHash: Sha256,
  bytes: Count,
  tokensEst: Count,
  inclusion: z.enum(INCLUSIONS),
  omittedReason: z.string().max(500).optional(),
  flags: z.array(z.enum(INVENTORY_FLAGS)),
});

export const ContextStackSchema = z.object({
  client: z.enum(CLIENTS),
  /** Repo-relative directory the stack applies at (`.` = root). */
  dir: z.string().min(1).max(4096),
  /** Ordered by precedence (H2.5). */
  nodeIds: z.array(z.string().min(1)),
});

export const PairSchema = z.object({
  id: SafeId,
  a: z.string().min(1),
  b: z.string().min(1),
  score: z.number().nonnegative(),
  reasons: z.array(z.enum(PAIR_REASONS)).min(1),
  part: Count,
});

export const PacketPartSchema = z.object({
  n: Count,
  file: z.string().regex(/^part-\d{3}\.md$/),
  tokensEst: Count,
  paths: z.array(RepoPathStringSchema),
  pairIds: z.array(SafeId),
});

export const PacketIndexSchema = z.object({
  schemaVersion: SchemaVersion,
  /** sha256 of all packet inputs. */
  packetId: Sha256,
  toolVersion: z.string().min(1),
  budgetTokens: z.number().int().positive(),
  rubrics: z.array(RubricRefSchema),
  inventory: z.array(InventoryEntrySchema),
  stacks: z.array(ContextStackSchema),
  pairs: z.array(PairSchema),
  parts: z.array(PacketPartSchema).min(1),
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
  clients: z.array(z.enum(CLIENTS)).min(1),
  rubricRefs: z.array(RubricRef),
  pairId: SafeId.optional(),
  citations: z.array(CitationInSchema).min(1).max(MAX_CITATIONS),
  confidence: z.number().min(0).max(1),
});

/** What the host model writes to `.skills-visualizer/findings/inbox/<runId>.json`. */
export const FindingsInSchema = z.object({
  schemaVersion: SchemaVersion,
  packetId: Sha256,
  runId: SafeId,
  producedBy: z.object({
    client: ShortText,
    /** Self-reported; never trusted. */
    model: ShortText.optional(),
  }),
  coverage: z.object({ partsRead: z.array(Count) }),
  findings: z.array(FindingInSchema).max(MAX_FINDINGS),
});

export const AcceptedCitationSchema = CitationInSchema.extend({
  nodeId: z.string().min(1),
  /** UTF-16 offsets into the BOM-stripped text, same convention as `SpanSchema`. */
  start: SpanSchema,
  end: SpanSchema,
});

export const AcceptedFindingSchema = FindingInSchema.extend({
  /** sha256 of kind + sorted resolved spans + rubricRefs; stable across runs. */
  id: Sha256,
  citations: z.array(AcceptedCitationSchema).min(1).max(MAX_CITATIONS),
  validatedAt: IsoDateTime,
  runIds: z.array(SafeId).min(1),
  /** Host clients that produced this finding (cross-host agreement). */
  hosts: z.array(ShortText).min(1),
  state: z.enum(FINDING_STATES),
});

/** `.skills-visualizer/findings/accepted.json`. */
export const AcceptedFindingsSchema = z.object({
  schemaVersion: SchemaVersion,
  findings: z.array(AcceptedFindingSchema),
});

// --- Manifest, triage, config --------------------------------------------------

export const ManifestSchema = z.object({
  schemaVersion: SchemaVersion,
  toolVersion: z.string().min(1),
  analyzedAt: IsoDateTime,
  packetId: Sha256,
  runIds: z.array(SafeId),
  rubrics: z.array(z.object({ id: ShortText, version: z.number().int().positive(), hash: Sha256 })),
  configHash: Sha256,
  files: z.array(
    z.object({
      path: RepoPathStringSchema,
      contentHash: Sha256,
      inclusion: z.enum(INCLUSIONS),
    }),
  ),
  partsCovered: z.array(Count),
});

export const TriageSchema = z.object({
  schemaVersion: SchemaVersion,
  entries: z.array(
    z.object({
      findingId: Sha256,
      state: z.enum(TRIAGE_STATES),
      note: z.string().max(2000).optional(),
      at: IsoDateTime,
    }),
  ),
});

/** `.skills-visualizer/config.json` (optional, committed). */
export const AnalysisConfigSchema = z.object({
  schemaVersion: SchemaVersion,
  clients: z.array(z.enum(CLIENTS)).min(1).optional(),
  /** Repo-relative `.rubric.md` files that replace shipped rules with the same `id/rule-id`. */
  rubricOverrides: z.array(RepoPathStringSchema).optional(),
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
export type AnalysisConfig = z.infer<typeof AnalysisConfigSchema>;
