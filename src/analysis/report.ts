// `report.md` (H7): the host-AI findings as one Markdown file for people and CI logs. Pure data
// in, text out (no node:* imports). Every string is repo- or host-controlled, so it is redacted,
// reduced to display text and escaped: no raw HTML, no live Markdown, no absolute paths.
import { isCredentialShaped } from './analysis-graph';
import { redactText } from './redact-text';
import type { AcceptedFinding, Manifest, StatusResponse, TriageEntry } from './schema';
import { statusSummary } from './status-text';
import { toDisplayText } from './text-safety';

export interface ReportInput {
  /** Findings as served (states already re-derived against the current scan). */
  findings: readonly AcceptedFinding[];
  status: StatusResponse;
  triage: readonly TriageEntry[];
  manifest: Manifest | null;
}

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 } as const;

/** Display text of a redacted string; line breaks kept. */
function plain(value: string): string {
  return toDisplayText(redactText(value).text);
}

/** Escapes one run of text that holds no `@mention`: Markdown punctuation, `<>&`, autolink triggers. */
function escapeRun(value: string): string {
  return (
    value
      .replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'))
      .replace(/[\\`*_{}[\]()#+!|~:@-]/g, (c) => `\\${c}`)
      // No `www.` autolink (also after `_` or `~`, which `\b` would miss).
      .replace(/(?<![A-Za-z0-9])www\./gi, (m) => `${m.slice(0, -1)}\\.`)
  );
}

/**
 * One line of inert inline text: Markdown punctuation (incl. `:`, so URLs do not link) is
 * backslash-escaped, `<>&` become entities, a leading `1.` stays literal. `@name` goes into a
 * code span: GitHub links mentions after rendering, so a backslash would not stop them, and
 * zero-width characters are rejected by the text-safety guards.
 */
function inline(value: string): string {
  return plain(value)
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(@[A-Za-z0-9_][A-Za-z0-9_/-]*)/)
    .map((part, i) => (i % 2 === 1 ? `\`${part}\`` : escapeRun(part)))
    .join('')
    .replace(/^(\d+)([.)])/, '$1\\$2');
}

/** The longest run of backticks in `value`. */
function longestBackticks(value: string): number {
  return Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length));
}

/** An inline code span that cannot be closed early by backticks inside `value`. */
function code(value: string): string {
  const text = plain(value).replace(/\s+/g, ' ').trim();
  const ticks = '`'.repeat(longestBackticks(text) + 1);
  return `${ticks} ${text} ${ticks}`;
}

/** A fenced block whose fence is longer than any backtick run inside (text, not Markdown). */
function fenced(value: string): string {
  const text = plain(value)
    .replace(/\r\n?/g, '\n')
    .replace(/^\n+|\n+$/g, '');
  const fence = '`'.repeat(Math.max(3, longestBackticks(text) + 1));
  return `${fence}text\n${text}\n${fence}`;
}

/** A repo path; credential-shaped paths are never printed. Absolute paths are never expected. */
function pathText(value: string): string {
  const shown = plain(value);
  if (isCredentialShaped(value) || isCredentialShaped(shown)) return '`[credential-like path]`';
  if (/^(?:[A-Za-z]:[\\/]|[\\/])/.test(shown)) return '`[absolute path omitted]`';
  return code(shown);
}

function compare(a: AcceptedFinding, b: AcceptedFinding): number {
  return (
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
    (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

function hostsLine(hosts: readonly string[]): string {
  const names = hosts.map((h) => inline(h)).join(', ');
  return `${hosts.length} host${hosts.length === 1 ? '' : 's'} (self-reported): ${names}`;
}

function stateLabel(state: AcceptedFinding['state']): string {
  if (state === 'stale') return 'STALE (a cited file changed or was removed)';
  if (state === 'stale-rubric') return 'STALE (a cited rubric changed)';
  return 'current';
}

function renderFinding(f: AcceptedFinding, n: number): string[] {
  const lines = [
    `### ${n}. [${f.severity}] ${inline(f.title)}`,
    '',
    `- Kind: ${inline(f.kind)} · state: ${stateLabel(f.state)} · confidence: ${f.confidence}`,
    `- Clients: ${f.clients.map((c) => inline(c)).join(', ')}`,
    `- Agreement: ${hostsLine(f.hosts)}`,
    `- Rubric rules: ${f.rubricRefs.length === 0 ? 'none' : f.rubricRefs.map((r) => code(r)).join(', ')}`,
    `- Id: ${code(f.id.slice(0, 12))}`,
  ];
  if (f.rationale.trim() !== '') lines.push('', inline(f.rationale));
  for (const c of f.citations) {
    lines.push(
      '',
      `${c.role} · ${pathText(c.path)} · lines ${c.start.line}-${c.end.line}`,
      '',
      fenced(c.quote),
    );
  }
  return lines;
}

export interface ReportSummary {
  /** Findings in the report (dismissed ones excluded). */
  total: number;
  current: number;
  stale: number;
  /** Self-reported host clients that produced a listed finding, sorted. */
  hosts: string[];
}

function visible(input: ReportInput): AcceptedFinding[] {
  const dismissed = new Set(
    input.triage.filter((t) => t.state === 'dismissed').map((t) => t.findingId),
  );
  return input.findings.filter((f) => !dismissed.has(f.id)).sort(compare);
}

/** Counts for the `report` command's JSON output. */
export function reportSummary(input: ReportInput): ReportSummary {
  const shown = visible(input);
  const current = shown.filter((f) => f.state === 'current').length;
  const hosts = [...new Set(shown.flatMap((f) => f.hosts.map((h) => plain(h))))].sort();
  return { total: shown.length, current, stale: shown.length - current, hosts };
}

/**
 * Markdown report: header with analysis status, then findings by severity, kind and id.
 * Dismissed findings are hidden (counted); stale ones stay visible and are marked. Hosts and
 * models are self-declared and labelled so. Only `manifest.analyzedAt` is a timestamp.
 */
export function renderReport(input: ReportInput): string {
  const dismissed = new Set(
    input.triage.filter((t) => t.state === 'dismissed').map((t) => t.findingId),
  );
  const shown = input.findings.filter((f) => !dismissed.has(f.id)).sort(compare);
  const hidden = input.findings.length - shown.length;
  const lines = [
    '# Skills Visualizer report',
    '',
    'AI annotations (host model, unverified judgement): each finding was checked only for citation accuracy. Hosts and models are self-reported.',
    '',
    `- Status: ${input.status.state}${input.status.upToDate ? ' (up to date)' : ''} · ${inline(statusSummary(input.status))}`,
    `- Analysed at: ${input.manifest ? inline(input.manifest.analyzedAt) : 'never'}`,
    `- Findings: ${shown.length} shown, ${shown.filter((f) => f.state !== 'current').length} stale, ${hidden} dismissed (hidden)`,
    '',
  ];
  if (shown.length === 0) lines.push('No findings.', '');
  shown.forEach((f, i) => {
    lines.push(...renderFinding(f, i + 1), '');
  });
  return `${lines.join('\n').trimEnd()}\n`;
}
