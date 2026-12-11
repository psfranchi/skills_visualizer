import { CLIENTS, type Client } from '../analysis/schema';
import type { AgentNode, NodeKind } from '../core';
import type { ClusterTree } from '../layout';
import { CLIENT_LABELS } from './context-model';
import { ENGINE_FILTERS, ENGINE_LABELS, type Filters } from './model';
import type { PaletteItem } from './palette';
import { KIND_LABEL } from './shapes';
import { VIEW_LABELS, VIEWS, type View } from './url-state';

/**
 * Palette item ids: `node:<id>`, `dir:<cluster id>`, `cmd:<name>`, `kind:<kind>`, `engine:<engine>`,
 * `view:<view>`, `lens:<client>` (context stack of that client), `ctxdir:<dir>`.
 */
export interface PaletteContext {
  /** Every node, including ones the filters hide (selecting one reveals it). */
  nodes: readonly AgentNode[];
  /** Ids the current filters show; others are marked "hidden by filters". */
  visibleIds?: ReadonlySet<string>;
  tree: ClusterTree;
  collapsed: ReadonlySet<string>;
  kinds: readonly NodeKind[];
  filters: Filters;
  themeLabel: string;
  /** Selected node, when it is pinned (offers "Unpin"). */
  pinnedSelection: string | null;
  /** Current view and context client (the active ones are marked). */
  view?: View;
  contextClient?: Client;
  /** Directories offered for the context stack. */
  contextDirs?: readonly string[];
}

export function paletteItems(ctx: PaletteContext): PaletteItem[] {
  const { filters } = ctx;
  const items: PaletteItem[] = [
    ...VIEWS.map(
      (v): PaletteItem => ({
        id: `view:${v}`,
        group: 'command',
        label: `Switch view: ${VIEW_LABELS[v]}`,
        ...(v === ctx.view ? { detail: 'current' } : {}),
        keywords: 'view switch tab',
      }),
    ),
    ...CLIENTS.map(
      (c): PaletteItem => ({
        id: `lens:${c}`,
        group: 'command',
        label: `Lens: ${CLIENT_LABELS[c]} context stack`,
        ...(c === ctx.contextClient && ctx.view === 'context' ? { detail: 'current' } : {}),
        keywords: 'lens client effective context loads',
      }),
    ),
    {
      id: 'cmd:theme',
      group: 'command',
      label: 'Toggle theme',
      detail: ctx.themeLabel,
      keywords: 'dark light mode',
    },
    { id: 'cmd:fit', group: 'command', label: 'Fit graph to view', keywords: 'zoom overview' },
    {
      id: 'cmd:zoom-far',
      group: 'command',
      label: 'Zoom: clusters overview',
      keywords: 'semantic out',
    },
    { id: 'cmd:zoom-mid', group: 'command', label: 'Zoom: shapes and names', keywords: 'semantic' },
    {
      id: 'cmd:zoom-close',
      group: 'command',
      label: 'Zoom: cards',
      keywords: 'semantic in details description',
    },
    {
      id: 'cmd:collapse-all',
      group: 'command',
      label: 'Collapse all directories',
      keywords: 'clusters fold',
    },
    {
      id: 'cmd:expand-all',
      group: 'command',
      label: 'Expand all directories',
      keywords: 'clusters unfold',
    },
    {
      id: 'cmd:reset-layout',
      group: 'command',
      label: 'Reset layout (unpin all)',
      keywords: 'pins',
    },
    {
      id: 'cmd:inferred',
      group: 'filter',
      label: filters.showInferred ? 'Hide inferred edges' : 'Show inferred edges',
    },
    {
      id: 'cmd:focus',
      group: 'filter',
      label: filters.focusSelection ? 'Turn focus selection off' : 'Turn focus selection on',
      keywords: 'dim neighborhood',
    },
    {
      id: 'cmd:info',
      group: 'filter',
      label: filters.severities.has('info') ? 'Hide info diagnostics' : 'Show info diagnostics',
      keywords: 'severity',
    },
    { id: 'cmd:export', group: 'command', label: 'Export…', keywords: 'download save' },
    {
      id: 'cmd:export-svg',
      group: 'command',
      label: 'Export as SVG',
      keywords: 'download save image vector',
    },
    {
      id: 'cmd:export-png',
      group: 'command',
      label: 'Export as PNG (2×)',
      keywords: 'download save image raster picture',
    },
    {
      id: 'cmd:export-json',
      group: 'command',
      label: 'Export graph JSON',
      keywords: 'download save data',
    },
    { id: 'cmd:all-kinds', group: 'filter', label: 'Show all kinds' },
    { id: 'cmd:all-engines', group: 'filter', label: 'Show all engines' },
  ];
  if (filters.search !== '')
    items.push({ id: 'cmd:clear-search', group: 'filter', label: 'Clear search' });
  if (ctx.pinnedSelection !== null) {
    items.push({
      id: 'cmd:unpin',
      group: 'command',
      label: 'Unpin selected node',
      keywords: 'pin',
    });
  }
  for (const kind of ctx.kinds) {
    items.push({
      id: `kind:${kind}`,
      group: 'filter',
      label: `Only kind: ${KIND_LABEL[kind]}`,
      keywords: kind,
    });
  }
  for (const engine of ENGINE_FILTERS) {
    items.push({
      id: `engine:${engine}`,
      group: 'filter',
      label: `Only engine: ${ENGINE_LABELS[engine]}`,
    });
  }
  for (const dir of ctx.contextDirs ?? []) {
    items.push({
      id: `ctxdir:${dir}`,
      group: 'directory',
      label: `Context stack at ${dir === '.' ? './' : `${dir}/`}`,
      keywords: 'context lens directory',
    });
  }
  for (const [id, c] of Object.entries(ctx.tree.clusters)) {
    items.push({
      id: `dir:${id}`,
      group: 'directory',
      label: `${ctx.collapsed.has(id) ? 'Expand' : 'Collapse'} ${c.path}/`,
      detail: `${c.size} nodes`,
      keywords: 'directory cluster',
    });
  }
  for (const node of ctx.nodes) {
    const path =
      node.source?.path ??
      (typeof node.attributes.path === 'string' ? node.attributes.path : node.id);
    const hidden = ctx.visibleIds !== undefined && !ctx.visibleIds.has(node.id);
    items.push({
      id: `node:${node.id}`,
      group: 'node',
      label: node.name,
      detail: hidden ? `${path} · hidden by filters` : path,
      keywords: node.kind,
    });
  }
  return items;
}
