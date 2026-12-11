// User triage of findings (docs/host-ai-plan.md H4, Improvement C). Pure: no node:* imports.
//
// Entries are keyed by the stable finding id, so a dismissal survives re-runs while the id is
// unchanged (an edited cited file gives a new id, and the new finding is shown again).
import { isCredentialShaped } from './analysis-graph';
import { redactText } from './redact-text';
import {
  type AcceptedFinding,
  ANALYSIS_SCHEMA_VERSION,
  MAX_LIST_ENTRIES,
  type Triage,
  type TriageEntry,
  type TriageRequest,
} from './schema';
import { isControlOrInvisible, isWellFormedText } from './text-safety';

export function emptyTriage(): Triage {
  return { schemaVersion: ANALYSIS_SCHEMA_VERSION, entries: [] };
}

/** A note the store accepts: well-formed, no control or invisible characters except tab / LF / CR. */
export function isStorableNote(note: string): boolean {
  if (!isWellFormedText(note)) return false;
  for (const char of note) {
    if (isControlOrInvisible(char.codePointAt(0) ?? 0)) return false;
  }
  return true;
}

/**
 * Applies one action. `accept` / `dismiss` set the decision (keeping the note), `reopen` clears
 * it (keeping the note), `note` sets the note (empty clears it; the decision stays). An entry
 * left `open` without a note is removed. At the list cap the oldest entries whose finding is not
 * in `liveIds` go first, then the oldest overall.
 */
export function applyTriage(
  triage: Triage,
  request: TriageRequest,
  at: string,
  liveIds: ReadonlySet<string> = new Set(),
): Triage {
  const current = triage.entries.find((e) => e.findingId === request.findingId);
  const next: TriageEntry = {
    findingId: request.findingId,
    state: current?.state ?? 'open',
    at,
    ...(current?.note ? { note: current.note } : {}),
  };
  switch (request.action) {
    case 'accept':
      next.state = 'accepted';
      break;
    case 'dismiss':
      next.state = 'dismissed';
      break;
    case 'reopen':
      next.state = 'open';
      break;
    case 'note': {
      const note = (request.note ?? '').trim();
      if (note === '') delete next.note;
      else next.note = note;
      break;
    }
  }
  let entries = triage.entries.filter((e) => e.findingId !== request.findingId);
  if (next.state !== 'open' || next.note !== undefined) entries.push(next);
  if (entries.length > MAX_LIST_ENTRIES) {
    const byAge = [...entries].sort(
      (a, b) =>
        Number(liveIds.has(a.findingId)) - Number(liveIds.has(b.findingId)) ||
        (a.at < b.at ? -1 : a.at > b.at ? 1 : 0),
    );
    const drop = new Set(byAge.slice(0, entries.length - MAX_LIST_ENTRIES).map((e) => e.findingId));
    entries = entries.filter((e) => !drop.has(e.findingId));
  }
  return { schemaVersion: ANALYSIS_SCHEMA_VERSION, entries };
}

/** Triage entry per finding id. */
export function triageById(entries: readonly TriageEntry[]): Map<string, TriageEntry> {
  return new Map(entries.map((e) => [e.findingId, e]));
}

/** Notes may hold anything the user typed: served with credential-looking values redacted. */
export function redactTriage(entries: readonly TriageEntry[]): TriageEntry[] {
  return entries.map((e) => (e.note === undefined ? e : { ...e, note: redactText(e.note).text }));
}

/**
 * Host-supplied strings in served findings, redacted: self-declared host and model names go
 * through `redactText`; run ids (any `SafeId` the host chose) that look like a credential get
 * `redacted-run-<n>`, numbered once per response so the same run keeps the same alias across
 * findings and reports.
 */
export function redactSelfReported(findings: readonly AcceptedFinding[]): AcceptedFinding[] {
  const clean = (value: string) => redactText(value).text;
  const runAliases = new Map<string, string>();
  const runId = (id: string) => {
    if (!isCredentialShaped(id) && redactText(id).text === id) return id;
    let alias = runAliases.get(id);
    if (!alias) {
      alias = `redacted-run-${runAliases.size + 1}`;
      runAliases.set(id, alias);
    }
    return alias;
  };
  return findings.map((finding) => ({
    ...finding,
    runIds: finding.runIds.map(runId),
    hosts: finding.hosts.map(clean),
    ...(finding.reports && {
      reports: finding.reports.map((r) => ({
        ...r,
        host: clean(r.host),
        runId: runId(r.runId),
        ...(r.model !== undefined && { model: clean(r.model) }),
      })),
    }),
  }));
}
