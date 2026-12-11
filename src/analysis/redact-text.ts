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

/** `scheme://userinfo@` → the userinfo. */
const URL_USERINFO = /[A-Za-z][A-Za-z\d+.-]*:\/\/([^\s/?#@]+)@/dg;
/** `user:pass@host` without a scheme (`app:pw@tcp(db:3306)/app`) → the password. */
const SCHEMELESS_USERINFO = /(?<![\w/:.-])[A-Za-z0-9_.-]+:([^\s:@/]+)@(?=[\w([])/dg;
/** `Bearer X` / `Basic X` → X. */
const AUTH_SCHEME = /\b(?:Bearer|Basic)[ \t]+([A-Za-z0-9._~+/=-]{8,})/dgi;
/** `NAME=value`, `name: value`, `"name": "value"` → value (kept only when NAME looks secret). */
const KEY_VALUE =
  /(?<![A-Za-z0-9_.-])([A-Za-z_][A-Za-z0-9_.-]*)["']?[ \t]*[:=][ \t]*["'`]?([^\s"'`,;&)]+)/dg;
/** `--token value` / `--token=value` → value (kept only when the flag looks secret). */
const SECRET_FLAG = /(?<![\w-])--?([A-Za-z][\w-]*)(?:[ \t]+|=)["']?([^\s"'`]+)/dg;
/** `-pSECRET` (attached short-flag value, `mysql -pX`) when the value has an uppercase letter or digit. */
const SHORT_P_FLAG = /(?<![\w-])-p([^\s"'`]*[A-Z0-9][^\s"'`]*)/dg;
/** Known token prefixes anywhere in a word. */
const PREFIXED_TOKEN =
  /(?<![A-Za-z0-9])(?:ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[abpr]-|sk-|AKIA|eyJ)[A-Za-z0-9_\-.+/=]{8,}/g;
/** Candidate opaque tokens (checked with `looksLikeOpaqueToken`). */
const TOKEN_CANDIDATE = /[A-Za-z0-9_\-+/=]{24,}/g;
/** URLs, for credential-looking path segments. */
const URL = /[A-Za-z][A-Za-z\d+.-]*:\/\/[^\s<>"'`)]+/g;

/** A value that should be masked: not a placeholder and not trivially short. */
function secretValue(value: string): boolean {
  return value.length >= 4 && !PLACEHOLDER.test(value) && !/^(?:Bearer|Basic)$/i.test(value);
}

/** Range of a capture group (regexes use the `d` flag, so `indices` is set). */
function groupSpan(match: RegExpExecArray, group: number): TextSpan | null {
  const range = match.indices?.[group];
  return range ? { start: range[0], end: range[1] } : null;
}

function collect(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  const push = (span: TextSpan | null) => {
    if (span && span.end > span.start) spans.push(span);
  };
  for (const m of text.matchAll(URL_USERINFO)) push(groupSpan(m, 1));
  for (const m of text.matchAll(SCHEMELESS_USERINFO)) push(groupSpan(m, 1));
  for (const m of text.matchAll(AUTH_SCHEME)) push(groupSpan(m, 1));
  for (const m of text.matchAll(KEY_VALUE)) {
    const [, key = '', value = ''] = m;
    if (SECRET_NAME.test(key) && secretValue(value)) push(groupSpan(m, 2));
  }
  for (const m of text.matchAll(SECRET_FLAG)) {
    const [, name = '', value = ''] = m;
    if (SECRET_NAME.test(name) && !value.startsWith('-') && secretValue(value)) {
      push(groupSpan(m, 2));
    }
  }
  for (const m of text.matchAll(SHORT_P_FLAG)) {
    if ((m[1] ?? '').length >= 4) push(groupSpan(m, 1));
  }
  for (const m of text.matchAll(PREFIXED_TOKEN)) {
    push({ start: m.index, end: m.index + m[0].length });
  }
  for (const m of text.matchAll(TOKEN_CANDIDATE)) {
    if (looksLikeOpaqueToken(m[0])) push({ start: m.index, end: m.index + m[0].length });
  }
  for (const m of text.matchAll(URL)) {
    const pathStart = m[0].indexOf('/', m[0].indexOf('://') + 3);
    if (pathStart === -1) continue;
    let offset = m.index + pathStart;
    for (const segment of m[0].slice(pathStart).split(/[/?#&=]/)) {
      if (isCredentialSegment(segment)) push({ start: offset, end: offset + segment.length });
      offset += segment.length + 1;
    }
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
