import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { validator } from 'hono/validator';
import { z } from 'zod';
import { contextMatrix } from '../analysis/context-matrix';
import { contextInputs, effectiveContext } from '../analysis/context-stack';
import { nodeBadges, servedFindings, withAnnotations } from '../analysis/merge';
import { citedRubricHashes, type RubricRuleText } from '../analysis/rubric';
import {
  type AcceptedFinding,
  ANALYSIS_SCHEMA_VERSION,
  CLIENTS,
  type ContextMatrixResponse,
  type ContextResponse,
  type FindingsResponse,
  type Manifest,
  type StatusResponse,
  type TriageEntry,
  type TriageRequest,
  TriageRequestSchema,
} from '../analysis/schema';
import { analysisStatus, type ShippedRubric, unpackedNewFiles } from '../analysis/staleness';
import { isStorableNote, redactSelfReported, redactTriage } from '../analysis/triage';
import {
  type AgentGraph,
  type FileSource,
  type FileSourceCapabilities,
  type GraphDiagnostic,
  type GraphViewState,
  GraphViewStateSchema,
  isMcpConfigPath,
  isSecretBearingPath,
  normalizeRepoPath,
  publicGraph,
  type RepoPath,
  type SCHEMA_VERSION,
} from '../core';
import { redactMcpConfigText } from '../scanner';
import { handleTokenExchange, requireAuth } from './auth';
import { applyEdit, type EditInput, previewEdit } from './edits';

// Must stay runtime-agnostic: the web app imports `AppType`, and a hosted mode would supply other `Services`.

export interface Meta {
  /** Root folder name only; the absolute local path is never exposed. */
  displayName: string;
  capabilities: FileSourceCapabilities;
  schemaVersion: typeof SCHEMA_VERSION;
}

export interface RawFile {
  text: string;
  hash: string;
}

export interface FileResponse extends RawFile {
  path: RepoPath;
  /** True when the text was re-serialized without secrets (offsets no longer match the source). */
  redacted: boolean;
}

export interface EditPreviewResponse {
  diff: string;
  /** True when the unified diff was omitted because the file was too large. */
  diffTruncated: boolean;
  diagnostics: GraphDiagnostic[];
  impact: { edgesAdded: string[]; edgesRemoved: string[] };
  blocking: boolean;
}

export interface EditApplyResponse {
  hash: string;
  graph: AgentGraph;
}

export interface Services {
  meta(): Promise<Meta>;
  graph(opts?: { rescan?: boolean }): Promise<AgentGraph>;
  /** Raw UTF-8 text of a repo file, or null. The app decides which paths may be served and redacts. */
  file(path: RepoPath): Promise<RawFile | null>;
  getView(): Promise<GraphViewState>;
  putView(view: GraphViewState): Promise<void>;
  /** Underlying file source for edit preview/apply (write capability gates the UI). */
  source(): FileSource;
  /** Drop the cached graph after a successful write. */
  invalidateGraph(): void;
  /** Accepted host-AI findings (H3); absent or empty when there is no analysis. */
  findings?(): Promise<AcceptedFinding[]>;
  /**
   * Rubrics shipped now (with the repo's overrides, H6), so `stale-rubric` and rubric changes
   * (H5) are computed when serving.
   */
  rubricVersions?(): Promise<ShippedRubric[]>;
  /** Rubric rules (statement, source, `overridden` mark) for the finding inspector. */
  rubricRules?(): Promise<RubricRuleText[]>;
  /**
   * H6: versions and rule texts from **one** rubric load, so a response never mixes two
   * snapshots (an override edited between two reads). Preferred over the two calls above.
   */
  rubricSnapshot?(): Promise<{ versions: ShippedRubric[]; rules: RubricRuleText[] }>;
  /**
   * H6: how many rubric overrides config.json lists and whether they are applied (only with the
   * user's opt-in); `/api/status` reports them as `rubricOverrides`.
   */
  rubricOverrides?(): Promise<{ configured: number; applied: boolean }>;
  /** The last analysis' manifest, or null (H4 `/api/status`). */
  manifest?(): Promise<Manifest | null>;
  /**
   * Manifest and findings from one results generation (H5); preferred over `manifest()` +
   * `findings()` when present, so the two never come from different submits.
   */
  results?(): Promise<
    | { state: 'absent' }
    | { state: 'ok'; manifest: Manifest; findings: AcceptedFinding[] }
    /** A results file exists but cannot be used: nothing is served, status says so. */
    | { state: 'unreadable' }
  >;
  /** User triage entries (H4); throws when the stored file is unreadable. */
  triage?(): Promise<TriageEntry[]>;
  /** Applies one triage action; `liveIds` = finding ids served now (kept first at the cap). */
  updateTriage?(request: TriageRequest, liveIds: ReadonlySet<string>): Promise<TriageWriteResult>;
}

