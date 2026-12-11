import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type AgentGraph, type AgentNode, NODE_KINDS, type NodeKind, type RepoPath } from '../core';
import { buildClusterTree, clusterAncestors, clusterIdsTopDown, layoutClustered } from '../layout';
import type { Meta } from '../server/app';
import { editableSkillPaths, nodeIsEditable } from '../source-editing';
import {
  fetchGraph,
  fetchMeta,
  fetchViewState,
  rescan,
  saveViewState,
  saveViewStateOnExit,
} from './api';
import { CommandPalette } from './CommandPalette';
import { type Camera, type CameraTarget, GraphCanvas, type Viewport } from './GraphCanvas';
import type { ClusterView, NodeAction } from './graph-render';
import { HoverCard } from './HoverCard';
import { Inspector } from './Inspector';
import { Legend } from './Legend';
import { instructionLoadPath } from './load-path';
import {
  type Filters,
  filtersChangingFit,
  focusNeighborhood,
  listedNodes,
  nodeDiagnosticCounts,
  nodeSeverities,
  revealFilters,
  searchMatches,
  structureKey,
  visibleGraph,
} from './model';
import { NodeList } from './NodeList';
import { clusterSummary, hoverCardModel } from './node-card';
import { opensPalette, type PaletteItem } from './palette';
import { paletteItems } from './palette-items';
import { DebouncedSaver } from './pin-saver';
import { type Pins, prunePins } from './pins';
import { scaleForLevel } from './semantic-zoom';
import { Toolbar } from './Toolbar';
import { THEME_LABELS } from './theme';
import {
  ALL_CLUSTERS,
  compactCollapsed,
  decodeUrlState,
  encodeUrlState,
  historyKey,
  type UrlState,
} from './url-state';
import { useTheme } from './use-theme';

const SAVE_DELAY_MS = 500;
/** Zoom / pan reach the URL after this quiet period (minimap drags emit one gesture per move). */
const VIEWPORT_WRITE_MS = 300;
/** Longest a back / forward camera restoration may suppress URL writes. */
const RESTORE_TIMEOUT_MS = 2000;

/** Persists pins after a quiet period; `flush` saves immediately; leaving the page flushes. */
function usePinPersistence(onError: (message: string) => void) {
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const [saver] = useState(
    () =>
      new DebouncedSaver<Pins>(
        {
          save: (pinned) =>
            saveViewState({ schemaVersion: 1, pinned }).catch((error: unknown) =>
              onErrorRef.current(
                error instanceof Error ? error.message : 'Saving view state failed',
              ),
            ),
          saveOnExit: (pinned) => saveViewStateOnExit({ schemaVersion: 1, pinned }),
          setTimer: (callback, ms) => setTimeout(callback, ms),
          clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
        },
        SAVE_DELAY_MS,
      ),
  );
  useEffect(() => {
    const onPageHide = () => saver.flushOnExit();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') saver.flushOnExit();
    };
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibility);
      saver.dispose();
    };
  }, [saver]);
  const schedule = useCallback((pinned: Pins) => saver.schedule(pinned), [saver]);
  const flush = useCallback((pinned: Pins) => saver.flush(pinned), [saver]);
  return { schedule, flush };
}

/** Kind order (instruction first), then name: member order inside clusters. */
function nodeOrder(
  a: Pick<AgentNode, 'kind' | 'name' | 'id'>,
  b: Pick<AgentNode, 'kind' | 'name' | 'id'>,
) {
  return (
    NODE_KINDS.indexOf(a.kind) - NODE_KINDS.indexOf(b.kind) ||
    a.name.localeCompare(b.name) ||
    a.id.localeCompare(b.id)
  );
}

