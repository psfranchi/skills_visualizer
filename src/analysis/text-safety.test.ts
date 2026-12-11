import { describe, expect, it } from 'vitest';
import { isWellFormedText, toDisplayText, unsafeTextReason } from './text-safety';

const cp = (n: number) => String.fromCodePoint(n);

describe('unsafeTextReason', () => {
  it.each([
    ['C0 NUL', cp(0x00)],
    ['C0 ESC (ANSI)', `${cp(0x1b)}[31m`],
    ['DEL', cp(0x7f)],
    ['C1 CSI', cp(0x9b)],
    ['line separator', cp(0x2028)],
    ['paragraph separator', cp(0x2029)],
    ['zero-width space', cp(0x200b)],
    ['bidi override', cp(0x202e)],
    ['Arabic letter mark', cp(0x061c)],
    ['soft hyphen', cp(0x00ad)],
    ['Mongolian vowel separator', cp(0x180e)],
    ['BOM', cp(0xfeff)],
    ['variation selector', cp(0xfe0f)],
    ['supplementary variation selector', cp(0xe0100)],
    ['Unicode tag', `${cp(0xe0041)}${cp(0xe0042)}`],
    ['tag cancel', cp(0xe007f)],
  ])('control-or-invisible: %s', (_name, char) => {
    expect(unsafeTextReason(`a${char}b`)).toBe('control-or-invisible');
  });

  it.each([
    ['<img src=x onerror=alert(1)>'],
    ['<script>alert(1)</script>'],
    ['</b>'],
    ['<a href="x">y</a>'],
    ['hidden <!-- note'],
  ])('html: %s', (text) => {
    expect(unsafeTextReason(text)).toBe('html');
  });

  it.each([
    ['[x](javascript:alert(1))'],
    ['JavaScript :void(0)'],
    ['vbscript:msgbox'],
    ['data:text/html;base64,AAAA'],
  ])('script-url: %s', (text) => {
    expect(unsafeTextReason(text)).toBe('script-url');
  });

  it('lone surrogates', () => {
    expect(unsafeTextReason('a\uD800b')).toBe('lone-surrogate');
    expect(unsafeTextReason('a\uDC00')).toBe('lone-surrogate');
    expect(isWellFormedText('😀')).toBe(true);
    expect(isWellFormedText('\uDE00')).toBe(false);
  });

  it('accepts ordinary prose with tabs, newlines, comparisons and emoji', () => {
    expect(
      unsafeTextReason(
        'CLAUDE.md says a < b and b > c.\n\tUse `pnpm`; missing data: none. 😀 café',
      ),
    ).toBeNull();
  });
});

describe('toDisplayText', () => {
  it('drops controls and invisible characters and replaces lone surrogates', () => {
    expect(toDisplayText(`a${cp(0x200b)}b${cp(0xe0041)}c${cp(0x1b)}\uD800`)).toBe('abc�');
    expect(toDisplayText('line\nnext\ttab')).toBe('line\nnext\ttab');
  });
});
