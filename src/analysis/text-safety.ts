// Text-only contract for host-written prose (finding title / rationale). Pure: no node:* imports.
//
// Validation rejects unsafe prose (`unsafeTextReason`); renderers must still treat every finding
// string (title, rationale, quotes, hosts) as plain text: set it with `textContent` / React text
// children after `toDisplayText`, never as HTML, Markdown or a link target. H4 must use this.

/** Unicode format characters (`\p{Cf}`: zero-width, bidi, soft hyphen, U+061C, U+180E, tags, BOM). */
const FORMAT = /\p{Cf}/u;

/**
 * Invisible or layout-changing code points: C0 controls except tab / LF / CR, DEL, C1 controls,
 * line / paragraph separators, format characters (`\p{Cf}`, which includes the Unicode tag block
 * U+E0000–E007F) and variation selectors.
 */
export function isControlOrInvisible(codePoint: number): boolean {
  return (
    (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d) ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    codePoint === 0x2028 ||
    codePoint === 0x2029 ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xe0000 && codePoint <= 0xe01ef) ||
    FORMAT.test(String.fromCodePoint(codePoint))
  );
}

function hasControlOrInvisible(text: string): boolean {
  for (const char of text) {
    if (isControlOrInvisible(char.codePointAt(0) ?? 0)) return true;
  }
  return false;
}

/** A lone UTF-16 surrogate. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL = new RegExp(LONE_SURROGATE.source, 'g');
/** Raw HTML: an opening / closing tag or a comment. */
const HTML_TAG = /<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>|<!--/;
/** Script-capable URL schemes (`javascript:`, `vbscript:`, `data:<mime>/`). */
const SCRIPT_URL = /\b(?:javascript|vbscript)\s*:|\bdata\s*:\s*[a-z]+\/[a-z0-9.+-]+/i;

export type UnsafeTextClass = 'lone-surrogate' | 'control-or-invisible' | 'html' | 'script-url';

/** Why `text` is not safe host prose, or null. */
export function unsafeTextReason(text: string): UnsafeTextClass | null {
  if (LONE_SURROGATE.test(text)) return 'lone-surrogate';
  if (hasControlOrInvisible(text)) return 'control-or-invisible';
  if (HTML_TAG.test(text)) return 'html';
  if (SCRIPT_URL.test(text)) return 'script-url';
  return null;
}

/** True when `text` has no lone UTF-16 surrogates. */
export function isWellFormedText(text: string): boolean {
  return !LONE_SURROGATE.test(text);
}

/**
 * Display form of any finding string: lone surrogates → U+FFFD, controls and invisible
 * characters removed. The result is still plain text: render it as text, never as HTML.
 */
export function toDisplayText(text: string): string {
  let out = '';
  for (const char of text.replace(LONE_SURROGATE_GLOBAL, '\uFFFD')) {
    if (!isControlOrInvisible(char.codePointAt(0) ?? 0)) out += char;
  }
  return out;
}