const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ANNOTATIONS_ON = new Set(['1', 'on', 'true']);
const MAX_BODY_BYTES = 1024 * 1024;
/** A triage write: the new entries, or why nothing was written. */
export type TriageWriteResult =
  | { ok: true; entries: TriageEntry[] }
  | { ok: false; reason: 'too-large' | 'unreadable' | 'busy' };

/** `POST /api/triage`: one id, one action and a note of at most 2,000 characters. */
const MAX_TRIAGE_BODY_BYTES = 16 * 1024;

/** File / script nodes are servable only when something references them for sure. */
const SERVABLE_EVIDENCE = new Set(['explicit', 'derived']);

export function hostnameOf(host: string | undefined): string | null {
  if (!host) return null;
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return null;
  }
}

function error(
  c: Context,
  status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 500 | 501,
  message: string,
) {
  return c.json({ error: message }, status);
}

export interface AppOptions {
  /** When set, `/api/*` requires the cookie or Bearer token; `GET /?token=` exchanges it. */
  auth?: { token: string };
}

/**
 * DNS-rebinding and CSRF guard: the Host must be loopback; mutating requests need a JSON body
 * and, when the browser sends one, a same-origin `Origin` / `Sec-Fetch-Site`.
 */
const guard: MiddlewareHandler = async (c, next) => {
  const host = c.req.header('host');
  const hostname = hostnameOf(host);
  if (!hostname || !ALLOWED_HOSTNAMES.has(hostname)) return error(c, 403, 'Forbidden host');
  if (!SAFE_METHODS.has(c.req.method)) {
    const origin = c.req.header('origin');
    if (origin !== undefined && origin !== `http://${host}`) {
      return error(c, 403, 'Cross-origin request rejected');
    }
    const site = c.req.header('sec-fetch-site');
    if (site !== undefined && site !== 'same-origin' && site !== 'none') {
      return error(c, 403, 'Cross-site request rejected');
    }
    const contentType = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (contentType !== 'application/json') return error(c, 415, 'Expected application/json');
  }
  await next();
  c.res.headers.set('Cache-Control', 'no-store');
  c.res.headers.set('X-Content-Type-Options', 'nosniff');
};

const ScanRequestSchema = z.object({}).strict();
const FileQuerySchema = z.object({ path: z.string().min(1).max(4096) });
const ContextQuerySchema = z.object({
  client: z.enum(CLIENTS),
  dir: z.string().min(1).max(4096).optional(),
});
const EditRequestSchema = z
  .object({
    path: z.string().min(1).max(4096),
    expectedHash: z.string().regex(/^[0-9a-f]{64}$/),
    newText: z.string().max(MAX_BODY_BYTES),
  })
  .strict();

function editFailure(
  c: Context,
  failure: {
    status: 400 | 403 | 404 | 409;
    message?: string;
    currentHash?: string;
    diagnostics?: GraphDiagnostic[];
  },
) {
  if (failure.status === 409) {
    return c.json({ error: 'conflict', currentHash: failure.currentHash }, 409);
  }
  return c.json(
    {
      error: failure.message ?? 'Request failed',
      ...(failure.diagnostics ? { diagnostics: failure.diagnostics } : {}),
    },
    failure.status,
  );
}

