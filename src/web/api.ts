import { hc } from 'hono/client';
import {
  type Client,
  type ContextMatrixResponse,
  ContextMatrixResponseSchema,
  type ContextResponse,
  ContextResponseSchema,
  type FindingsResponse,
  FindingsResponseSchema,
  type StatusResponse,
  StatusResponseSchema,
  type TriageEntry,
  TriageEntrySchema,
  type TriageRequest,
} from '../analysis/schema';
import type { GraphDiagnostic } from '../core';
import {
  type AgentGraph,
  AgentGraphSchema,
  type GraphViewState,
  GraphViewStateSchema,
} from '../core';
import type {
  AppType,
  EditApplyResponse,
  EditPreviewResponse,
  FileResponse,
  Meta,
} from '../server/app';

const client = hc<AppType>('/');

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(what: string, status: number, body: unknown) {
    super(
      status === 401
        ? 'Unauthorized — open the URL printed in the terminal (with ?token=…)'
        : `${what} failed (${status})`,
    );
    this.status = status;
    this.body = body;
  }
}

async function ok<T>(response: Response, what: string): Promise<T> {
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new ApiError(what, response.status, body);
  }
  return (await response.json()) as T;
}

export async function fetchMeta(): Promise<Meta> {
  return ok<Meta>(await client.api.meta.$get(), 'Loading metadata');
}

export async function fetchGraph(): Promise<AgentGraph> {
  return AgentGraphSchema.parse(await ok(await client.api.graph.$get(), 'Loading graph'));
}

export async function rescan(): Promise<AgentGraph> {
  return AgentGraphSchema.parse(await ok(await client.api.scan.$post({ json: {} }), 'Rescan'));
}

export async function fetchFile(path: string): Promise<FileResponse> {
  return ok<FileResponse>(await client.api.file.$get({ query: { path } }), 'Loading source');
}

/** Effective context of one client in one directory (H2.5). */
export async function fetchContext(clientName: Client, dir: string): Promise<ContextResponse> {
  return ContextResponseSchema.parse(
    await ok(
      await client.api.context.$get({ query: { client: clientName, dir } }),
      'Loading context stack',
    ),
  );
}

/** Which client loads which agent file, over every stack directory. */
export async function fetchContextMatrix(): Promise<ContextMatrixResponse> {
  return ContextMatrixResponseSchema.parse(
    await ok(await client.api.context.matrix.$get(), 'Loading client matrix'),
  );
}

/** Accepted host-AI findings with triage and the cited rubric rules (H4). */
export async function fetchFindings(): Promise<FindingsResponse> {
  return FindingsResponseSchema.parse(
    await ok(await client.api.findings.$get(), 'Loading AI findings'),
  );
}

/** Analysis status against the served scan (H4 minimal; H5 extends it). */
export async function fetchStatus(): Promise<StatusResponse> {
  return StatusResponseSchema.parse(
    await ok(await client.api.status.$get(), 'Loading analysis status'),
  );
}

/** Accept / dismiss / reopen / note one finding; returns every triage entry. */
export async function postTriage(request: TriageRequest): Promise<TriageEntry[]> {
  const body = await ok<{ entries: unknown }>(
    await client.api.triage.$post({ json: request }),
    'Saving triage',
  );
  return TriageEntrySchema.array().parse(body.entries);
}

export async function fetchViewState(): Promise<GraphViewState> {
  return GraphViewStateSchema.parse(
    await ok(await client.api['view-state'].$get(), 'Loading view state'),
  );
}

export async function saveViewState(view: GraphViewState): Promise<void> {
  await ok(await client.api['view-state'].$put({ json: view }), 'Saving view state');
}

/** Best-effort save while the page unloads; `keepalive` lets the request outlive the page. */
export function saveViewStateOnExit(view: GraphViewState): void {
  fetch('/api/view-state', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(view),
    keepalive: true,
  }).catch(() => {});
}

export type PreviewEditResult =
  | { ok: true; preview: EditPreviewResponse }
  | { ok: false; status: number; currentHash?: string; error?: string };

export async function previewEdit(input: {
  path: string;
  expectedHash: string;
  newText: string;
}): Promise<PreviewEditResult> {
  const response = await client.api.edits.preview.$post({ json: input });
  const body = (await response.json()) as EditPreviewResponse & {
    currentHash?: string;
    error?: string;
  };
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      ...(body.currentHash ? { currentHash: body.currentHash } : {}),
      ...(body.error ? { error: body.error } : {}),
    };
  }
  return { ok: true, preview: body };
}

export async function applyEdit(input: {
  path: string;
  expectedHash: string;
  newText: string;
}): Promise<{
  status: number;
  body: Partial<EditApplyResponse> & {
    currentHash?: string;
    error?: string;
    diagnostics?: GraphDiagnostic[];
  };
}> {
  const response = await client.api.edits.apply.$post({ json: input });
  const body = (await response.json()) as Partial<EditApplyResponse> & {
    currentHash?: string;
    error?: string;
    diagnostics?: GraphDiagnostic[];
  };
  if (response.ok && body.graph) {
    body.graph = AgentGraphSchema.parse(body.graph);
  }
  return { status: response.status, body };
}
