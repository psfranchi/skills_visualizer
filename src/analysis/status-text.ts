// The one-line status text shared by the `status` CLI and the viewer banner (H5). Kept apart from
// `staleness.ts` so the web bundle does not pull in the packet code. Pure: no node:* imports.
import type { StatusResponse } from './schema';

/** e.g. "3 files changed since analysis, 5 findings stale, 1 rubric changed." */
export function statusSummary(status: StatusResponse): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (status.state === 'never') return 'No analysis yet.';
  if (status.state === 'unreadable') {
    return 'The stored analysis is unreadable; move .skills-visualizer/results aside and re-run it.';
  }
  if (status.upToDate) return 'Analysis is up to date.';
  const files = status.counts.changed + status.counts.added + status.counts.removed;
  const parts: string[] = [];
  if (files > 0) parts.push(`${plural(files, 'file')} changed since analysis`);
  if (status.findings.stale > 0) parts.push(`${plural(status.findings.stale, 'finding')} stale`);
  const rubrics = status.counts.rubricChanged ?? status.rubricChanged?.length ?? 0;
  if (rubrics > 0) parts.push(`${plural(rubrics, 'rubric')} changed`);
  const unanalyzed = status.counts.unanalyzed ?? 0;
  if (unanalyzed > 0) parts.push(`${plural(unanalyzed, 'file')} not analysed yet`);
  return parts.length > 0 ? `${parts.join(', ')}.` : 'Analysis is up to date.';
}
