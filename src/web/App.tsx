import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  Client,
  ContextMatrixResponse,
  ContextResponse,
  FindingsResponse,
  RubricRule,
  StatusResponse,
  TriageAction,
} from '../analysis/schema';
import { type AgentGraph, type AgentNode, NODE_KINDS, type NodeKind, type RepoPath } from '../core';
import {
  buildClusterTree,
  clusterAncestors,
  clusterIdsTopDown,
  createLayoutCache,
  layoutClustered,
} from '../layout';
import type { Meta } from '../server/app';
import { editableSkillPaths, nodeIsEditable } from '../source-editing';
import { annotationViews } from './annotations';
import {
  fetchContext,
  fetchContextMatrix,
  fetchFindings,
  fetchGraph,
  fetchMeta,
  fetchStatus,
  fetchViewState,
  postTriage,
  rescan,
  saveViewState,
  saveViewStateOnExit,
} from './api';
import { ClientMatrix } from './ClientMatrix';
import { CommandPalette } from './CommandPalette';
import { ContextStackView } from './ContextStackView';
import { chooseRenderer, parseRendererOverride } from './canvas-scene';
import { loadedByText, ringSegments } from './client-matrix';
import { CLIENT_LABELS, contextDirChoices, dirOfPath } from './context-model';
import { ExportDialog } from './ExportDialog';
import { type ExportFormat, exportFileName, formatBytes, graphJson } from './export';
import { downloadBlob, renderExportSvg, svgToPng } from './export-dom';
import { FindingInspector } from './FindingInspector';
import { FindingsPanel } from './FindingsPanel';
import { type Camera, type CameraTarget, GraphCanvas, type Viewport } from './GraphCanvas';
import type { ClusterView, NodeAction, RenderInput } from './graph-render';
import { HoverCard } from './HoverCard';
import { Inspector } from './Inspector';
import { Legend } from './Legend';
import { instructionLoadPath } from './load-path';
import {
  citedNodeIds,
  currentMatrixRows,
  type Filters,
  type FindingFilters,
  filtersChangingFit,
  focusNeighborhood,
  type Lens,
  lensFilter,
  listedNodes,
  nodeBadges,
  nodeDiagnosticCounts,
  nodeSeverities,
  revealFilters,
  searchMatches,
  structureKey,
  visibleFindings,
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
  type View,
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

/** "3 files changed since the analysis, 1 finding stale". */
function statusText(status: StatusResponse): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const files = status.counts.changed + status.counts.added + status.counts.removed;
  const parts: string[] = [];
  if (files > 0) parts.push(`${plural(files, 'file')} changed since the analysis`);
  if (status.findings.stale > 0) parts.push(`${plural(status.findings.stale, 'finding')} stale`);
  return `${parts.join(', ')}.`;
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
  const [view, setView] = useState<View>(initial.view);
  const [contextClient, setContextClient] = useState<Client>(initial.client);
  const [contextDir, setContextDir] = useState<string>(initial.dir);
  const [matrix, setMatrix] = useState<ContextMatrixResponse | null>(null);
  /** The graph version `matrix` was computed for (the lens only trusts a current matrix). */
  const [matrixGraph, setMatrixGraph] = useState<AgentGraph | null>(null);
  const [matrixError, setMatrixError] = useState<string | null>(null);
  const [context, setContext] = useState<ContextResponse | null>(null);
  const [contextError, setContextError] = useState<string | null>(null);
  /** AI annotation layer (H4): off unless `annotations=on`. */
  const [annotations, setAnnotations] = useState(initial.annotations);
  const [lens, setLens] = useState<Lens>(initial.lens);
  const [selectedFindingId, setSelectedFindingId] = useState<string | null>(initial.finding);
  const [findingFilters, setFindingFilters] = useState<FindingFilters>(initial.findingFilters);
  const [findingsData, setFindingsData] = useState<FindingsResponse | null>(null);
  const [findingsError, setFindingsError] = useState<string | null>(null);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [sideTab, setSideTab] = useState<'nodes' | 'findings'>(
    initial.annotations ? 'findings' : 'nodes',
  );
  /** Collapsed cluster ids as stored; `*` (ALL_CLUSTERS) means every cluster ("collapse all"). */
  const [collapsedState, setCollapsedState] = useState<ReadonlySet<string>>(
    () => new Set(initial.collapsed),
  );
  const [camera, setCamera] = useState<Camera>({ token: 0, target: { type: 'fit' } });
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportStatus, setExportStatus] = useState<{
    busy: boolean;
    message: string | null;
    error: boolean;
  }>({ busy: false, message: null, error: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pins = usePinPersistence(setError);
  const theme = useTheme();
  /** Group layouts kept across relayouts (filters, collapse, rescan): only changed clusters rerun. */
  const [layoutCache] = useState(createLayoutCache);
  /** `?render=svg|canvas|<threshold>` (checks, screenshots); otherwise by node count. */
  const [rendererOverride] = useState(() => parseRendererOverride(window.location.search));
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

  // Client matrix (and the graph's multi-client rings): recomputed for every graph version.
  useEffect(() => {
    if (!graph) return;
    let live = true;
    fetchContextMatrix().then(
      (m) => {
        if (!live) return;
        setMatrix(m);
        setMatrixGraph(graph);
        setMatrixError(null);
      },
      (e: unknown) => {
        if (live) setMatrixError(e instanceof Error ? e.message : 'Loading client matrix failed');
      },
    );
    return () => {
      live = false;
    };
  }, [graph]);

  // AI findings, triage and analysis status (H4): fetched only while annotations are on, again
  // for every graph version (a rescan re-derives stale states).
  useEffect(() => {
    if (!graph || !annotations) return;
    let live = true;
    Promise.all([fetchFindings(), fetchStatus()]).then(
      ([f, st]) => {
        if (!live) return;
        setFindingsData(f);
        setStatus(st);
        setFindingsError(null);
      },
      (e: unknown) => {
        if (live) setFindingsError(e instanceof Error ? e.message : 'Loading AI findings failed');
      },
    );
    return () => {
      live = false;
    };
  }, [graph, annotations]);

  // Context stack of the chosen client and directory, fetched while that view is open.
  useEffect(() => {
    if (!graph || view !== 'context') return;
    let live = true;
    setContextError(null);
    fetchContext(contextClient, contextDir).then(
      (c) => {
        if (live) setContext(c);
      },
      (e: unknown) => {
        if (!live) return;
        setContext(null);
        setContextError(e instanceof Error ? e.message : 'Loading context stack failed');
      },
    );
    return () => {
      live = false;
    };
  }, [graph, view, contextClient, contextDir]);

  const rings = useMemo(() => ringSegments(matrix?.rows ?? []), [matrix]);
  const sizeOf = useMemo(() => {
    const sizes = new Map((matrix?.rows ?? []).map((r) => [r.path, r.bytes ?? null]));
    return (layer: { path: string }) => sizes.get(layer.path) ?? null;
  }, [matrix]);
  const dirChoices = useMemo(
    () =>
      contextDirChoices(
        matrix?.dirs ?? [],
        (graph?.nodes ?? []).flatMap((n) => (n.source ? [n.source.path] : [])),
      ),
    [matrix, graph],
  );

  // Persist outside setState updaters so StrictMode does not double-schedule.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when `pinned` changes; body reads pendingSave ref.
  useEffect(() => {
    if (pendingSave.current === null) return;
    const toSave = pendingSave.current;
    pendingSave.current = null;
    pins.schedule(toSave);
  }, [pinned, pins]);

  const visible = useMemo(() => (graph ? visibleGraph(graph, filters) : null), [graph, filters]);
  const triage = useMemo(
    () => new Map((findingsData?.triage ?? []).map((e) => [e.findingId, e])),
    [findingsData],
  );
  const rules = useMemo(
    () => new Map<string, RubricRule>((findingsData?.rules ?? []).map((r) => [r.ref, r])),
    [findingsData],
  );
  /** Findings after the finding filters, lens and dismissals; empty while annotations are off. */
  const shownFindings = useMemo(
    () =>
      annotations && findingsData
        ? visibleFindings(findingsData.findings, { filters: findingFilters, lens, triage })
        : [],
    [annotations, findingsData, findingFilters, lens, triage],
  );
  const selectedFinding = useMemo(
    () =>
      annotations && selectedFindingId
        ? (findingsData?.findings.find((f) => f.id === selectedFindingId) ?? null)
        : null,
    [annotations, selectedFindingId, findingsData],
  );
  // A finding hidden by the filters, the lens or a dismissal is no longer selected (its inspector
  // and graph focus would point at something the list and the arcs do not show).
  useEffect(() => {
    if (!selectedFindingId || !findingsData || !annotations) return;
    if (!shownFindings.some((f) => f.id === selectedFindingId)) setSelectedFindingId(null);
  }, [selectedFindingId, findingsData, annotations, shownFindings]);
  const annotationLayer = useMemo(
    () => (annotations && visible ? annotationViews(shownFindings, visible.nodeIds) : undefined),
    [annotations, shownFindings, visible],
  );
  const findingBadges = useMemo(
    () => (annotations ? nodeBadges(shownFindings) : undefined),
    [annotations, shownFindings],
  );
  const staleNodeIds = useMemo(() => {
    if (!annotations || !graph || !status) return undefined;
    const paths = new Set([...status.changed, ...status.added]);
    return new Set(
      graph.nodes.filter((n) => n.source && paths.has(n.source.path)).map((n) => n.id),
    );
  }, [annotations, graph, status]);
  const lensDim = useMemo(
    // While the matrix for this graph version is pending or failed: no definite dimming.
    () =>
      graph && lens ? lensFilter(graph, currentMatrixRows(matrix, matrixGraph, graph), lens) : null,
    [graph, matrix, matrixGraph, lens],
  );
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
            cache: layoutCache,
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
    // A selected finding keeps its cited nodes bright.
    if (selectedFinding && filters.focusSelection) return new Set(citedNodeIds(selectedFinding));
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
  }, [graph, visible, selectedId, filters.focusSelection, instructionPath, selectedFinding]);
  const editablePaths = useMemo(() => {
    if (!graph || !meta?.capabilities.write) return new Set<string>();
    return editableSkillPaths(
      graph,
      graph.nodes.flatMap((n) => (n.source ? [n.source.path as RepoPath] : [])),
    );
  }, [graph, meta?.capabilities.write]);

  // --- URL state: write on change (push for selection / filters / collapse), read on back / forward.
  const urlState = (): UrlState => ({
    view,
    client: contextClient,
    dir: contextDir,
    selected: selectedId,
    filters,
    collapsed: compactCollapsed(
      collapsed,
      allClusterIds,
      (id) => tree.clusters[id]?.parent ?? null,
    ),
    zoom: zoomRef.current,
    annotations,
    lens,
    finding: annotations ? selectedFindingId : null,
    findingFilters,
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
  }, [
    loaded,
    filters,
    selectedId,
    collapsedKey,
    view,
    contextClient,
    contextDir,
    annotations,
    lens,
    selectedFindingId,
    findingFilters,
    writeUrl,
  ]);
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
      setView(canonical.view);
      setContextClient(canonical.client);
      setContextDir(canonical.dir);
      setAnnotations(canonical.annotations);
      setLens(canonical.lens);
      setSelectedFindingId(canonical.finding);
      setFindingFilters(canonical.findingFilters);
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

  const viewRef = useRef(view);
  viewRef.current = view;
  /** Set when the selection changed in the context / matrix view: back in the graph, centre it. */
  const selectedElsewhere = useRef(false);
  /** Select a node; expands collapsed clusters that hide it. */
  const select = useCallback(
    (id: string | null) => {
      setSelectedId(id);
      // Picking a node leaves the finding inspector.
      if (id !== null) setSelectedFindingId(null);
      selectedElsewhere.current = viewRef.current !== 'graph' && id !== null;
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
            view,
            contextClient,
            contextDirs: dirChoices,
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
      view,
      contextClient,
      dirChoices,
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

  const switchView = (next: View) => {
    if (next === view) return;
    setView(next);
    // The graph kept its camera while hidden; a node picked in another view is centred.
    if (next === 'graph' && selectedId !== null && selectedElsewhere.current) {
      selectedElsewhere.current = false;
      moveCamera({ type: 'node', id: selectedId });
    }
  };

  const onFilters = (next: Filters) => {
    if (filtersChangingFit(filters, next)) moveCamera({ type: 'fit' });
    setFilters(next);
  };

  const selectFinding = (id: string) => {
    const finding = findingsData?.findings.find((f) => f.id === id);
    setSelectedFindingId(id);
    if (finding && view === 'graph') moveCamera({ type: 'nodes', ids: citedNodeIds(finding) });
  };

  const onAnnotations = (on: boolean) => {
    setAnnotations(on);
    setSideTab(on ? 'findings' : 'nodes');
    if (!on) setSelectedFindingId(null);
  };

  const onLens = (next: Lens) => {
    setLens(next);
    if (next !== null && view === 'context') setContextClient(next);
  };

  const onTriage = async (action: TriageAction, note?: string) => {
    if (!selectedFinding) return;
    const entries = await postTriage({
      findingId: selectedFinding.id,
      action,
      ...(note === undefined ? {} : { note }),
    });
    setFindingsData((current) => (current ? { ...current, triage: entries } : current));
  };

  /** The graph as the canvas draws it (also what an SVG / PNG export renders). */
  const renderInput: RenderInput & { layout: typeof layout } = {
    ringSegments: rings,
    nodes: shownNodes,
    edges: shownEdges,
    layout,
    clusters: clusterViews,
    clusterOf: tree.clusterOf,
    matches,
    focusIds,
    selectedId,
    severities,
    flowEdgeIds,
    pinnedIds,
    diagnosticCounts,
    annotations: annotationLayer,
    selectedFindingId: selectedFinding?.id ?? null,
    findingBadges,
    staleNodeIds,
    lensDim,
    renderer: chooseRenderer(Object.keys(layout.nodes).length, rendererOverride),
  };

  const runExport = async (format: ExportFormat, includeAnnotations: boolean) => {
    setExportStatus({ busy: true, message: null, error: false });
    // Let the dialog paint "Exporting…" before a large export blocks the main thread.
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    try {
      const name = exportFileName(meta?.displayName ?? 'repo', format, new Date());
      let blob: Blob;
      if (format === 'json') {
        blob = new Blob(
          [await graphJson(graph, { annotations: includeAnnotations, findings: shownFindings })],
          { type: 'application/json' },
        );
      } else {
        const live = document.querySelector<SVGSVGElement>('.graph-frame svg.graph-canvas');
        if (!live) throw new Error('The graph is not drawn.');
        const svg = renderExportSvg(live, renderInput);
        blob =
          format === 'svg'
            ? new Blob([svg.markup], { type: 'image/svg+xml' })
            : await svgToPng(svg);
      }
      downloadBlob(blob, name);
      setExportStatus({
        busy: false,
        message: `Saved ${name} (${formatBytes(blob.size)}).`,
        error: false,
      });
    } catch (e) {
      setExportStatus({
        busy: false,
        message: e instanceof Error ? e.message : 'Export failed.',
        error: true,
      });
    }
  };

  const zoomToLevel = (level: 'far' | 'mid' | 'close') =>
    moveCamera({ type: 'scale', k: scaleForLevel(level) });

  const runPalette = (item: PaletteItem) => {
    const [type, ...rest] = item.id.split(':');
    const value = rest.join(':');
    switch (type) {
      case 'view':
        switchView(value as View);
        return;
      case 'lens':
        setContextClient(value as Client);
        switchView('context');
        return;
      case 'ctxdir':
        setContextDir(value);
        switchView('context');
        return;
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
      case 'export':
        setExportStatus({ busy: false, message: null, error: false });
        setExportOpen(true);
        return;
      case 'export-svg':
      case 'export-png':
      case 'export-json':
        void runExport(value.slice('export-'.length) as ExportFormat, false);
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

  const selectionPath = selected?.source?.path ?? null;
  const selectionDir = selectionPath === null ? null : dirOfPath(selectionPath);

  return (
    <div className={`app view-${view}`}>
      <Toolbar
        title={meta?.displayName ?? 'Skills Visualizer'}
        view={view}
        onView={switchView}
        filters={filters}
        kindCounts={kindCounts}
        inferredEdgeCount={inferredEdgeCount}
        busy={busy}
        onFilters={onFilters}
        onFit={() => moveCamera({ type: 'fit' })}
        onResetLayout={onResetLayout}
        onRescan={onRescan}
        onOpenPalette={() => setPaletteOpen(true)}
        onExport={() => {
          setExportStatus({ busy: false, message: null, error: false });
          setExportOpen(true);
        }}
        theme={theme.preference}
        onCycleTheme={theme.cycle}
        annotations={annotations}
        onAnnotations={onAnnotations}
        findingCount={annotations && findingsData ? findingsData.findings.length : null}
        lens={lens}
        onLens={onLens}
        onLensStack={() => {
          if (lens === null) return;
          setContextClient(lens);
          switchView('context');
        }}
      />
      {error ? (
        <p className="error banner" role="alert">
          {error}
        </p>
      ) : (
        annotations &&
        status?.state === 'stale' && (
          <p className="banner analysis-banner" role="status">
            <span className="stale-swatch" aria-hidden="true" />
            {statusText(status)} <span className="muted">Re-run:</span>{' '}
            <code>{status.rerun[0]}</code>
            <span className="muted">then ask your AI client to analyze again.</span>
          </p>
        )
      )}
      <div className={`sidebar${annotations ? ' with-tabs' : ''}`}>
        {annotations && (
          <fieldset className="segmented sidebar-tabs">
            <legend className="visually-hidden">Side panel</legend>
            {(['findings', 'nodes'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                aria-pressed={sideTab === tab}
                className={sideTab === tab ? 'on' : undefined}
                onClick={() => setSideTab(tab)}
              >
                {tab === 'findings' ? `AI findings (${shownFindings.length})` : 'Nodes'}
              </button>
            ))}
          </fieldset>
        )}
        {annotations && sideTab === 'findings' ? (
          <FindingsPanel
            findings={shownFindings}
            total={findingsData?.findings.length ?? 0}
            triage={triage}
            selectedId={selectedFindingId}
            filters={findingFilters}
            onFilters={setFindingFilters}
            onSelect={selectFinding}
            lensLabel={lens ? CLIENT_LABELS[lens] : null}
            error={findingsError}
          />
        ) : (
          <NodeList
            nodes={listedNodes(graph, visible, matches)}
            selectedId={selectedId}
            severities={severities}
            onSelect={select}
          />
        )}
      </div>
      <main className={`canvas view-${view}`}>
        <GraphCanvas
          {...renderInput}
          onSelectFinding={selectFinding}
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
                loadedBy={loadedByText(rings.get(node.id), CLIENT_LABELS)}
              />
            );
          }}
        />
        <Legend annotations={annotations} />
        {view === 'context' && (
          <div className="view-pane">
            <ContextStackView
              client={contextClient}
              dir={contextDir}
              dirChoices={dirChoices}
              dirUnknown={matrix !== null && !dirChoices.includes(contextDir)}
              response={
                context?.client === contextClient && context.dir === contextDir ? context : null
              }
              error={contextError}
              sizeOf={sizeOf}
              diagnostics={graph.diagnostics}
              selectedId={selectedId}
              selectionDir={selectionDir}
              onClient={setContextClient}
              onDir={setContextDir}
              onSelect={select}
              findings={annotations ? shownFindings : undefined}
              selectedFindingId={selectedFinding?.id ?? null}
              onSelectFinding={selectFinding}
            />
          </div>
        )}
        {view === 'matrix' && (
          <div className="view-pane">
            <ClientMatrix
              matrix={matrix}
              error={matrixError}
              search={filters.search}
              selectedId={selectedId}
              onSelect={select}
            />
          </div>
        )}
      </main>
      {selectedFinding ? (
        <FindingInspector
          finding={selectedFinding}
          triage={triage.get(selectedFinding.id)}
          rules={rules}
          names={new Map(graph.nodes.map((n) => [n.id, n.name]))}
          status={status}
          onSelectNode={(id) => {
            select(id);
            if (view === 'graph') moveCamera({ type: 'node', id });
          }}
          onClose={() => setSelectedFindingId(null)}
          onTriage={onTriage}
          revision={graph}
        />
      ) : (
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
      )}
      {paletteOpen && (
        <CommandPalette items={items} onRun={runPalette} onClose={() => setPaletteOpen(false)} />
      )}
      {exportOpen && (
        <ExportDialog
          status={exportStatus}
          shownFindings={shownFindings.length}
          onExport={(format, annotationsToo) => void runExport(format, annotationsToo)}
          onClose={() => setExportOpen(false)}
        />
      )}
    </div>
  );
}
