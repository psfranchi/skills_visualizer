import { describe, expect, it } from 'vitest';
import { looksLikeOpaqueToken, MAX_PARSED_LINE_CHARS, REDACTED, redactText } from './redact-text';

const S = 'SENTINEL-NOT-A-SECRET-RT';

describe('redactText', () => {
  it('masks common secret shapes in prose and code blocks', () => {
    const lines = [
      `export GITHUB_TOKEN=${S}1`,
      `DATABASE_URL=postgres://app:${S}2@localhost/app`,
      `curl -H "Authorization: Bearer ${S}3" https://api.example.com`,
      `See https://mcp.example.com/sse?api_key=${S}4 for details.`,
      `password: ${S}5`,
      `token ${['ghp', '_'].join('')}${S}6`,
      `dsn app:${S}7@tcp(db:3306)/app`,
      `"apiKey": "${S}8"`,
      `run --token ${S}9 --verbose`,
      `X-Api-Key: ${S}10`,
      `Authorization: Basic ${S}11`,
      `hook https://hooks.example.com/services/${S}12/x`,
      `opaque aB3dE5fG7hJ9kL1mN3pQ5rS7tU9`,
      `mysql -u app -p${S}13 db`,
    ];
    const result = redactText(lines.join('\n'));
    expect(result.text).not.toContain('SENTINEL');
    expect(result.text).not.toContain('aB3dE5fG7hJ9kL1mN3pQ5rS7tU9');
    expect(result.text.split('\n')).toHaveLength(lines.length);
    expect(result.spans.length).toBeGreaterThanOrEqual(lines.length);
    expect(result.text).toContain(`export GITHUB_TOKEN=${REDACTED}`);
    expect(result.text).toContain('run --token [redacted] --verbose');
  });

  it('keeps placeholders, env references, and ordinary prose', () => {
    const text = [
      'API_TOKEN=${env:API_TOKEN}',
      'password: $DB_PASSWORD',
      'token: <YOUR_TOKEN>',
      '--password ${env:PW}',
      'Always use pnpm; never use npm.',
      'Read docs/conventions.md and https://example.com/docs/a-long-readable-path-segment.',
      'Session notes stay short.',
      'find . -print -prune',
    ].join('\n');
    expect(redactText(text)).toEqual({ text, spans: [] });
  });

  it('reports merged spans in original offsets', () => {
    const text = `a token=${S}X b`;
    const { spans } = redactText(text);
    expect(spans).toEqual([{ start: 8, end: 8 + `${S}X`.length }]);
  });

  it('never joins lines', () => {
    const text = `Bearer\n${S}LONGVALUE123`;
    expect(redactText(text).text.split('\n')).toHaveLength(2);
  });
});

describe('redactText: syntax-aware values', () => {
  it('masks complete quoted, query, and short assigned values', () => {
    const text = [
      `password: "correct horse ${S}Q1 staple"`,
      `"client_secret": '${S}Q2 with spaces'`,
      `See https://api.example.com/v1?user=me&access_token=${S}Q3&x=1#frag`,
      'db_password=abc',
      `token = \`${S}Q4 tail\``,
    ].join('\n');
    const out = redactText(text).text;
    expect(out).not.toMatch(/SENTINEL|horse|staple|with spaces|tail|=abc/);
    expect(out).toContain('user=me');
  });

  it('finds secrets inside non-secret values: quoted fields and URL values', () => {
    const text = [
      `note: "see token=${S}N1 here"`,
      `url: https://api.example.com/v1?token=${S}N2&x=1`,
      `endpoint="https://h/x?api_key=${S}N3"`,
    ].join('\n');
    expect(redactText(text).text).not.toContain('SENTINEL');
  });

  it('masks quoted values through escaped quotes', () => {
    const text = [
      `password: "abc\\"${S}E1\\" tail"`,
      `secret: 'it''s ${S}E2'`,
      `{"apiKey": "x\\"${S}E3"}`,
    ].join('\n');
    expect(redactText(text).text).not.toContain('SENTINEL');
  });

  it('masks YAML block scalars and nested values under secret keys', () => {
    const text = [
      'config:',
      '  api_key: |',
      `    ${S}Y1-line-one`,
      `    ${S}Y2 line two`,
      '  password: >-',
      `    folded ${S}Y3`,
      '  credentials:',
      `    user: app`,
      `    pass: ${S}Y4`,
      '  name: visible',
    ].join('\n');
    const out = redactText(text).text;
    expect(out).not.toContain('SENTINEL');
    expect(out).not.toContain('user: app');
    expect(out).toContain('  name: visible');
    expect(out.split('\n')).toHaveLength(10);
  });
});