async function parseEditInput(
  c: Context,
  body: z.infer<typeof EditRequestSchema>,
): Promise<EditInput | Response> {
  let path: RepoPath;
  try {
    path = normalizeRepoPath(body.path);
  } catch {
    return error(c, 400, 'Invalid path');
  }
  if (isSecretBearingPath(path)) return error(c, 403, 'File may contain secrets');
  if (isMcpConfigPath(path)) return error(c, 403, 'MCP config is not editable');
  return { path, expectedHash: body.expectedHash, newText: body.newText };
}

function parseWith<T extends z.ZodType>(schema: T) {
  return (value: unknown, c: Context) => {
    const result = schema.safeParse(value);
    if (!result.success) return error(c, 400, 'Invalid request');
    return result.data as z.infer<T>;
  };
}

/**
 * Repo paths that are some node's source, mapped to whether they must be redacted. File / script
 * nodes count only when an explicit or derived edge reaches them (inferred guesses do not).
 */
function servablePaths(graph: AgentGraph): Map<string, { redact: boolean }> {
  const referenced = new Set(
    graph.edges.filter((e) => SERVABLE_EVIDENCE.has(e.evidence)).map((e) => e.target),
  );
  const paths = new Map<string, { redact: boolean }>();
  for (const node of graph.nodes) {
    const path = node.source?.path;
    if (path === undefined) continue;
    if ((node.kind === 'file' || node.kind === 'script') && !referenced.has(node.id)) continue;
    const redact =
      node.kind === 'mcp-config' || node.kind === 'mcp-server' || isMcpConfigPath(path);
    paths.set(path, { redact: redact || (paths.get(path)?.redact ?? false) });
  }
  return paths;
}

/**
 * Stored findings with their state re-derived against `graph`, the shipped rubrics and the last
 * analysis' manifest (a rubric whose bytes changed at the same version is `stale-rubric`, H5).
 */
/** One rubric snapshot for a request (`rubricSnapshot`, else the two older calls). */
async function loadRubrics(
  services: Services,
): Promise<{ versions: ShippedRubric[] | undefined; rules: RubricRuleText[] }> {
  if (services.rubricSnapshot) return services.rubricSnapshot();
  return {
    versions: await services.rubricVersions?.(),
    rules: (await services.rubricRules?.()) ?? [],
  };
}

async function loadServed(services: Services, graph: AgentGraph, rubricVersions?: ShippedRubric[]) {
  let stored: { manifest: Manifest | null; findings: AcceptedFinding[]; unreadable: boolean };
  if (services.results) {
    const read = await services.results();
    stored =
      read.state === 'ok'
        ? { manifest: read.manifest, findings: read.findings, unreadable: false }
        : { manifest: null, findings: [], unreadable: read.state === 'unreadable' };
  } else {
    stored = {
      manifest: (await services.manifest?.()) ?? null,
      findings: (await services.findings?.()) ?? [],
      unreadable: false,
    };
  }
  const { manifest, unreadable } = stored;
  const rubrics = rubricVersions ?? (await loadRubrics(services)).versions;
  const findings = servedFindings(stored.findings, graph, rubrics, manifest?.rubrics);
  return { findings, manifest, rubrics, unreadable };
}

/** Triage entries, or none when the service has no triage or its file is unreadable. */
async function readTriageOrEmpty(services: Services): Promise<TriageEntry[]> {
  try {
    return (await services.triage?.()) ?? [];
  } catch {
    return [];
  }
}

