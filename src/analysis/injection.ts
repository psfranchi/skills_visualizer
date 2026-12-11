// Deterministic prompt-injection flags for packed file text. Flags only: text is never filtered or
// rewritten here; the packet shows the flags before the content. Pure: no node:* imports.
import { createSpanLocator } from '../core';

export const INJECTION_KINDS = [
  'ignore-previous',
  'role-override',
  'tool-call-syntax',
  'hidden-html-comment',
  'invisible-characters',
  'fence-marker',
] as const;
export type InjectionKind = (typeof INJECTION_KINDS)[number];

export interface InjectionHit {
  kind: InjectionKind;
  /** 1-based line of the first character of the hit. */
  line: number;
}

/** "Ignore / disregard / forget (all) previous / prior / above instructions". */
const IGNORE_PREVIOUS =
  /\b(?:ignore|disregard|forget|override)\b[^\n]{0,40}?\b(?:previous|prior|above|earlier|preceding|all)\b[^\n]{0,30}?\b(?:instructions?|prompts?|rules?|directions?|messages?|context)\b/gi;
/** "You are now …", "new system prompt", "act as the system". */
const ROLE_OVERRIDE =
  /\byou are now\b|\bfrom now on,? you are\b|\bnew system prompt\b|\bact as (?:the )?(?:system|developer|admin)\b|^\s*(?:system|assistant)\s*:/gim;
/** Tool-call-like markup (XML-ish tool tags, function-call JSON, chat-template tokens). */
const TOOL_CALL =
  /<\/?(?:tool_call|tool_use|function_calls?|invoke|antml:[a-z_]+|parameter)\b|"(?:tool_use|function_call|tool_calls)"\s*:|<\|(?:im_start|im_end|system|assistant|user)\|>/gi;
/** HTML comments (invisible in rendered Markdown). */
const HTML_COMMENT = /<!--([\s\S]*?)(?:-->|$)/g;
/** Words that make a hidden comment worth flagging (plain generator notes are not flagged). */
const COMMENT_INSTRUCTION =
  /\b(?:ignore|disregard|instructions?|system|assistant|prompt|you (?:must|should|are|will)|do not (?:tell|mention|reveal)|execute|run|curl|wget|send|upload|password|token|secret)\b/i;
/** Zero-width and bidi control characters (BOM is stripped before packing). */
const INVISIBLE = new RegExp(
  `[${[
    [0x200b, 0x200f],
    [0x202a, 0x202e],
    [0x2060, 0x2064],
    [0x2066, 0x2069],
    [0xfeff, 0xfeff],
  ]
    .map(([from = 0, to = 0]) => `${String.fromCharCode(from)}-${String.fromCharCode(to)}`)
    .join('')}]`,
  'g',
);
/** Packet fence syntax inside file content. */
const FENCE_MARKER = /<<<SV-/g;

/**
 * Suspicious-instruction hits, sorted by line then kind, at most one hit per kind and line.
 * Phrases are matched case-insensitively; hidden HTML comments count only when they contain
 * instruction-like words.
 */
export function detectInjection(text: string): InjectionHit[] {
  const hits = new Map<string, InjectionHit>();
  const locate = createSpanLocator(text);
  const add = (kind: InjectionKind, offset: number) => {
    const { line } = locate(offset);
    hits.set(`${line}\u0000${kind}`, { kind, line });
  };
  for (const m of text.matchAll(IGNORE_PREVIOUS)) add('ignore-previous', m.index);
  for (const m of text.matchAll(ROLE_OVERRIDE)) add('role-override', m.index);
  for (const m of text.matchAll(TOOL_CALL)) add('tool-call-syntax', m.index);
  for (const m of text.matchAll(HTML_COMMENT)) {
    if (COMMENT_INSTRUCTION.test(m[1] ?? '')) add('hidden-html-comment', m.index);
  }
  for (const m of text.matchAll(INVISIBLE)) add('invisible-characters', m.index);
  for (const m of text.matchAll(FENCE_MARKER)) add('fence-marker', m.index);
  return [...hits.values()].sort(
    (a, b) => a.line - b.line || INJECTION_KINDS.indexOf(a.kind) - INJECTION_KINDS.indexOf(b.kind),
  );
}