describe('redactText: arbiter acceptance (PR #10)', () => {
  it('--password samplevalue token=othervalue leaks neither value', () => {
    const out = redactText('--password samplevalue token=othervalue').text;
    expect(out).not.toContain('samplevalue');
    expect(out).not.toContain('othervalue');
  });

  it('--password abc,defgh leaks no part of the value', () => {
    const out = redactText('run --password abc,defgh --verbose').text;
    expect(out).not.toMatch(/abc|defgh/);
    expect(out).toBe(`run --password ${REDACTED} --verbose`);
  });

  it('50k repetitions of token=<x finish under 200 ms with no leak', () => {
    const line = `${'token=<x'.repeat(50_000)} SENTINEL-NOT-A-SECRET-RTX`;
    const started = performance.now();
    const out = redactText(line).text;
    expect(performance.now() - started).toBeLessThan(200);
    expect(out).not.toContain('SENTINEL');
    expect(out).toBe(REDACTED);
  });

  it('masks single-quoted JS values through an escaped apostrophe', () => {
    const out = redactText(`const password = 'it\\'s ${S}JS1 here';`).text;
    expect(out).not.toContain('SENTINEL');
  });

  it('caps value-read work per line: repeated keys under the length cap mask the line, linearly', () => {
    const line = 'token=<x'.repeat(500);
    expect(redactText(line).text).toBe(REDACTED);
    const text = Array.from({ length: 250 }, () => line).join('\n');
    const started = performance.now();
    const out = redactText(text).text;
    expect(performance.now() - started).toBeLessThan(1500);
    expect(out.split('\n').every((l) => l === REDACTED)).toBe(true);
  });

  it('replaces only long lines that contain a secret-looking key', () => {
    const long = 'word '.repeat(MAX_PARSED_LINE_CHARS);
    expect(redactText(long).text).toBe(long);
    expect(redactText(`${long}token=abc`).text).toBe(REDACTED);
    expect(redactText(`a\n${long}api_key=x\nb`).text).toBe(`a\n${REDACTED}\nb`);
  });
});

describe('redactText: performance', () => {
  it('stays linear on very long lines', () => {
    const shapes = [
      'a'.repeat(400_000),
      'ab+'.repeat(130_000),
      '-p-'.repeat(130_000),
      'x://'.repeat(100_000),
      'a:b'.repeat(130_000),
      'token='.repeat(60_000),
      `a:${' '.repeat(400_000)}x`,
      `token: |${' '.repeat(400_000)}x`,
      `- "k"${' \t'.repeat(200_000)}`,
      `password: "${'x\\'.repeat(130_000)}`,
      `note: "${'token='.repeat(60_000)}`,
      'a=a'.repeat(130_000),
    ];
    for (const line of shapes) {
      const started = performance.now();
      redactText(line);
      expect(performance.now() - started, line.slice(0, 12)).toBeLessThan(1500);
    }
  });
});

describe('looksLikeOpaqueToken', () => {
  it('flags long mixed tokens, hex, and UUIDs but not paths', () => {
    expect(looksLikeOpaqueToken('aB3dE5fG7hJ9kL1mN3pQ5rS7tU9')).toBe(true);
    expect(looksLikeOpaqueToken('0123456789abcdef0123456789abcdef')).toBe(true);
    expect(looksLikeOpaqueToken('123e4567-e89b-12d3-a456-426614174000')).toBe(true);
    expect(looksLikeOpaqueToken('/usr/Local/Bin2/someThing/else')).toBe(false);
    expect(looksLikeOpaqueToken('short1A')).toBe(false);
  });
});
