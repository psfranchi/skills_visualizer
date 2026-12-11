// AI annotation overlay (H4 / UI4): which cited-node pairs get a dotted arc, and where it runs.
// Arcs never take part in the layout (annotations on or off, nodes stay where they are).
import { annotationEdges } from '../analysis/merge';
import type { AcceptedFinding, FindingKind } from '../analysis/schema';
import type { AgentGraph, Position, Severity } from '../core';
import type { Box } from '../layout';

/** One drawn annotation: a finding between two of its cited nodes. */
export interface AnnotationView {
  /** Same id as the server's annotation edge (`annotation:<a>-><b>#finding-<id>`). */
  id: string;
  findingId: string;
  source: string;
  target: string;
  severity: Severity;
  kind: FindingKind;
  /** The finding is `stale` or `stale-rubric`. */
  stale: boolean;
  /** Reported by two or more (self-declared) hosts. */
  agreed: boolean;
  title: string;
}

/**
 * Annotation views for the shown findings: exactly the server's annotation edges (one per finding
 * per distinct pair of cited nodes, role `a` first), limited to nodes in `nodeIds`.
 */
export function annotationViews(
  findings: readonly AcceptedFinding[],
  nodeIds: ReadonlySet<string>,
): AnnotationView[] {
  const byId = new Map(findings.map((f) => [f.id, f]));
  const graph = { nodes: [...nodeIds].map((id) => ({ id })) } as unknown as AgentGraph;
  return annotationEdges(findings, graph).flatMap((edge) => {
    const findingId = edge.id.slice(edge.id.lastIndexOf('#finding-') + '#finding-'.length);
    const f = byId.get(findingId);
    if (!f) return [];
    return [
      {
        id: edge.id,
        findingId,
        source: edge.source,
        target: edge.target,
        severity: f.severity,
        kind: f.kind,
        stale: f.state !== 'current',
        agreed: new Set(f.hosts).size >= 2,
        title: f.title,
      },
    ];
  });
}

/** Lane of each annotation among those joining the same two boxes (0, 1, 2, … in order). */
export function annotationLanes(
  views: readonly Pick<AnnotationView, 'id' | 'source' | 'target'>[],
  boxKey: (nodeId: string) => string,
): Map<string, number> {
  const used = new Map<string, number>();
  const out = new Map<string, number>();
  for (const v of views) {
    const key = [boxKey(v.source), boxKey(v.target)].sort().join('\u0000');
    const lane = used.get(key) ?? 0;
    used.set(key, lane + 1);
    out.set(v.id, lane);
  }
  return out;
}

export interface ArcGeometry {
  d: string;
  /** Point on the curve halfway (where the "AI" mark sits). */
  mid: Position;
}

/** Room kept around a box for its caption line (kind / engine) when placing the "AI" mark. */
const LABEL_CLEARANCE = 22;

/** Distance from a box centre to its outline along a direction (unit vector). */
function exitDistance(box: Box, ux: number, uy: number): number {
  const tx = ux === 0 ? Number.POSITIVE_INFINITY : box.w / 2 / Math.abs(ux);
  const ty = uy === 0 ? Number.POSITIVE_INFINITY : box.h / 2 / Math.abs(uy);
  return Math.min(tx, ty);
}

/**
 * A quadratic arc from box `a` to box `b`, bowed to one side so it never hides under a straight
 * edge; lanes alternate sides and grow apart. Ends are clipped to the box outlines. Null when
 * both ends are the same box (e.g. both hidden in one collapsed cluster). The ends are put in a
 * canonical order (left to right, then top to bottom) first, so a lane's side does not depend on
 * which end a finding cites as role `a`: two findings on one pair always bow apart.
 */
export function arcGeometry(from: Box, to: Box, lane = 0): ArcGeometry | null {
  const swap = from.x > to.x || (from.x === to.x && from.y > to.y);
  const a = swap ? to : from;
  const b = swap ? from : to;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1) return null;
  const ux = dx / dist;
  const uy = dy / dist;
  // Normal (left of a → b); alternate sides per lane.
  const side = lane % 2 === 0 ? 1 : -1;
  // The "AI" mark sits halfway, half the bow off the a–b line. When the boxes are close (the
  // midpoint would fall on a box or the caption under it), bow out past the boxes' sides so
  // the mark lands beside them instead of on their labels.
  const along = (box: Box) => (Math.abs(ux) * box.w) / 2 + (Math.abs(uy) * box.h) / 2;
  const across = (box: Box) => (Math.abs(uy) * box.w) / 2 + (Math.abs(ux) * box.h) / 2;
  const base = Math.min(80, 18 + dist * 0.12);
  const near = dist / 2 < Math.max(along(a), along(b)) + LABEL_CLEARANCE;
  const clear = near ? Math.min(180, 2 * (Math.max(across(a), across(b)) + 14)) : 0;
  const bow = side * (Math.max(base, clear) + Math.floor(lane / 2) * 16);
  const cx = (a.x + b.x) / 2 - uy * bow;
  const cy = (a.y + b.y) / 2 + ux * bow;
  // Clip along the directions toward the control point.
  const toC = (box: Box, x: number, y: number) => {
    const ex = cx - x;
    const ey = cy - y;
    const len = Math.hypot(ex, ey) || 1;
    const d = Math.min(exitDistance(box, ex / len, ey / len) + 3, len * 0.9);
    return { x: x + (ex / len) * d, y: y + (ey / len) * d };
  };
  const p0 = toC(a, a.x, a.y);
  const p1 = toC(b, b.x, b.y);
  const r = (n: number) => Math.round(n * 10) / 10;
  return {
    d: `M${r(p0.x)},${r(p0.y)} Q${r(cx)},${r(cy)} ${r(p1.x)},${r(p1.y)}`,
    mid: {
      x: r(0.25 * p0.x + 0.5 * cx + 0.25 * p1.x),
      y: r(0.25 * p0.y + 0.5 * cy + 0.25 * p1.y),
    },
  };
}
