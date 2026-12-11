import type { AgentGraph, AgentNode, GraphDiagnostic, NodeKind, Severity } from '../core';
import type { ClusterTree } from '../layout';
import { activationLabel } from './activation';
import { diagnosticsForNode, ENGINE_LABELS, nodeEngine } from './model';
import { KIND_LABEL, nodeCaption } from './shapes';

const SEVERITY_RANK: Record<Severity, number> = { info: 0, warning: 1, error: 2 };

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === 'string' && v.trim() !== '');
  }
  if (typeof value === 'string' && value.trim() !== '') {
    return value
      .split(',')
      .map((v) => v.trim())
      .filter((v) => v !== '');
  }
  return [];
}

/** Rule `globs`, or a skill's `paths` (legacy `globs`). */
export function nodePatterns(node: Pick<AgentNode, 'kind' | 'attributes'>): string[] {
  if (node.kind === 'rule') return stringList(node.attributes.globs);
  if (node.kind === 'skill') {
    const paths = stringList(node.attributes.paths);
    return paths.length > 0 ? paths : stringList(node.attributes.globs);
  }
  return [];
}

export function nodeDescription(node: Pick<AgentNode, 'attributes'>): string | null {
  const value = node.attributes.description;
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  return text === '' ? null : text;
}

/** Splits `text` into at most `lines` lines of ≤ `width` characters, ellipsing the rest. */
export function wrapText(text: string, width: number, lines: number): string[] {
  const words = text.split(' ');
  const out: string[] = [];
  let current = '';
  for (let i = 0; i < words.length; i++) {
    const word = words[i] as string;
    const next = current === '' ? word : `${current} ${word}`;
    if (next.length <= width) {
      current = next;
      continue;
    }
    if (current !== '') out.push(current);
    current = word.length > width ? `${word.slice(0, width - 1)}…` : word;
    if (out.length === lines) {
      current = '';
      break;
    }
  }
  if (current !== '' && out.length < lines) out.push(current);
  const used = out.join(' ').replace(/…/g, '').length;
  if (out.length === lines && used < text.length - 1) {
    const last = out[lines - 1] as string;
    out[lines - 1] = last.endsWith('…') ? last : `${last.slice(0, Math.max(1, width - 1))}…`;
  }
  return out;
}

/** Text lines of a close-zoom card (under the node shape). */
export interface CardLines {
  description: string[];
  globs: string | null;
  badges: string;
}

export function nodeCardLines(
  node: Pick<AgentNode, 'kind' | 'attributes' | 'id'>,
  diagnosticCount: number,
  width: number,
): CardLines {
  const description = nodeDescription(node);
  const patterns = nodePatterns(node);
  const badges = [ENGINE_LABELS[nodeEngine(node as AgentNode)], nodeCaption(node)];
  if (diagnosticCount > 0) {
    badges.push(`${diagnosticCount} diagnostic${diagnosticCount === 1 ? '' : 's'}`);
  }
  const globs = patterns.length > 0 ? `globs: ${patterns.join(', ')}` : null;
  // The card band holds three lines under the badges: globs take one from the description.
  return {
    description: description ? wrapText(description, width, globs ? 1 : 2) : [],
    globs: globs ? (wrapText(globs, width, 1)[0] ?? null) : null,
    badges: badges.join(' · '),
  };
}

export interface HoverCardModel {
  id: string;
  name: string;
  kind: NodeKind;
  kindLabel: string;
  engine: string;
  path: string | null;
  description: string | null;
  activation: string | null;
  globs: string[];
  /** Worst-first, at most {@link HOVER_DIAGNOSTICS}. */
  diagnostics: GraphDiagnostic[];
  /** All diagnostics at the shown severities. */
  diagnosticCount: number;
  contentHash: string | null;
  pinned: boolean;
}

export const HOVER_DIAGNOSTICS = 3;

export function hoverCardModel(
  graph: AgentGraph,
  node: AgentNode,
  severities: ReadonlySet<Severity>,
  pinned: boolean,
): HoverCardModel {
  const diagnostics = diagnosticsForNode(graph, node, severities)
    .map((d, i) => ({ d, i }))
    .sort((a, b) => SEVERITY_RANK[b.d.severity] - SEVERITY_RANK[a.d.severity] || a.i - b.i)
    .map(({ d }) => d);
  const path =
    node.source?.path ?? (typeof node.attributes.path === 'string' ? node.attributes.path : null);
  return {
    id: node.id,
    name: node.name,
    kind: node.kind,
    kindLabel: KIND_LABEL[node.kind],
    engine: ENGINE_LABELS[nodeEngine(node)],
    path,
    description: nodeDescription(node),
    activation: activationLabel(node.attributes.activation),
    globs: nodePatterns(node),
    diagnostics: diagnostics.slice(0, HOVER_DIAGNOSTICS),
    diagnosticCount: diagnostics.length,
    contentHash: node.source?.contentHash ?? null,
    pinned,
  };
}

