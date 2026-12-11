// Validates host-written findings (`analyze submit`, docs/host-ai-plan.md §4 "Validator", H3).
// Every citation is resolved against the current file bytes; nothing the host wrote is trusted.
// Pure: reads through a callback, no node:* imports.
import {
  createSpanLocator,
  decodeUtf8Strict,
  isMcpConfigPath,
  isSecretBearingPath,
  type RepoPath,
  type Span,
  sha256Hex,
} from '../core';
import { detectInjection } from './injection';
import { REDACTED, redactText, type TextSpan } from './redact-text';
import type { LoadedRubric } from './rubric';
import {
  type AcceptedCitation,
  type AcceptedFinding,
  type CitationIn,
  type FindingIn,
  type FindingRejection,
  type FindingRejectionReason,
  type FindingsInEnvelope,
  type InventoryEntry,
  MAX_QUOTE_CHARS,
  type PacketIndex,
  parseFindingsIn,
  type RunRejectionReason,
} from './schema';
import { isWellFormedText, type UnsafeTextClass, unsafeTextReason } from './text-safety';

/** Largest inbox file `analyze submit` reads. */
export const MAX_SUBMIT_BYTES = 4 * 1024 * 1024;
/** Lines around `lineHint` that disambiguate a quote found more than once. */
export const LINE_HINT_WINDOW = 5;
/** Kinds that compare two things and so need citations on at least two distinct nodes. */
const TWO_SIDED = new Set<FindingIn['kind']>(['conflict', 'contradiction', 'duplicate']);
const UNSAFE_TEXT_DETAIL: Record<UnsafeTextClass, string> = {
  'lone-surrogate': 'a lone UTF-16 surrogate',
  'control-or-invisible': 'control, invisible or format characters',
  html: 'raw HTML; findings are plain text',
  'script-url': 'a script URL scheme',
};

/** Start offsets of lines, where `\r\n`, `\n` and a lone `\r` each end a line. */
function hintLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x0a || (c === 0x0d && text.charCodeAt(i + 1) !== 0x0a)) starts.push(i + 1);
  }
  return starts;
}

/** `## <rule-id>` headings in a rubric. */
const RULE_HEADING = /^## ([a-z0-9][a-z0-9._-]*)[ \t]*$/gm;
/** Path prefix the packet uses for credential-looking paths (see `buildAliases`). */
const ALIASED_PATH = 'redacted-path/';

export interface ValidateOptions {
  /** The live packet index (null when no packet was prepared). */
  index: PacketIndex | null;
  /** Rubrics as shipped now; refs must name a rule of a rubric the packet used. */
  rubrics: readonly LoadedRubric[];
  /** Current bytes of a repo file, or null. Never called for secret-bearing paths. */
  read: (path: RepoPath) => Promise<Uint8Array | null>;
  /** ISO timestamp recorded as `validatedAt`. */
  now: string;
}

export type ValidateResult =
  | { ok: false; reason: RunRejectionReason; detail: string }
  | {
      ok: true;
      envelope: FindingsInEnvelope;
      /** Accepted findings in submission order, one per id, with `runIds`/`hosts` of this run. */
      accepted: AcceptedFinding[];
      rejected: FindingRejection[];
      /** Unknown keys that were stripped, per finding index. */
      warnings: { index: number; keys: string[] }[];
    };

type FileView =
  | { ok: false; reason: FindingRejectionReason; detail: string }
  | {
      ok: true;
      text: string;
      locate: (offset: number) => Span;
      /** Lines as a host counts them (`\r\n`, `\n` or a lone `\r` end a line), for `lineHint`. */
      lineCount: number;
      hintLine: (offset: number) => number;
      redacted: TextSpan[];
      norm: NormalizedText | undefined;
    };

interface NormalizedText {
  /** Text with each whitespace run collapsed to one space. */
  text: string;
  /** Original UTF-16 start of each normalized char. */
  starts: number[];
  /** Original UTF-16 end (exclusive) of each normalized char. */
  ends: number[];
}

const WHITESPACE = /\s/;

function normalizeWithMap(text: string): NormalizedText {
  let out = '';
  const starts: number[] = [];
  const ends: number[] = [];
  let i = 0;
  while (i < text.length) {
    if (WHITESPACE.test(text[i] ?? '')) {
      const start = i;
      while (i < text.length && WHITESPACE.test(text[i] ?? '')) i++;
      out += ' ';
      starts.push(start);
      ends.push(i);
    } else {
      out += text[i];
      starts.push(i);
      ends.push(i + 1);
      i++;
    }
  }
  return { text: out, starts, ends };
}

export function normalizeQuote(quote: string): string {
  return quote.replace(/\s+/g, ' ').trim();
}