function hashText(): string {
  return window.location.hash.replace(/^#/, '');
}

export function App() {
  /** View state from the URL fragment at startup (shareable links). */
  const [initial] = useState<UrlState>(() => decodeUrlState(window.location.hash));
  const [meta, setMeta] = useState<Meta | null>(null);
  const [graph, setGraph] = useState<AgentGraph | null>(null);
  const [pinned, setPinned] = useState<Pins>({});
  const [filters, setFilters] = useState<Filters>(initial.filters);
  const [selectedId, setSelectedId] = useState<string | null>(initial.selected);
  /** Collapsed cluster ids as stored; `*` (ALL_CLUSTERS) means every cluster ("collapse all"). */
  const [collapsedState, setCollapsedState] = useState<ReadonlySet<string>>(
    () => new Set(initial.collapsed),
  );
  const [camera, setCamera] = useState<Camera>({ token: 0, target: { type: 'fit' } });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pins = usePinPersistence(setError);
  const theme = useTheme();
  /** Value to persist after the next pinned render; null means no pending save. */
  const pendingSave = useRef<Pins | null>(null);
  /** Last viewport reported by the canvas (URL `z`); not React state, zooming never re-renders. */
  const zoomRef = useRef<Viewport | null>(initial.zoom);
  /** History key of the current entry: a different key pushes, the same key replaces. */
  const historyKeyRef = useRef(historyKey(initial));
  /** Navigation state (selection, filters, collapse) last written to the URL. */
  const committedNavRef = useRef<UrlState>(initial);
  /** Bumped to cancel a scheduled viewport write (timer or microtask). */
  const viewportSeq = useRef(0);
  /** Pending debounced viewport write. */
  const viewportTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Set while back / forward restores an entry's camera: its zoom must not be rewritten. */
  const restoringRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const moveCamera = useCallback((target: CameraTarget) => {
    setCamera((c) => ({ token: c.token + 1, target }));
  }, []);

  useEffect(() => {
    Promise.all([fetchMeta(), fetchGraph(), fetchViewState()]).then(
      ([m, g, view]) => {
        setMeta(m);
        setGraph(g);
        const known = new Set(g.nodes.map((n) => n.id));
        const pruned = prunePins(view.pinned, known);
        setPinned(pruned);
        if (pruned !== view.pinned) pendingSave.current = pruned;
        if (initial.selected !== null && !known.has(initial.selected)) {
          // Unknown selection in a shared link: canonicalise the entry (replace, not push).
          const canonical = { ...initial, selected: null };
          historyKeyRef.current = historyKey(canonical);
          committedNavRef.current = canonical;
          setSelectedId(null);
        }
        moveCamera(initial.zoom ? { type: 'view', view: initial.zoom } : { type: 'fit' });
      },
      (e: unknown) => setError(e instanceof Error ? e.message : 'Loading failed'),
    );
  }, [initial, moveCamera]);

  // Drop pins for nodes that disappeared after rescan / edit apply.
  useEffect(() => {
    if (!graph) return;
    const known = new Set(graph.nodes.map((n) => n.id));
    setPinned((current) => {
      const next = prunePins(current, known);
      if (next !== current) pendingSave.current = next;
      return next;
    });
  }, [graph]);

  // Persist outside setState updaters so StrictMode does not double-schedule.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when `pinned` changes; body reads pendingSave ref.
  useEffect(() => {
    if (pendingSave.current === null) return;
    const toSave = pendingSave.current;
    pendingSave.current = null;
    pins.schedule(toSave);
  }, [pinned, pins]);

  const visible = useMemo(() => (graph ? visibleGraph(graph, filters) : null), [graph, filters]);
  const matches = useMemo(
    () => (graph ? searchMatches(graph.nodes, filters.search) : null),
    [graph, filters.search],
  );
  // Clusters and Dagre rerun only when the visible structure changes: search, focus and severity
  // toggles produce a new `visible` object with the same ids and must not relayout.
  const visibleKey = visible ? structureKey(visible) : '';
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by structure (visibleKey), not by the `visible` object identity.
  const tree = useMemo(
    () =>
      buildClusterTree(
        graph && visible ? graph.nodes.filter((n) => visible.nodeIds.has(n.id)) : [],
        nodeOrder,
      ),
    [graph, visibleKey],
  );
  const allClusterIds = useMemo(() => Object.keys(tree.clusters), [tree]);
  const allClusterIdsRef = useRef(allClusterIds);
  allClusterIdsRef.current = allClusterIds;
  /** Effective collapsed set (`*` expanded to the current clusters). */
  const collapsed = useMemo<ReadonlySet<string>>(
    () => (collapsedState.has(ALL_CLUSTERS) ? new Set(allClusterIds) : collapsedState),
    [collapsedState, allClusterIds],
  );
  /** Updates the collapsed set from its effective value (`*` materialised first). */
  const setCollapsed = useCallback(
    (update: ReadonlySet<string> | ((current: ReadonlySet<string>) => ReadonlySet<string>)) =>
      setCollapsedState((current) => {
        if (typeof update !== 'function') return update;
        const effective = current.has(ALL_CLUSTERS) ? new Set(allClusterIdsRef.current) : current;
        const next = update(effective);
        return next === effective ? current : next;
      }),
    [],
  );
  const collapsedKey = [...collapsed].sort().join('\n');
  // biome-ignore lint/correctness/useExhaustiveDependencies: keyed by structure (visibleKey) and the collapsed set's contents.
  const layout = useMemo(
    () =>
      graph && visible
        ? layoutClustered(graph, tree, {
            visibleIds: visible.nodeIds,
            visibleEdgeIds: visible.edgeIds,
            pinned,
            collapsed,
          })
        : null,
    [graph, visibleKey, tree, pinned, collapsedKey],
  );
  const severities = useMemo(
    () => (graph ? nodeSeverities(graph, filters.severities) : new Map()),
    [graph, filters.severities],
  );
  const diagnosticCounts = useMemo(
    () => (graph ? nodeDiagnosticCounts(graph, filters.severities) : new Map<string, number>()),
    [graph, filters.severities],
  );
  const kindCounts = useMemo(() => {
    const counts = new Map<NodeKind, number>();
    for (const n of graph?.nodes ?? []) counts.set(n.kind, (counts.get(n.kind) ?? 0) + 1);
    return counts;
  }, [graph]);
  const kindOf = useMemo(() => new Map((graph?.nodes ?? []).map((n) => [n.id, n.kind])), [graph]);
  const clusterViews = useMemo<ClusterView[]>(() => {
    if (!layout) return [];
    return clusterIdsTopDown(tree).flatMap((id) => {
      const box = layout.clusters[id];
      const c = tree.clusters[id];
      if (!box || !c) return [];
      return [
        {
          box,
          parent: c.parent,
          path: c.path,
          summary: clusterSummary(tree, id, kindOf, severities),
        },
      ];
    });
  }, [layout, tree, kindOf, severities]);
  const pinnedIds = useMemo(() => new Set(Object.keys(pinned)), [pinned]);
  const shownNodes = useMemo(
    () => (graph && visible ? graph.nodes.filter((n) => visible.nodeIds.has(n.id)) : []),
    [graph, visible],
  );
  const shownEdges = useMemo(
    () => (graph && visible ? graph.edges.filter((e) => visible.edgeIds.has(e.id)) : []),
    [graph, visible],
  );
  const instructionPath = useMemo(
    () => (graph && visible ? instructionLoadPath(graph, selectedId, visible.edgeIds) : null),
    [graph, visible, selectedId],
  );
  const flowEdgeIds = useMemo(() => new Set(instructionPath?.edgeIds ?? []), [instructionPath]);
  const focusIds = useMemo(() => {
    if (!graph || !visible) return null;
    const neighborhood = focusNeighborhood(
      graph,
      selectedId,
      visible.edgeIds,
      filters.focusSelection,
    );
    // Keep the whole path to the nearest instruction bright, not only direct neighbours.
    return neighborhood && instructionPath
      ? new Set([...neighborhood, ...instructionPath.nodeIds])
      : neighborhood;
  }, [graph, visible, selectedId, filters.focusSelection, instructionPath]);
  const editablePaths = useMemo(() => {
    if (!graph || !meta?.capabilities.write) return new Set<string>();
    return editableSkillPaths(
      graph,
      graph.nodes.flatMap((n) => (n.source ? [n.source.path as RepoPath] : [])),
    );
  }, [graph, meta?.capabilities.write]);

  // --- URL state: write on change (push for selection / filters / collapse), read on back / forward.
  const urlState = (): UrlState => ({
    view: 'graph',
    selected: selectedId,
    filters,
    collapsed: compactCollapsed(
      collapsed,
      allClusterIds,
      (id) => tree.clusters[id]?.parent ?? null,
    ),
    zoom: zoomRef.current,
  });
  const urlStateRef = useRef(urlState);
  urlStateRef.current = urlState;
  const writeUrl = useCallback((state: UrlState, mode: 'auto' | 'replace') => {
    const text = encodeUrlState(state);
    const key = historyKey(state);
    const push = mode === 'auto' && key !== historyKeyRef.current;
    historyKeyRef.current = key;
    committedNavRef.current = state;
    if (text === hashText()) return;
    const url = text === '' ? `${window.location.pathname}${window.location.search}` : `#${text}`;
    if (push) window.history.pushState(null, '', url);
    else window.history.replaceState(null, '', url);
  }, []);
  const cancelViewportWrite = useCallback(() => {
    viewportSeq.current++;
    if (viewportTimer.current !== null) clearTimeout(viewportTimer.current);
    viewportTimer.current = null;
  }, []);
  const loaded = graph !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: write when the URL-visible state changes (collapsedKey = collapsed contents).
  useEffect(() => {
    if (loaded) writeUrl(urlStateRef.current(), 'auto');
  }, [loaded, filters, selectedId, collapsedKey, writeUrl]);
  const onViewportChange = useCallback(
    (view: Viewport | null, debounce = false) => {
      if (restoringRef.current !== null) {
        // Back / forward camera arrived: the entry already holds its zoom; write nothing.
        clearTimeout(restoringRef.current);
        restoringRef.current = null;
        return;
      }
      zoomRef.current = view;
      // Written onto the committed navigation state: a camera move that ends in the same commit
      // as a filter / collapse change never rewrites the previous entry first. A completed
      // gesture is written at once (Back right after it keeps it); only minimap drag moves wait.
      cancelViewportWrite();
      const seq = viewportSeq.current;
      const write = () => {
        viewportTimer.current = null;
        if (seq !== viewportSeq.current) return; // superseded, or Back / Forward happened
        writeUrl({ ...committedNavRef.current, zoom: zoomRef.current }, 'replace');
      };
      if (debounce) viewportTimer.current = setTimeout(write, VIEWPORT_WRITE_MS);
      else queueMicrotask(write);
    },
    [writeUrl, cancelViewportWrite],
  );
  useEffect(() => cancelViewportWrite, [cancelViewportWrite]);
  const graphRef = useRef(graph);
  graphRef.current = graph;
  useEffect(() => {
    const onPop = () => {
      cancelViewportWrite();
      const state = decodeUrlState(window.location.hash);
      const known = graphRef.current?.nodes.some((n) => n.id === state.selected) ?? false;
      const canonical: UrlState = { ...state, selected: known ? state.selected : null };
      // Restore the entry exactly: its camera (no `z` = fit) and no writes until it arrives.
      if (restoringRef.current !== null) clearTimeout(restoringRef.current);
      restoringRef.current = setTimeout(() => {
        restoringRef.current = null;
      }, RESTORE_TIMEOUT_MS);
      zoomRef.current = canonical.zoom;
      writeUrl(canonical, 'replace');
      setFilters(canonical.filters);
      setSelectedId(canonical.selected);
      setCollapsed(new Set(canonical.collapsed));
      moveCamera(canonical.zoom ? { type: 'view', view: canonical.zoom } : { type: 'fit' });
    };
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      if (restoringRef.current !== null) clearTimeout(restoringRef.current);
    };
  }, [moveCamera, writeUrl, cancelViewportWrite, setCollapsed]);

  // --- Command palette: `/` or Ctrl/Cmd-K.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!opensPalette(event, event.target as HTMLElement | null)) return;
      event.preventDefault();
      setPaletteOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /** Select a node; expands collapsed clusters that hide it. */
  const select = useCallback(
    (id: string | null) => {
      setSelectedId(id);
      if (id === null) return;
      const ancestors = clusterAncestors(tree, id);
      setCollapsed((current) =>
        ancestors.some((a) => current.has(a))
          ? new Set([...current].filter((c) => !ancestors.includes(c)))
          : current,
      );
    },
    [tree, setCollapsed],
  );
  const onToggleCluster = useCallback(
    (id: string) => {
      setCollapsed((current) => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    },
    [setCollapsed],
  );

  const onPin = useCallback((id: string, position: { x: number; y: number }) => {
    setPinned((current) => {
      const next = { ...current, [id]: position };
      pendingSave.current = next;
      return next;
    });
  }, []);
  const onUnpin = useCallback((id: string) => {
    setPinned((current) => {
      if (!(id in current)) return current;
      const { [id]: _removed, ...next } = current;
      pendingSave.current = next;
      return next;
    });
  }, []);

  const onResetLayout = () => {
    pendingSave.current = null;
    setPinned({});
    pins.flush({});
    moveCamera({ type: 'fit' });
  };

  const onRescan = () => {
    setBusy(true);
    rescan()
      .then((g) => {
        setGraph(g);
        setError(null);
        if (selectedId && !g.nodes.some((n) => n.id === selectedId)) setSelectedId(null);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : 'Rescan failed'))
      .finally(() => setBusy(false));
  };

  const items = useMemo(
    () =>
      paletteOpen && graph
        ? paletteItems({
            nodes: graph.nodes,
            visibleIds: visible?.nodeIds,
            tree,
            collapsed,
            kinds: NODE_KINDS.filter((k) => (kindCounts.get(k) ?? 0) > 0),
            filters,
            themeLabel: THEME_LABELS[theme.preference],
            pinnedSelection: selectedId !== null && pinned[selectedId] ? selectedId : null,
          })
        : [],
    [
      paletteOpen,
      graph,
      visible,
      tree,
      collapsed,
      kindCounts,
      filters,
      theme.preference,
      selectedId,
      pinned,
    ],
  );

  if (!graph || !visible || !layout) {
    return (
      <main className="loading">
        {error ? <p className="error">{error}</p> : <p>Scanning repository…</p>}
      </main>
    );
  }

  const selected = graph.nodes.find((n) => n.id === selectedId) ?? null;
  const canEdit = nodeIsEditable(selected, meta?.capabilities.write === true, editablePaths);

  const onGraphApplied = (next: AgentGraph) => {
    setGraph(next);
    setError(null);
    if (selectedId && !next.nodes.some((n) => n.id === selectedId)) setSelectedId(null);
  };

  const onFilters = (next: Filters) => {
    if (filtersChangingFit(filters, next)) moveCamera({ type: 'fit' });
    setFilters(next);
  };

  const zoomToLevel = (level: 'far' | 'mid' | 'close') =>
    moveCamera({ type: 'scale', k: scaleForLevel(level) });

  const runPalette = (item: PaletteItem) => {
    const [type, ...rest] = item.id.split(':');
    const value = rest.join(':');
    switch (type) {
      case 'node': {
        // A file hidden by the filters is revealed first (its kind / engine come back).
        const revealed = revealFilters(graph, filters, value);
        if (revealed !== filters) {
          setFilters(revealed);
          // Its directories may be collapsed in a tree that did not hold it yet.
          const path = nodeById.get(value)?.source?.path ?? '';
          setCollapsed((current) => {
            const next = [...current].filter((c) => !path.startsWith(`${c.slice(8)}/`));
            return next.length === current.size ? current : new Set(next);
          });
        }
        select(value);
        moveCamera({ type: 'node', id: value });
        return;
      }
      case 'dir':
        onToggleCluster(value);
        return;
      case 'kind':
        onFilters({ ...filters, kinds: new Set([value as NodeKind]) });
        return;
      case 'engine':
        onFilters({ ...filters, engines: new Set([value as 'cursor' | 'claude' | 'codex']) });
        return;
    }
    switch (value) {
      case 'theme':
        theme.cycle();
        return;
      case 'fit':
        moveCamera({ type: 'fit' });
        return;
      case 'zoom-far':
        zoomToLevel('far');
        return;
      case 'zoom-mid':
        zoomToLevel('mid');
        return;
      case 'zoom-close':
        zoomToLevel('close');
        return;
      case 'collapse-all':
        setCollapsed(new Set([ALL_CLUSTERS]));
        moveCamera({ type: 'fit' });
        return;
      case 'expand-all':
        setCollapsed(new Set());
        moveCamera({ type: 'fit' });
        return;
      case 'reset-layout':
        onResetLayout();
        return;
      case 'inferred':
        onFilters({ ...filters, showInferred: !filters.showInferred });
        return;
      case 'focus':
        onFilters({ ...filters, focusSelection: !filters.focusSelection });
        return;
      case 'info': {
        const next = new Set(filters.severities);
        if (next.has('info')) next.delete('info');
        else next.add('info');
        onFilters({ ...filters, severities: next });
        return;
      }
      case 'all-kinds':
        onFilters({ ...filters, kinds: new Set(NODE_KINDS) });
        return;
      case 'all-engines':
        onFilters({ ...filters, engines: 'all' });
        return;
      case 'clear-search':
        onFilters({ ...filters, search: '' });
        return;
      case 'unpin':
        if (selectedId) onUnpin(selectedId);
        return;
    }
  };

  /** Hover-card quick actions; the keyboard reaches them with O / F / P on a focused node. */
  const nodeAction = (id: string, action: NodeAction) => {
    if (action === 'open') {
      select(id);
      return;
    }
    if (action === 'focus') {
      select(id);
      moveCamera({ type: 'node', id });
      return;
    }
    const box = layout.nodes[id];
    if (pinnedIds.has(id)) onUnpin(id);
    else if (box) onPin(id, { x: box.x, y: box.y });
  };

  const inferredEdgeCount = graph.edges.filter((e) => e.evidence === 'inferred').length;
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));

  return (
    <div className="app">
      <Toolbar
        title={meta?.displayName ?? 'Skills Visualizer'}
        filters={filters}
        kindCounts={kindCounts}
        inferredEdgeCount={inferredEdgeCount}
        busy={busy}
        onFilters={onFilters}
        onFit={() => moveCamera({ type: 'fit' })}
        onResetLayout={onResetLayout}
        onRescan={onRescan}
        onOpenPalette={() => setPaletteOpen(true)}
        theme={theme.preference}
        onCycleTheme={theme.cycle}
      />
      {error && (
        <p className="error banner" role="alert">
          {error}
        </p>
      )}
      <NodeList
        nodes={listedNodes(graph, visible, matches)}
        selectedId={selectedId}
        severities={severities}
        onSelect={select}
      />
      <main className="canvas">
        <GraphCanvas
          nodes={shownNodes}
          edges={shownEdges}
          layout={layout}
          clusters={clusterViews}
          clusterOf={tree.clusterOf}
          matches={matches}
          focusIds={focusIds}
          selectedId={selectedId}
          severities={severities}
          flowEdgeIds={flowEdgeIds}
          pinnedIds={pinnedIds}
          diagnosticCounts={diagnosticCounts}
          camera={camera}
          onViewportChange={onViewportChange}
          onSelect={select}
          onPin={onPin}
          onToggleCluster={onToggleCluster}
          onNodeAction={nodeAction}
          renderHoverCard={(anchor, keepOpen) => {
            const node = nodeById.get(anchor.id);
            if (!node) return null;
            return (
              <HoverCard
                model={hoverCardModel(graph, node, filters.severities, pinnedIds.has(node.id))}
                anchor={anchor}
                keepOpen={keepOpen}
                onAction={nodeAction}
              />
            );
          }}
        />
        <Legend />
      </main>
      <Inspector
        graph={graph}
        node={selected}
        severities={filters.severities}
        visibleEdgeIds={visible.edgeIds}
        canEdit={canEdit}
        pinned={selected !== null && pinnedIds.has(selected.id)}
        onUnpin={onUnpin}
        onSelect={select}
        onGraphApplied={onGraphApplied}
      />
      {paletteOpen && (
        <CommandPalette items={items} onRun={runPalette} onClose={() => setPaletteOpen(false)} />
      )}
    </div>
  );
}