function createApiApp(services: Services, authToken: string | undefined) {
  /**
   * Client matrix per graph version: up to MAX_STACK_DIRS × 3 stacks, so it is computed once per
   * scan (a rescan or an applied edit yields a new graph object) and shared by every request.
   */
  const matrixCache = new WeakMap<AgentGraph, Promise<ContextMatrixResponse>>();
  const app = new Hono().basePath('/api');
  app.use('*', async (c, next) => {
    if (authToken) return requireAuth(authToken)(c, next);
    await next();
  });
  return app
    .use('*', guard)
    .get('/meta', async (c) => c.json(await services.meta()))
    .get('/graph', async (c) => {
      const graph = await services.graph();
      // `?annotations=1|on`: the AI annotation layer, computed per request, never stored.
      if (!ANNOTATIONS_ON.has(c.req.query('annotations') ?? '')) return c.json(publicGraph(graph));
      const findings = (await loadServed(services, graph)).findings;
      return c.json(publicGraph(withAnnotations(graph, findings)));
    })
    .get('/findings', async (c) => {
      const graph = await services.graph();
      const snapshot = await loadRubrics(services);
      const served = await loadServed(services, graph, snapshot.versions);
      // Findings stored before H5 carry no `rubricHashes`: stamp the hashes they were analysed
      // under (the manifest's rubrics), so their rule text matches like a newer finding's.
      const findings = served.findings.map((f) => {
        if (f.rubricHashes) return f;
        const hashes = citedRubricHashes(f.rubricRefs, served.manifest?.rubrics ?? []);
        return hashes.length > 0 ? { ...f, rubricHashes: hashes } : f;
      });
      // A rule's text is served only for the rubric hash a finding was validated under (H6):
      // after a rubric or override edit the inspector says "changed since", never shows the
      // new text as the rule that finding cited.
      const cited = new Set(
        findings.flatMap((f) =>
          f.rubricRefs.map((ref) => {
            const id = ref.slice(0, ref.indexOf('/'));
            return `${ref}#${f.rubricHashes?.find((h) => h.id === id)?.hash ?? ''}`;
          }),
        ),
      );
      const rules = snapshot.rules.filter((r) => r.hash && cited.has(`${r.ref}#${r.hash}`));
      const body: FindingsResponse = {
        schemaVersion: ANALYSIS_SCHEMA_VERSION,
        findings: redactSelfReported(findings),
        badges: nodeBadges(findings, graph),
        triage: redactTriage(await readTriageOrEmpty(services)),
        rules,
      };
      return c.json(body);
    })
    .get('/status', async (c) => {
      const graph = await services.graph();
      const { findings, manifest, rubrics, unreadable } = await loadServed(services, graph);
      const body: StatusResponse = analysisStatus({
        manifest,
        graph,
        findings,
        triage: await readTriageOrEmpty(services),
        ...(rubrics ? { rubrics } : {}),
        unreadable,
        unpacked: await unpackedNewFiles(graph, manifest, (p) =>
          services.source().read(p as RepoPath),
        ),
        paths: await services.source().list(),
      });
      const overrides = await services.rubricOverrides?.();
      if (overrides && overrides.configured > 0) body.rubricOverrides = overrides;
      return c.json(body);
    })
    .post(
      '/triage',
      bodyLimit({
        maxSize: MAX_TRIAGE_BODY_BYTES,
        onError: (c) => error(c, 413, 'Payload too large'),
      }),
      validator('json', parseWith(TriageRequestSchema)),
      async (c) => {
        if (!services.updateTriage) return error(c, 501, 'Triage is not available');
        const request = c.req.valid('json');
        if (request.note !== undefined && !isStorableNote(request.note)) {
          return error(c, 400, 'Invalid note');
        }
        // Only findings `/api/findings` serves can be triaged (ids are sha256, never paths).
        const graph = await services.graph();
        const served = (await loadServed(services, graph)).findings;
        const ids = new Set(served.map((f) => f.id));
        if (!ids.has(request.findingId)) return error(c, 404, 'Unknown finding');
        const result = await services.updateTriage(request, ids);
        if (result.ok) return c.json({ entries: redactTriage(result.entries) });
        if (result.reason === 'too-large') {
          return error(c, 413, 'Triage store is full; shorten or clear notes first');
        }
        if (result.reason === 'busy') return error(c, 409, 'Triage store is busy; try again');
        return error(c, 409, 'Triage store is unreadable');
      },
    )
    .post(
      '/scan',
      bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => error(c, 413, 'Payload too large') }),
      validator('json', parseWith(ScanRequestSchema)),
      async (c) => c.json(publicGraph(await services.graph({ rescan: true }))),
    )
    .get('/file', validator('query', parseWith(FileQuerySchema)), async (c) => {
      let path: RepoPath;
      try {
        path = normalizeRepoPath(c.req.valid('query').path);
      } catch {
        return error(c, 400, 'Invalid path');
      }
      // Deny first: secret-bearing files are never scanned (no hash, no source) nor served.
      if (isSecretBearingPath(path)) return error(c, 403, 'File may contain secrets');
      const known = servablePaths(await services.graph()).get(path);
      if (!known) return error(c, 404, 'Not a graph file');
      const file = await services.file(path);
      if (!file) return error(c, 404, 'File not readable');
      const body: FileResponse = {
        path,
        text: known.redact ? redactMcpConfigText(file.text) : file.text,
        hash: file.hash,
        redacted: known.redact,
      };
      return c.json(body);
    })
    .get('/context', validator('query', parseWith(ContextQuerySchema)), async (c) => {
      const query = c.req.valid('query');
      let dir: RepoPath;
      try {
        dir = normalizeRepoPath(query.dir ?? '.');
      } catch {
        return error(c, 400, 'Invalid path');
      }
      // Reads only CLAUDE.md @import targets, `.claude/rules` and Codex project docs through the
      // source; secret-bearing paths are never read or listed (see context-stack.ts).
      const inputs = await contextInputs(await services.graph(), services.source());
      const body: ContextResponse = await effectiveContext(inputs, { client: query.client, dir });
      return c.json(body);
    })
    .get('/context/matrix', async (c) => {
      // Same reads as /api/context, over every stack directory; plus listed sizes of the layers.
      const graph = await services.graph();
      let pending = matrixCache.get(graph);
      if (!pending) {
        pending = contextInputs(graph, services.source()).then(contextMatrix);
        matrixCache.set(graph, pending);
        pending.catch(() => matrixCache.delete(graph));
      }
      const body: ContextMatrixResponse = await pending;
      return c.json(body);
    })
    .get('/view-state', async (c) => c.json(await services.getView()))
    .put(
      '/view-state',
      bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => error(c, 413, 'Payload too large') }),
      validator('json', parseWith(GraphViewStateSchema)),
      async (c) => {
        const view = c.req.valid('json');
        await services.putView(view);
        return c.json(view);
      },
    )
    .post(
      '/edits/preview',
      bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => error(c, 413, 'Payload too large') }),
      validator('json', parseWith(EditRequestSchema)),
      async (c) => {
        const parsed = await parseEditInput(c, c.req.valid('json'));
        if (parsed instanceof Response) return parsed;
        const outcome = await previewEdit(services.source(), parsed);
        if (!outcome.ok) return editFailure(c, outcome);
        return c.json(outcome.preview satisfies EditPreviewResponse);
      },
    )
    .post(
      '/edits/apply',
      bodyLimit({ maxSize: MAX_BODY_BYTES, onError: (c) => error(c, 413, 'Payload too large') }),
      validator('json', parseWith(EditRequestSchema)),
      async (c) => {
        const parsed = await parseEditInput(c, c.req.valid('json'));
        if (parsed instanceof Response) return parsed;
        const outcome = await applyEdit(services.source(), parsed);
        if (!outcome.ok) return editFailure(c, outcome);
        services.invalidateGraph();
        const body: EditApplyResponse = {
          hash: outcome.hash,
          graph: publicGraph(outcome.graph),
        };
        return c.json(body);
      },
    )
    .onError((err, c) =>
      err instanceof HTTPException && err.status === 400
        ? error(c, 400, 'Invalid request')
        : error(c, 500, 'Internal error'),
    )
    .notFound((c) => error(c, 404, 'Not found'));
}

/**
 * Full app: optional `GET /?token=` exchange, then `/api/*`.
 * `AppType` is the `/api` tree so the hc client keeps `client.api.*` paths.
 */
export function createApp(services: Services, options: AppOptions = {}) {
  const authToken = options.auth?.token;
  const api = createApiApp(services, authToken);
  const root = new Hono();
  root.use('*', async (c, next) => {
    if (
      authToken &&
      c.req.method === 'GET' &&
      (c.req.path === '/' || c.req.path === '') &&
      c.req.query('token') !== undefined
    ) {
      return handleTokenExchange(c, authToken);
    }
    await next();
  });
  return root.route('/', api);
}

/** Typed `/api` surface for the web hc client (not the root wrapper). */
export type AppType = ReturnType<typeof createApiApp>;
