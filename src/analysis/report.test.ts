import { describe, expect, it } from 'vitest';
import { renderReport } from './report';
import type { AcceptedFinding, StatusResponse } from './schema';

const span = (line: number) => ({ line, column: 1, offset: 0 });

function finding(over: Partial<AcceptedFinding> & { id: string }): AcceptedFinding {
  return {
    kind: 'contradiction',
    severity: 'warning',
    title: 'A title',
    rationale: 'Because.',
    clients: ['claude'],
    rubricRefs: ['cross-client/contradictory-directives@2'],
    confidence: 0.5,
    citations: [
      {
        path: 'AGENTS.md',
        contentHash: 'a'.repeat(64),
        quote: 'Never use npm.',
        role: 'a',
        nodeId: 'n1',
        start: span(3),
        end: span(3),
      },
    ],
    validatedAt: '2026-12-11T10:00:00.000Z',
    runIds: ['run-1'],
    hosts: ['claude'],
    state: 'current',
    ...over,
  } as AcceptedFinding;
}

const status = {
  schemaVersion: 1,
  state: 'fresh',
  upToDate: true,
  runs: 1,
  added: [],
  changed: [],
  removed: [],
  counts: { added: 0, changed: 0, removed: 0 },
  findings: { total: 0, stale: 0, dismissed: 0 },
  rerun: [],
} as unknown as StatusResponse;

const render = (
  findings: AcceptedFinding[],
  triage: { findingId: string; state: 'dismissed' }[] = [],
) =>
  renderReport({
    findings,
    status,
    triage: triage.map((t) => ({ ...t, at: '2026-12-11T10:00:00.000Z' })),
    manifest: null,
  });

const titleOrder = (text: string) =>
  [...text.matchAll(/^### \d+\. \[\w+\] (.*)$/gm)].map((m) => m[1]);

describe('renderReport', () => {
  it('sorts by severity, then kind, then id', () => {
    const out = render([
      finding({ id: 'c'.repeat(64), severity: 'info', title: 'info' }),
      finding({ id: 'b'.repeat(64), severity: 'error', kind: 'duplicate', title: 'err-dup' }),
      finding({ id: 'a'.repeat(64), severity: 'error', kind: 'conflict', title: 'err-conflict' }),
      finding({ id: 'd'.repeat(64), severity: 'warning', title: 'warn' }),
    ]);
    expect(titleOrder(out)).toEqual(['err\\-conflict', 'err\\-dup', 'warn', 'info']);
  });

  it('hides dismissed findings but counts them', () => {
    const out = render(
      [
        finding({ id: 'a'.repeat(64), title: 'gone' }),
        finding({ id: 'b'.repeat(64), title: 'kept' }),
      ],
      [{ findingId: 'a'.repeat(64), state: 'dismissed' }],
    );
    expect(out).not.toContain('gone');
    expect(out).toContain('kept');
    expect(out).toContain('1 shown, 0 stale, 1 dismissed');
  });

  it('marks stale findings and labels hosts as self-reported', () => {
    const out = render([
      finding({ id: 'a'.repeat(64), state: 'stale', hosts: ['claude', 'codex'] }),
      finding({ id: 'b'.repeat(64), state: 'stale-rubric' }),
    ]);
    expect(out).toContain('STALE (a cited file changed or was removed)');
    expect(out).toContain('STALE (a cited rubric changed)');
    expect(out).toContain('2 hosts (self-reported): claude, codex');
    expect(out).toContain('2 shown, 2 stale');
  });

  it('keeps Markdown and HTML in titles, rationale and hosts inert', () => {
    const out = render([
      finding({
        id: 'a'.repeat(64),
        title: '<img src=x onerror=alert(1)> [click](javascript:alert(1)) **bold**',
        rationale:
          '# heading\n<script>alert(1)</script> see https://evil.example/x www.evil.example ping @user\n1. step',
        hosts: ['<b>evil</b>'],
      }),
    ]);
    expect(out).not.toMatch(/<[a-z/]/i);
    expect(out).not.toContain('](javascript');
    expect(out).not.toMatch(/^# heading/m);
    expect(out).toContain('&lt;img');
    expect(out).not.toMatch(/https?:/);
    expect(out).not.toMatch(/www\./);
    expect(out).toContain('`@user`');
    expect(out).not.toMatch(/(?<!`)@user/);
    expect(out).toContain('https\\://evil');
  });

  it('does not autolink www. after an underscore or tilde, nor mention after a backslash', () => {
    const out = render([
      finding({
        id: 'a'.repeat(64),
        title: 'x _www.evil.example ~www.evil.example',
        rationale: 'ping \\@user and @org/team',
      }),
    ]);
    expect(out).not.toMatch(/www\.(?!.*\\)/);
    expect(out).toContain('_www\\.evil');
    expect(out).toContain('`@user`');
    expect(out).toContain('`@org/team`');
    expect(out).not.toMatch(/(?<!`)@(?:user|org)/);
  });

  it('fences quotes longer than any backtick run inside', () => {
    const quote = 'use ````` ten `````````` ticks';
    const f = finding({ id: 'a'.repeat(64) });
    f.citations[0] = { ...f.citations[0], quote } as AcceptedFinding['citations'][number];
    const out = render([f]);
    const fence = `${'`'.repeat(11)}text\n${quote}\n${'`'.repeat(11)}`;
    expect(out).toContain(fence);
  });

  it('never prints absolute or credential-like paths, or secrets', () => {
    const f = finding({
      id: 'a'.repeat(64),
      rationale: 'key ghp_abcdefghijklmnopqrstuvwxyz0123456789ab',
    });
    f.citations.push({
      ...f.citations[0],
      path: '/etc/passwd',
      quote: 'x',
      role: 'b',
    } as AcceptedFinding['citations'][number]);
    f.citations.push({
      ...f.citations[0],
      path: 'docs/ghp_abcdefghijklmnopqrstuvwxyz0123456789ab.md',
      quote: 'y',
      role: 'context',
    } as AcceptedFinding['citations'][number]);
    const out = render([f]);
    expect(out).not.toContain('/etc/passwd');
    expect(out).not.toContain('ghp_');
    expect(out).toContain('[absolute path omitted]');
    expect(out).toContain('[credential-like path]');
  });

  it('is deterministic and has no timestamp without a manifest', () => {
    const findings = [finding({ id: 'a'.repeat(64) })];
    expect(render(findings)).toBe(render(findings));
    expect(render(findings)).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(render([])).toContain('No findings.');
  });
});
