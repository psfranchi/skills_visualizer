// Secret detectors shared by the MCP redactor (src/scanner/adapters/cursor/redact.ts) and the
// analysis packet's body-text redaction. Pure: no node:* imports.

export const REDACTED = '[redacted]';

export const ENV_REFERENCE = /^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;
/** Fail-closed: `pass` also matches `--bypass…`, `key` also matches `--keyboard`. */
export const SECRET_NAME =
  /(token|secret|pass|pwd|api[-_]?key|key|auth|credential|bearer|cookie|session|signature|(?:^|[^a-z])sig(?:[^a-z]|$))/i;
export const TOKEN_PREFIX =
  /^(?:ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[abpr]-|sk-|AKIA|eyJ)/;
const HEX_TOKEN = /^[0-9a-f]{32,}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_CHARS = /^[A-Za-z0-9_\-+/=]{24,}$/;
const CREDENTIAL_SEGMENT = /^[A-Za-z0-9_-]{20,}$/;

export function isEnvReference(value: unknown): value is string {
  return typeof value === 'string' && ENV_REFERENCE.test(value);
}

/** Long path segments mixing letters and digits (`/mcp/<api key>/sse`) look like credentials. */
export function isCredentialSegment(segment: string): boolean {
  return CREDENTIAL_SEGMENT.test(segment) && /[A-Za-z]/.test(segment) && /\d/.test(segment);
}

/** Long opaque tokens mixing lower, upper, and digits; paths (`/…`, `./…`) are left alone. */
export function looksLikeOpaqueToken(value: string): boolean {
  if (HEX_TOKEN.test(value) || UUID.test(value)) return true;
  return (
    OPAQUE_CHARS.test(value) &&
    !value.startsWith('/') &&
    !value.startsWith('.') &&
    /[a-z]/.test(value) &&
    /[A-Z]/.test(value) &&
    /\d/.test(value)
  );
}

// --- Body-text redaction ---------------------------------------------------------

/** Half-open UTF-16 range `[start, end)` into the original text. */
export interface TextSpan {
  start: number;
  end: number;
}

export interface RedactedText {
  /** Text with every detected secret replaced by `[redacted]`. Line breaks are never touched. */
  text: string;
  /** Redacted ranges in the original text, sorted and merged. */
  spans: TextSpan[];
}

/** Values that name a secret instead of holding one (`${env:X}`, `$X`, `<token>`, `process.env.X`). */
const PLACEHOLDER =
  /^(?:\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%|<[^>]*>|process\.env\.[\w.]+|\[redacted\])$/;