/**
 * All occurrences of the whitespace-normalised `quote` in `text`, as original `[start, end)`
 * ranges. The quote is trimmed, so each range starts and ends on a non-space character.
 */
export function findQuote(norm: NormalizedText, quote: string): TextSpan[] {
  const needle = normalizeQuote(quote);
  if (needle === '') return [];
  const found: TextSpan[] = [];
  for (let i = norm.text.indexOf(needle); i !== -1; i = norm.text.indexOf(needle, i + 1)) {
    found.push({ start: norm.starts[i] ?? 0, end: norm.ends[i + needle.length - 1] ?? 0 });
  }
  return found;
}

function overlaps(span: TextSpan, spans: readonly TextSpan[]): boolean {
  return spans.some((s) => span.start < s.end && s.start < span.end);
}

/** `id/rule@version` → its parts (rubric id = first segment, rule id = the rest). */
function parseRubricRef(ref: string): { rubric: string; rule: string; version: number } | null {
  const at = ref.lastIndexOf('@');
  const slash = ref.indexOf('/');
  if (at === -1 || slash === -1 || slash > at) return null;
  return {
    rubric: ref.slice(0, slash),
    rule: ref.slice(slash + 1, at),
    version: Number(ref.slice(at + 1)),
  };
}

function ruleIds(text: string): Set<string> {
  return new Set([...text.matchAll(RULE_HEADING)].map((m) => m[1] ?? ''));
}

/** Rule refs (`id/rule@version`) valid for this packet: rubric used by it, unchanged, rule exists. */
function knownRubricRefs(index: PacketIndex, rubrics: readonly LoadedRubric[]): Set<string> {
  const known = new Set<string>();
  for (const used of index.rubrics) {
    const loaded = rubrics.find((r) => r.ref.id === used.id && r.ref.hash === used.hash);
    if (!loaded) continue;
    for (const rule of ruleIds(loaded.text)) known.add(`${used.id}/${rule}@${used.version}`);
  }
  return known;
}

/**
 * Stable finding id: sha256 of kind, the sorted resolved spans (path, file hash, start, end), the
 * sorted rubric refs and the pair id. The file hash is in it, so an edited file gives new ids
 * (an old triage decision or host agreement never carries over to different text).
 */
export async function findingId(
  kind: string,
  citations: readonly { path: string; contentHash: string; start: Span; end: Span }[],
  rubricRefs: readonly string[],
  pairId?: string,
): Promise<string> {
  const spans = citations
    .map((c) => `${JSON.stringify([c.path, c.contentHash, c.start.offset, c.end.offset])}`)
    .sort();
  const refs = [...rubricRefs].sort();
  return sha256Hex(
    new TextEncoder().encode(JSON.stringify(['sv-finding/2', kind, spans, refs, pairId ?? null])),
  );
}

/** Host-reported client name as stored in `hosts[]`: trimmed, lower-cased. */
export function hostName(client: string): string {
  return client.trim().toLowerCase();
}

const HOST_NAME = /^[a-z0-9][a-z0-9._ -]{0,63}$/;

/**
 * Validates an inbox file against the live packet and the current file bytes. Run-level problems
 * reject everything; otherwise each finding is accepted or rejected on its own, with the first
 * failing rule as its reason. Accepted citations carry the exact file text as `quote`, so
 * `text.slice(start.offset, end.offset) === quote` always holds.
 */
