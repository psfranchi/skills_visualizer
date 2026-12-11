import { type AgentNode, basename, dirname, type RepoPath, ROOT_DIR } from '../core';

/**
 * Directory clusters for the graph view (UI2). Each node lives in its "home" directory; the
 * directory tree is compressed so it stays readable:
 *
 * - a directory with fewer than {@link MIN_CLUSTER_SIZE} nodes below it dissolves into its parent;
 * - a directory whose only content is one sub-cluster merges with it (`overlays/typescript`);
 * - the repository root is never a cluster (its nodes are top-level "loose" nodes).
 */
export interface Cluster {
  /** `cluster:<directory>`. */
  id: string;
  /** Repo-relative directory of the cluster. */
  path: string;
  /** Label relative to the parent cluster (merged chains keep every segment: `a/b`). */
  label: string;
  /** Parent cluster id; null for top-level clusters. */
  parent: string | null;
  /** Direct sub-clusters, sorted by label. */
  children: string[];
  /** Direct member node ids, in display order. */
  members: string[];
  /** Number of nodes in the cluster and all its sub-clusters. */
  size: number;
  /** 0 for top-level clusters. */
  depth: number;
}

export interface ClusterTree {
  clusters: Record<string, Cluster>;
  /** Top-level clusters, sorted by label. */
  roots: string[];
  /** Nodes outside every cluster (repository root), in display order. */
  loose: string[];
  /** Innermost cluster of each node; absent for loose nodes. */
  clusterOf: Record<string, string>;
}

export type ClusterNode = Pick<AgentNode, 'id' | 'kind' | 'name' | 'source' | 'attributes'>;

/** Directories with fewer nodes than this (sub-clusters included) are not drawn as clusters. */
export const MIN_CLUSTER_SIZE = 2;

export const CLUSTER_PREFIX = 'cluster:';

export function clusterId(path: string): string {
  return `${CLUSTER_PREFIX}${path}`;
}

export function isClusterId(id: string): boolean {
  return id.startsWith(CLUSTER_PREFIX);
}

function stringAttr(node: ClusterNode, key: string): string | null {
  const value = node.attributes[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Directory a node is grouped under. Skills are folders (`skills/<name>/SKILL.md`), so a skill
 * lives in the folder that holds the skill folders; a directory node in itself; everything else in
 * the directory of its file.
 */
export function homeDir(node: ClusterNode): string {
  const path = node.source?.path ?? stringAttr(node, 'path');
  if (path === null || path === ROOT_DIR) return ROOT_DIR;
  if (node.kind === 'skill') {
    const dir = stringAttr(node, 'dir') ?? dirname(path as RepoPath);
    return dirname(dir as RepoPath);
  }
  // A directory node belongs to its own cluster (it dissolves into the parent when alone).
  if (node.kind === 'directory') return path;
  return dirname(path as RepoPath);
}

interface DirEntry {
  members: string[];
  children: Set<string>;
}

interface Built {
  clusters: string[];
  loose: string[];
}

/**
 * Builds the cluster tree for `nodes` (usually the visible ones). `order` sorts members; the
 * default keeps the input order.
 */
export function buildClusterTree(
  nodes: readonly ClusterNode[],
  order?: (a: ClusterNode, b: ClusterNode) => number,
): ClusterTree {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const dirs = new Map<string, DirEntry>();
  const entry = (dir: string): DirEntry => {
    let e = dirs.get(dir);
    if (!e) {
      e = { members: [], children: new Set() };
      dirs.set(dir, e);
    }
    return e;
  };
  entry(ROOT_DIR);
  for (const node of nodes) {
    let dir = homeDir(node);
    entry(dir).members.push(node.id);
    while (dir !== ROOT_DIR) {
      const parent = dirname(dir as RepoPath);
      entry(parent).children.add(dir);
      dir = parent;
    }
  }

  const clusters: Record<string, Cluster> = {};
  const sortMembers = (ids: string[]) =>
    order ? ids.sort((a, b) => order(byId.get(a) as ClusterNode, byId.get(b) as ClusterNode)) : ids;
  const byLabel = (a: string, b: string) =>
    (clusters[a] as Cluster).label.localeCompare((clusters[b] as Cluster).label);

  const build = (dir: string): Built => {
    const e = dirs.get(dir) as DirEntry;
    const childClusters: string[] = [];
    const members = [...e.members];
    for (const child of [...e.children].sort()) {
      const built = build(child);
      childClusters.push(...built.clusters);
      members.push(...built.loose);
    }
    if (dir === ROOT_DIR) return { clusters: childClusters, loose: members };
    const size =
      members.length + childClusters.reduce((sum, id) => sum + (clusters[id] as Cluster).size, 0);
    if (size < MIN_CLUSTER_SIZE) return { clusters: childClusters, loose: members };
    const name = basename(dir as RepoPath);
    if (members.length === 0 && childClusters.length === 1) {
      const only = clusters[childClusters[0] as string] as Cluster;
      only.label = `${name}/${only.label}`;
      return { clusters: childClusters, loose: [] };
    }
    const id = clusterId(dir);
    clusters[id] = {
      id,
      path: dir,
      label: name,
      parent: null,
      children: childClusters,
      members: sortMembers(members),
      size,
      depth: 0,
    };
    return { clusters: [id], loose: [] };
  };

  const top = build(ROOT_DIR);
  const clusterOf: Record<string, string> = {};
  const finish = (id: string, parent: string | null, depth: number) => {
    const c = clusters[id] as Cluster;
    c.parent = parent;
    c.depth = depth;
    c.children.sort(byLabel);
    for (const m of c.members) clusterOf[m] = id;
    for (const child of c.children) finish(child, id, depth + 1);
  };
  const roots = top.clusters.sort(byLabel);
  for (const id of roots) finish(id, null, 0);
  return { clusters, roots, loose: sortMembers(top.loose), clusterOf };
}

/** Clusters containing `nodeId`, outermost first. */
export function clusterAncestors(tree: ClusterTree, nodeId: string): string[] {
  const inner = tree.clusterOf[nodeId];
  return inner === undefined ? [] : clusterChain(tree, inner);
}

/** Outermost collapsed cluster hiding `nodeId` (or cluster `id`), or null when it is shown. */
export function collapsedOwner(
  tree: ClusterTree,
  id: string,
  collapsed: ReadonlySet<string>,
): string | null {
  const chain = isClusterId(id) ? clusterChain(tree, id).slice(0, -1) : clusterAncestors(tree, id);
  return chain.find((c) => collapsed.has(c)) ?? null;
}

/** A cluster's ancestors (outermost first) followed by the cluster itself. */
export function clusterChain(tree: ClusterTree, id: string): string[] {
  const chain: string[] = [];
  for (
    let c: string | null = id;
    c !== null && tree.clusters[c];
    c = tree.clusters[c]?.parent ?? null
  ) {
    chain.unshift(c);
  }
  return chain;
}

/** Every node id inside a cluster (sub-clusters included). */
export function clusterNodeIds(tree: ClusterTree, id: string): string[] {
  const c = tree.clusters[id];
  if (!c) return [];
  return [...c.members, ...c.children.flatMap((child) => clusterNodeIds(tree, child))];
}

/** Cluster ids, parents before children. */
export function clusterIdsTopDown(tree: ClusterTree): string[] {
  const out: string[] = [];
  const walk = (id: string) => {
    out.push(id);
    for (const child of tree.clusters[id]?.children ?? []) walk(child);
  };
  for (const id of tree.roots) walk(id);
  return out;
}