/** `scheme://userinfo@` → the userinfo. Starts only at the start of a scheme-like run (linear). */
const URL_USERINFO = /(?<![A-Za-z\d+.-])[A-Za-z][A-Za-z\d+.-]*:\/\/([^\s/?#@]+)@/dg;
/** `user:pass@host` without a scheme (`app:pw@tcp(db:3306)/app`) → the password. */
const SCHEMELESS_USERINFO = /(?<![\w/:.-])[A-Za-z0-9_.-]+:([^\s:@/]+)@(?=[\w([])/dg;
/** `Bearer X` / `Basic X` → X. */
const AUTH_SCHEME = /\b(?:Bearer|Basic)[ \t]+([A-Za-z0-9._~+/=-]{8,})/dgi;
/**
 * `NAME=value`, `name: value`, `"name": "value"`, `name: 'a b c'` → the complete value (kept
 * only when NAME looks secret). Quoted values run to the closing quote on the same line.
 */
const KEY_VALUE =
  /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]*)["']?[ \t]*([:=])[ \t]*(?:"([^"\n]*)"?|'([^'\n]*)'?|`([^`\n]*)`?|([^\s"'`,;&)]+))/dg;
/** `secret_key: |` / `password: >-` / `token:` at end of line → a YAML block or nested value follows. */
const BLOCK_START =
  /^([ \t]*)(?:-[ \t]+)?["']?([A-Za-z_][A-Za-z0-9_.-]*)["']?[ \t]*:[ \t]*(?:[|>][-+0-9]*)?[ \t]*(?:#.*)?$/;
/** `--token value` / `--token=value` → value (kept only when the flag looks secret). */
const SECRET_FLAG = /(?<![\w-])--?([A-Za-z][\w-]*)(?:[ \t]+|=)["']?([^\s"'`]+)/dg;
/** `-pSECRET` (attached short-flag value, `mysql -pX`); masked when it has an uppercase letter or digit. */
const SHORT_P_FLAG = /(?<![\w-])-p([^\s"'`]+)/dg;
/** Known token prefixes anywhere in a word. */
const PREFIXED_TOKEN =
  /(?<![A-Za-z0-9])(?:ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[abpr]-|sk-|AKIA|eyJ)[A-Za-z0-9_\-.+/=]{8,}/g;
/** Candidate opaque tokens (checked with `looksLikeOpaqueToken`). */
const TOKEN_CANDIDATE = /[A-Za-z0-9_\-+/=]{24,}/g;
/** URLs, for query values and credential-looking path segments. Linear: starts at run starts only. */
const URL = /(?<![A-Za-z\d+.-])[A-Za-z][A-Za-z\d+.-]*:\/\/[^\s<>"'`)]+/g;

/** A value that should be masked: not a placeholder and not trivially short. */
function secretValue(value: string, minLength = 4): boolean {
  return (
    value.length >= minLength && !PLACEHOLDER.test(value) && !/^(?:Bearer|Basic)$/i.test(value)
  );
}

/** Range of a capture group (regexes use the `d` flag, so `indices` is set). */
function groupSpan(match: RegExpExecArray, group: number, base: number): TextSpan | null {
  const range = match.indices?.[group];
  return range ? { start: base + range[0], end: base + range[1] } : null;
}

/** Spans in one line (no line break inside); `base` is the line's offset in the text. */
function collectLine(line: string, base: number, push: (span: TextSpan | null) => void): void {
  for (const m of line.matchAll(URL_USERINFO)) push(groupSpan(m, 1, base));
  for (const m of line.matchAll(SCHEMELESS_USERINFO)) push(groupSpan(m, 1, base));
  for (const m of line.matchAll(AUTH_SCHEME)) push(groupSpan(m, 1, base));
  for (const m of line.matchAll(KEY_VALUE)) {
    const [, key = '', separator] = m;
    if (!SECRET_NAME.test(key)) continue;
    const group = [3, 4, 5, 6].find((g) => m[g] !== undefined) ?? 6;
    const value = m[group] ?? '';
    // Quoted and `=` values are syntax, not prose: mask any non-placeholder value.
    const minLength = group !== 6 || separator === '=' ? 1 : 4;
    if (secretValue(value, minLength)) push(groupSpan(m, group, base));
  }
  for (const m of line.matchAll(SECRET_FLAG)) {
    const [, name = '', value = ''] = m;
    if (SECRET_NAME.test(name) && !value.startsWith('-') && secretValue(value)) {
      push(groupSpan(m, 2, base));
    }
  }
  for (const m of line.matchAll(SHORT_P_FLAG)) {
    const value = m[1] ?? '';
    if (value.length >= 4 && /[A-Z0-9]/.test(value)) push(groupSpan(m, 1, base));
  }
  for (const m of line.matchAll(PREFIXED_TOKEN)) {
    push({ start: base + m.index, end: base + m.index + m[0].length });
  }
  for (const m of line.matchAll(TOKEN_CANDIDATE)) {
    if (looksLikeOpaqueToken(m[0])) {
      push({ start: base + m.index, end: base + m.index + m[0].length });
    }
  }
  for (const m of line.matchAll(URL)) {
    const pathStart = m[0].indexOf('/', m[0].indexOf('://') + 3);
    if (pathStart === -1) continue;
    let offset = base + m.index + pathStart;
    let previous = '';
    for (const segment of m[0].slice(pathStart).split(/([/?#&=])/)) {
      if (segment.length > 1 || !/^[/?#&=]$/.test(segment)) {
        // Query values after a secret-looking key, or credential-looking segments.
        const queryValue = previous === '=';
        if (isCredentialSegment(segment) || (queryValue && looksLikeOpaqueToken(segment))) {
          push({ start: offset, end: offset + segment.length });
        }
      }
      previous = segment;
      offset += segment.length;
    }
  }
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function collect(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  const push = (span: TextSpan | null) => {
    if (span && span.end > span.start) spans.push(span);
  };
  /** Indent of a secret key whose block / nested value is being masked, if any. */
  let blockIndent: number | null = null;
  let base = 0;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const content = line.trim();
    if (blockIndent !== null) {
      if (content === '' || indentOf(line) > blockIndent) {
        if (content !== '')
          push({ start: base + indentOf(line), end: base + line.trimEnd().length });
        base += raw.length + 1;
        continue;
      }
      blockIndent = null;
    }
    const block = BLOCK_START.exec(line);
    if (block && SECRET_NAME.test(block[2] ?? '')) blockIndent = (block[1] ?? '').length;
    collectLine(line, base, push);
    base += raw.length + 1;
  }
  return spans;
}

function merge(spans: TextSpan[]): TextSpan[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: TextSpan[] = [];
  for (const span of sorted) {
    const last = out.at(-1);
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else out.push({ ...span });
  }
  return out;
}

/**
 * Masks secrets in free text (Markdown bodies, diagnostics): URL userinfo, `Bearer` / `Basic`
 * credentials, secret-looking `NAME=value` / `name: value` / `--flag value` pairs, `-pX`, known token
 * prefixes, long opaque tokens, and credential-looking URL path segments. Fail-closed: prose
 * that looks like a secret assignment is masked too. Detectors never span a line break, so line
 * numbers of the result match the original.
 */
export function redactText(text: string): RedactedText {
  const spans = merge(collect(text));
  if (spans.length === 0) return { text, spans };
  let out = '';
  let from = 0;
  for (const span of spans) {
    out += text.slice(from, span.start) + REDACTED;
    from = span.end;
  }
  return { text: out + text.slice(from), spans };
}