export async function validateFindings(
  json: unknown,
  options: ValidateOptions,
): Promise<ValidateResult> {
  const parsed = parseFindingsIn(json);
  if (!parsed.ok) {
    const fields = [...new Set(parsed.issues.map((i) => i.path.join('.') || '(root)'))];
    return {
      ok: false,
      reason: 'invalid-envelope',
      detail: `envelope does not match the schema at: ${fields.slice(0, 10).join(', ')}`,
    };
  }
  const { envelope, items } = parsed;
  if (!HOST_NAME.test(hostName(envelope.producedBy.client))) {
    return {
      ok: false,
      reason: 'invalid-envelope',
      detail: 'producedBy.client must be a short client name (letters, digits, . _ - space)',
    };
  }
  const { model } = envelope.producedBy;
  if (model !== undefined && unsafeTextReason(model)) {
    return {
      ok: false,
      reason: 'invalid-envelope',
      detail: 'producedBy.model contains control, invisible or markup characters',
    };
  }
  const { index } = options;
  if (!index) {
    return { ok: false, reason: 'no-packet', detail: 'no packet; run `analyze prepare` first' };
  }
  if (envelope.packetId !== index.packetId) {
    return {
      ok: false,
      reason: 'packet-mismatch',
      detail: 'packetId is not the live packet; run `analyze prepare` and read the new packet',
    };
  }
  const partNumbers = new Set(index.parts.map((p) => p.n));
  const unknownParts = envelope.coverage.partsRead.filter((n) => !partNumbers.has(n));
  if (unknownParts.length > 0) {
    return {
      ok: false,
      reason: 'unknown-part',
      detail: `coverage.partsRead names parts the packet does not have: ${unknownParts.slice(0, 10).join(', ')}`,
    };
  }

  const read = new Set(envelope.coverage.partsRead);
  const readPaths = new Set(index.parts.filter((p) => read.has(p.n)).flatMap((p) => p.paths));
  const inventory = new Map(index.inventory.map((e) => [e.path, e]));
  const pairIds = new Set(index.pairs.map((p) => p.id));
  const rubricRefs = knownRubricRefs(index, options.rubrics);
  const files = new Map<string, Promise<FileView>>();
  const view = (entry: InventoryEntry): Promise<FileView> => {
    let pending = files.get(entry.path);
    if (!pending) {
      pending = loadView(entry, options.read);
      files.set(entry.path, pending);
    }
    return pending;
  };

  const host = hostName(envelope.producedBy.client);
  const accepted: AcceptedFinding[] = [];
  const rejected: FindingRejection[] = [];
  const warnings: { index: number; keys: string[] }[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item.warnings.length > 0) warnings.push({ index: item.index, keys: item.warnings });
    const reject = (reason: FindingRejectionReason, detail: string, citation?: number) => {
      rejected.push({
        index: item.index,
        reason,
        detail,
        ...(citation === undefined ? {} : { citation }),
      });
    };
    if (!item.ok) {
      const fields = [...new Set(item.issues.map((i) => i.path.join('.') || '(item)'))];
      reject('invalid-finding', `does not match the schema at: ${fields.slice(0, 10).join(', ')}`);
      continue;
    }
    const finding = item.finding;
    if (detectInjection(`${finding.title}\n${finding.rationale}`).length > 0) {
      reject(
        'suspicious-text',
        'title or rationale contains instruction-like text, tool-call markup or fence text',
      );
      continue;
    }
    const unsafe = unsafeTextReason(finding.title) ?? unsafeTextReason(finding.rationale);
    if (unsafe) {
      reject('unsafe-text', `title or rationale contains ${UNSAFE_TEXT_DETAIL[unsafe]}`);
      continue;
    }
    const malformed = finding.citations.findIndex((c) => !isWellFormedText(c.quote));
    if (malformed !== -1) {
      reject(
        'invalid-finding',
        `citations.${malformed}.quote has a lone UTF-16 surrogate`,
        malformed,
      );
      continue;
    }
    if (finding.pairId !== undefined && !pairIds.has(finding.pairId)) {
      reject('unknown-pair', 'pairId is not a pair of this packet');
      continue;
    }
    const badRef = finding.rubricRefs.findIndex((r) => !rubricRefs.has(r));
    if (badRef !== -1) {
      const ref = parseRubricRef(finding.rubricRefs[badRef] ?? '');
      reject(
        'unknown-rubric-ref',
        `rubricRefs.${badRef} is not a rule of a rubric in this packet` +
          (ref ? ` (rubric ${JSON.stringify(ref.rubric)})` : ''),
      );
      continue;
    }

    const citations: AcceptedCitation[] = [];
    let failed = false;
    for (const [i, citation] of finding.citations.entries()) {
      const outcome = await resolveCitation(citation, inventory, readPaths, view);
      if (!outcome.ok) {
        reject(outcome.reason, `citations.${i}: ${outcome.detail}`, i);
        failed = true;
        break;
      }
      citations.push(outcome.citation);
    }
    if (failed) continue;
    if (TWO_SIDED.has(finding.kind) && new Set(citations.map((c) => c.nodeId)).size < 2) {
      reject('too-few-nodes', `${finding.kind} needs citations in at least two different files`);
      continue;
    }
    const id = await findingId(finding.kind, citations, finding.rubricRefs, finding.pairId);
    if (seen.has(id)) {
      reject('duplicate-in-run', 'same kind, spans and rubric refs as an earlier finding');
      continue;
    }
    seen.add(id);
    accepted.push({
      ...finding,
      // Host prose is shown as plain text; mask anything that looks like a credential anyway.
      title: redactText(finding.title).text,
      rationale: redactText(finding.rationale).text,
      id,
      citations,
      validatedAt: options.now,
      runIds: [envelope.runId],
      hosts: [host],
      reports: [
        {
          host,
          ...(envelope.producedBy.model === undefined ? {} : { model: envelope.producedBy.model }),
          runId: envelope.runId,
          at: options.now,
          selfReported: true,
        },
      ],
      rubricHashes: rubricHashesOf(finding.rubricRefs, index.rubrics),
      state: 'current',
    });
  }
  return { ok: true, envelope, accepted, rejected, warnings };
}