/** Human size: bytes and a rough token estimate (≈ 4 bytes per token). */
export function formatSize(bytes: number): string {
  const tokens = Math.max(1, Math.round(bytes / 4));
  const size = bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} kB`;
  return `${size} · ~${tokens.toLocaleString('en-US')} tokens`;
}

export interface ClusterSummary {
  size: number;
  /** Kind counts, largest first. */
  kinds: [NodeKind, number][];
  worst: Severity | null;
  /** Worst severity among the cluster's own members (sub-clusters excluded). */
  directWorst: Severity | null;
  /** Nodes with a diagnostic at the shown severities. */
  issues: number;
  /** Nodes per worst severity (a node with a warning and an error counts as one error). */
  counts: Partial<Record<Severity, number>>;
}

export function clusterSummary(
  tree: ClusterTree,
  id: string,
  kindOf: ReadonlyMap<string, NodeKind>,
  severities: ReadonlyMap<string, Severity>,
): ClusterSummary {
  const counts = new Map<NodeKind, number>();
  let worst: Severity | null = null;
  let directWorst: Severity | null = null;
  let issues = 0;
  let size = 0;
  const bySeverity: Partial<Record<Severity, number>> = {};
  const visit = (clusterId: string) => {
    const c = tree.clusters[clusterId];
    if (!c) return;
    for (const m of c.members) {
      size++;
      const kind = kindOf.get(m);
      if (kind) counts.set(kind, (counts.get(kind) ?? 0) + 1);
      const s = severities.get(m);
      if (s) {
        issues++;
        bySeverity[s] = (bySeverity[s] ?? 0) + 1;
        if (worst === null || SEVERITY_RANK[s] > SEVERITY_RANK[worst]) worst = s;
        if (
          clusterId === id &&
          (directWorst === null || SEVERITY_RANK[s] > SEVERITY_RANK[directWorst])
        ) {
          directWorst = s;
        }
      }
    }
    for (const child of c.children) visit(child);
  };
  visit(id);
  const kinds = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { size, kinds, worst, directWorst, issues, counts: bySeverity };
}

/** Warning / error node counts as `1 error, 2 warnings` (worst first); empty when none. */
export function issueCountText(counts: Partial<Record<Severity, number>>): string {
  const parts: string[] = [];
  for (const severity of ['error', 'warning'] as const) {
    const n = counts[severity] ?? 0;
    if (n > 0) parts.push(`${n} ${severity}${n === 1 ? '' : 's'}`);
  }
  return parts.join(', ');
}

/** `11 skills · 2 files`: the top kinds of a collapsed cluster. */
export function kindSummaryText(kinds: readonly [NodeKind, number][], max = 2): string {
  const parts = kinds
    .slice(0, max)
    .map(([kind, n]) => `${n} ${KIND_LABEL[kind]}${n === 1 ? '' : 's'}`);
  const rest = kinds.slice(max).reduce((sum, [, n]) => sum + n, 0);
  if (rest > 0) parts.push(`${rest} other`);
  return parts.join(' · ');
}

/**
 * Top-left of a hover card next to a node rectangle (container pixels): right of the node when it
 * fits, else left of it, else overlapping; vertically aligned with the node, kept inside the frame.
 */
export function hoverCardPosition(
  rect: { left: number; top: number; right: number; bottom: number },
  frame: { width: number; height: number },
  card: { width: number; height: number },
  gap = 10,
): { left: number; top: number } {
  const margin = 8;
  let left = rect.right + gap;
  if (left + card.width > frame.width - margin) left = rect.left - gap - card.width;
  if (left < margin) left = Math.max(margin, frame.width - margin - card.width);
  const top = Math.min(
    Math.max(margin, rect.top),
    Math.max(margin, frame.height - margin - card.height),
  );
  return { left, top };
}

/** Height of the quick-action bar drawn just above a hovered node. */
export const HOVER_ACTIONS_HEIGHT = 26;

/** Top-left of the quick-action bar: on the node's top edge, flipped below it near the top. */
export function hoverActionsPosition(
  rect: { left: number; top: number; right: number; bottom: number },
  frame: { width: number; height: number },
): { left: number; top: number } {
  const top = rect.top - HOVER_ACTIONS_HEIGHT - 2;
  return {
    left: Math.max(4, Math.min(rect.left, frame.width - 240)),
    top: top >= 4 ? top : rect.bottom + 2,
  };
}