/** The packet rubrics (`id`, `version`, `hash`) that `refs` cite, sorted by id (H5). */
function rubricHashesOf(
  refs: readonly string[],
  rubrics: readonly { id: string; version: number; hash: string }[],
): { id: string; version: number; hash: string }[] {
  const cited = new Set(
    refs.map((ref) => `${ref.slice(0, ref.indexOf('/'))}${ref.slice(ref.lastIndexOf('@'))}`),
  );
  return rubrics
    .filter((r) => cited.has(`${r.id}@${r.version}`))
    .map(({ id, version, hash }) => ({ id, version, hash }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

async function loadView(entry: InventoryEntry, read: ValidateOptions['read']): Promise<FileView> {
  const bytes = await read(entry.path as RepoPath);
  if (!bytes) return { ok: false, reason: 'file-unreadable', detail: 'file cannot be read now' };
  if ((await sha256Hex(bytes)) !== entry.contentHash) {
    return {
      ok: false,
      reason: 'file-changed',
      detail: 'file changed since `analyze prepare`; prepare again',
    };
  }
  const decoded = decodeUtf8Strict(bytes);
  if (!decoded.ok) return { ok: false, reason: 'file-unreadable', detail: 'file is not UTF-8' };
  const { text } = decoded;
  const lineStarts = hintLineStarts(text);
  return {
    ok: true,
    text,
    locate: createSpanLocator(text),
    lineCount: lineStarts.length,
    hintLine: (offset) => {
      let line = 0;
      while (line + 1 < lineStarts.length && (lineStarts[line + 1] ?? 0) <= offset) line++;
      return line + 1;
    },
    redacted: redactText(text).spans,
    norm: undefined,
  };
}

type CitationOutcome =
  | { ok: true; citation: AcceptedCitation }
  | { ok: false; reason: FindingRejectionReason; detail: string };

async function resolveCitation(
  citation: CitationIn,
  inventory: ReadonlyMap<string, InventoryEntry>,
  readPaths: ReadonlySet<string>,
  view: (entry: InventoryEntry) => Promise<FileView>,
): Promise<CitationOutcome> {
  const fail = (reason: FindingRejectionReason, detail: string): CitationOutcome => ({
    ok: false,
    reason,
    detail,
  });
  const entry = inventory.get(citation.path);
  // Deny first: secret-bearing or credential-looking paths are never read or cited.
  if (
    isSecretBearingPath(citation.path) ||
    citation.path.startsWith(ALIASED_PATH) ||
    entry?.flags.includes('secret-bearing')
  ) {
    return fail('secret-path', 'path may hold secrets and can never be cited');
  }
  if (!entry) return fail('unknown-path', 'path is not in the packet inventory');
  if (entry.inclusion === 'omitted') return fail('not-packed', 'file was not packed');
  if (entry.kind === 'mcp-config' || isMcpConfigPath(entry.path)) {
    return fail('not-verbatim', 'MCP configs are packed re-serialized and cannot be quoted');
  }
  if (!readPaths.has(entry.path)) {
    return fail('not-read', 'file is in no part listed in coverage.partsRead');
  }
  if (citation.contentHash !== entry.contentHash) {
    return fail('hash-mismatch', 'contentHash is not the packed file hash');
  }
  const file = await view(entry);
  if (!file.ok) return fail(file.reason, file.detail);
  if (citation.quote.includes(REDACTED)) {
    return fail('quote-redacted', 'quote contains a [redacted] marker');
  }
  const hint = citation.lineHint;
  if (hint !== undefined && hint > file.lineCount) {
    return fail('line-hint-out-of-range', `lineHint is past the end of the file`);
  }
  file.norm ??= normalizeWithMap(file.text);
  let matches = findQuote(file.norm, citation.quote);
  if (matches.length === 0) return fail('quote-not-found', 'quote is not in the file');
  if (matches.length > 1 && hint !== undefined) {
    matches = matches.filter((m) => Math.abs(file.hintLine(m.start) - hint) <= LINE_HINT_WINDOW);
  }
  if (matches.length !== 1) {
    return fail(
      'quote-ambiguous',
      matches.length === 0
        ? 'quote occurs more than once, none near lineHint'
        : 'quote occurs more than once; quote more text or give lineHint',
    );
  }
  const [span] = matches as [TextSpan];
  if (overlaps(span, file.redacted)) {
    return fail('quote-redacted', 'quote overlaps text that the packet redacted');
  }
  const exact = file.text.slice(span.start, span.end);
  if (exact.length > MAX_QUOTE_CHARS) {
    return fail(
      'quote-too-long',
      `quote spans more than ${MAX_QUOTE_CHARS} characters of the file`,
    );
  }
  return {
    ok: true,
    citation: {
      ...citation,
      quote: exact,
      nodeId: entry.nodeId,
      start: file.locate(span.start),
      end: file.locate(span.end),
    },
  };
}
