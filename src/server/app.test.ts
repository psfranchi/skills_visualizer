import { beforeEach, describe, expect, it } from 'vitest';
import {
  type AcceptedFinding,
  ContextMatrixResponseSchema,
  ContextResponseSchema,
  FindingsResponseSchema,
  StatusResponseSchema,
  type TriageEntry,
  type TriageRequest,
} from '../analysis/schema';
import { applyTriage, emptyTriage } from '../analysis/triage';
import {
  type AgentGraph,
  AgentGraphSchema,
  decodeUtf8Strict,
  emptyViewState,
  type GraphViewState,
  isSecretBearingPath,
  sha256Hex,
  WritableMemoryFileSource,
} from '../core';
import { scan } from '../scanner';
import { readFixtureFiles } from '../test-support/fixtures';
import { LEAK_MARKER, leakyMcpJson } from '../test-support/leaky-mcp';
import { createApp, type FileResponse, hostnameOf, type RawFile, type Services } from './app';

const ORIGIN = 'http://127.0.0.1:5173';
const HOST = '127.0.0.1:5173';

/** Fake services over an in-memory writable repo; records view-state writes. */
function fakeServices(files: Map<string, Uint8Array | string>, sourceId: string) {
  const source = new WritableMemoryFileSource(files, { id: sourceId });
  let view: GraphViewState = emptyViewState();
  const calls = { rescans: 0, puts: 0, reads: [] as string[], invalidations: 0 };
  const services: Services = {
    meta: async () => ({
      displayName: 'repo',
      capabilities: source.capabilities,
      schemaVersion: 1,
    }),
    graph: async (opts) => {
      if (opts?.rescan) calls.rescans++;
      return scan(source);
    },
    file: async (path): Promise<RawFile | null> => {
      calls.reads.push(path);
      const bytes = await source.read(path);
      const decoded = bytes ? decodeUtf8Strict(bytes) : null;
      return bytes && decoded?.ok ? { text: decoded.text, hash: await sha256Hex(bytes) } : null;
    },
    getView: async () => view,
    putView: async (next) => {
      calls.puts++;
      view = next;
    },
    source: () => source,
    invalidateGraph: () => {
      calls.invalidations++;
    },
  };
  return { services, calls, source };
}

function repoFiles(): Map<string, Uint8Array | string> {
  const files = new Map<string, Uint8Array | string>(readFixtureFiles('cursor-basic'));
  files.set('.cursor/mcp.json', leakyMcpJson());
  files.set('.env', `TOKEN=${LEAK_MARKER}-dotenv`);
  const agents = new TextDecoder().decode(files.get('AGENTS.md') as Uint8Array);
  files.set('.mcp.json', leakyMcpJson());
  files.set('.claude/settings.local.json', `{"env":{"TOKEN":"${LEAK_MARKER}-claude"}}`);
  files.set('.claude/settings.json', `{"env":{"TOKEN":"${LEAK_MARKER}-claude-settings"}}`);
  files.set('.claude/.credentials.json', `{"token":"${LEAK_MARKER}-claude-credentials"}`);
  files.set('.codex/auth.json', `{"token":"${LEAK_MARKER}-codex-auth"}`);
  files.set('docs/id_conventions.md', '# ID conventions\n');
  files.set('docs/inferred-only.md', `token: ${LEAK_MARKER}-inferred\n`);
  files.set(
    'AGENTS.md',
    [
      agents,
      'See [env](.env) and [mcp](.cursor/mcp.json) and [root mcp](.mcp.json).',
      'Also [claude](.claude/settings.local.json) and [claude settings](.claude/settings.json) and [ids](docs/id_conventions.md).',
      'Maybe `docs/inferred-only.md` too.',
      'And [creds](.claude/.credentials.json) and [auth](.codex/auth.json).',
      '',
    ].join('\n'),
  );
  files.set('docs/unlinked.md', 'not referenced');
  return files;
}

function get(
  app: ReturnType<typeof createApp>,
  path: string,
  headers: Record<string, string> = {},
) {
  return app.request(path, { headers: { host: HOST, ...headers } });
}

function send(
  app: ReturnType<typeof createApp>,
  method: 'POST' | 'PUT',
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return app.request(path, {
    method,
    headers: { host: HOST, origin: ORIGIN, 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('API routes', () => {
  let app: ReturnType<typeof createApp>;
  let calls: ReturnType<typeof fakeServices>['calls'];

  beforeEach(() => {
    const fake = fakeServices(repoFiles(), 'local:/home/someone/secret-projects/repo');
    app = createApp(fake.services);
    calls = fake.calls;
  });

  it('GET /api/meta returns a display name, not a path', async () => {
    const res = await get(app, '/api/meta');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      displayName: 'repo',
      capabilities: { write: true, watch: false },
      schemaVersion: 1,
    });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('GET /api/graph hides the absolute path in source.id', async () => {
    const res = await get(app, '/api/graph');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text).source.id).toBe('local:repo');
    expect(text).not.toContain('/home/someone');
  });

  it('POST /api/scan rescans and returns the graph', async () => {
    const res = await send(app, 'POST', '/api/scan', {});
    expect(res.status).toBe(200);
    expect(calls.rescans).toBe(1);
    expect(((await res.json()) as AgentGraph).schemaVersion).toBe(1);
  });

  it('GET /api/file serves graph-known files with their hash', async () => {
    const res = await get(app, '/api/file?path=.cursor/skills/code-review/SKILL.md');
    expect(res.status).toBe(200);
    const body = (await res.json()) as FileResponse;
    expect(body).toMatchObject({ path: '.cursor/skills/code-review/SKILL.md', redacted: false });
    expect(body.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(body.text).toContain('code-review');
  });

  it('GET /api/file returns redacted text for mcp.json', async () => {
    const res = await get(app, '/api/file?path=.cursor/mcp.json');
    expect(res.status).toBe(200);
    const body = (await res.json()) as FileResponse;
    expect(body.redacted).toBe(true);
    expect(body.text).toContain('"mcpServers"');
    expect(body.text).toContain('[redacted]');
    expect(body.text).not.toContain(LEAK_MARKER);
  });

  it('GET /api/file redacts any mcp.json by basename, e.g. a linked root .mcp.json', async () => {
    const res = await get(app, '/api/file?path=.mcp.json');
    expect(res.status).toBe(200);
    const body = (await res.json()) as FileResponse;
    expect(body.redacted).toBe(true);
    expect(body.text).not.toContain(LEAK_MARKER);
  });

  it('GET /api/file serves linked files with id_ in their name', async () => {
    expect((await get(app, '/api/file?path=docs/id_conventions.md')).status).toBe(200);
  });

  it('the inferred-only file is in the graph, reached only by an inferred edge', async () => {
    const graph = (await (await get(app, '/api/graph')).json()) as AgentGraph;
    const incoming = graph.edges.filter((e) => e.target === 'file:docs/inferred-only.md');
    expect(incoming.length).toBeGreaterThan(0);
    expect(incoming.every((e) => e.evidence === 'inferred')).toBe(true);
  });

  it.each([
    ['.claude/settings.local.json', 403],
    ['.claude/settings.json', 403],
    ['.claude/.credentials.json', 403],
    ['.codex/auth.json', 403],
    ['docs/inferred-only.md', 404],
  ])('GET /api/file?path=%s → %i (secret config / inferred-only)', async (path, status) => {
    const res = await get(app, `/api/file?path=${encodeURIComponent(path)}`);
    expect(res.status).toBe(status);
    expect(calls.reads).toEqual([]);
  });

  it.each([
    ['../outside.md', 400],
    ['%2e%2e/outside.md', 400],
    ['.cursor/%2e%2e/%2e%2e/etc/passwd', 400],
    ['/etc/passwd', 400],
    ['a\\..\\b', 400],
    ['docs/unlinked.md', 404],
    ['does/not/exist.md', 404],
    ['.env', 403],
  ])('GET /api/file?path=%s → %i without reading arbitrary files', async (path, status) => {
    const res = await get(app, `/api/file?path=${encodeURIComponent(path)}`);
    expect(res.status).toBe(status);
    expect(calls.reads).toEqual([]);
  });

  it('GET /api/context returns the ordered stack for a client and directory', async () => {
    const res = await get(app, '/api/context?client=cursor&dir=packages/api');
    expect(res.status).toBe(200);
    const body = ContextResponseSchema.parse(await res.json());
    expect(body.layers.slice(0, 3).map((l) => [l.path, l.load, l.verified])).toEqual([
      ['AGENTS.md', 'always', true],
      ['packages/api/AGENTS.md', 'always', true],
      ['.cursor/rules/core.mdc', 'always', false],
    ]);
    const root = ContextResponseSchema.parse(
      await (await get(app, '/api/context?client=codex')).json(),
    );
    expect(root.dir).toBe('.');
  });

  it('GET /api/context never reads or lists a secret-bearing @import', async () => {
    const files = repoFiles();
    files.set(
      'CLAUDE.md',
      '# Claude\n\n@.env\n@.claude/settings.local.json\n@.claude/.credentials.json\n@AGENTS.md\n',
    );
    const fake = fakeServices(files, 'local:repo');
    const reads: string[] = [];
    const source = fake.services.source();
    // Cold route: the graph is scanned inside the request, so every read is recorded.
    const read = source.read.bind(source);
    source.read = async (path) => {
      reads.push(path);
      return read(path);
    };
    const res = await get(createApp(fake.services), '/api/context?client=claude');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(LEAK_MARKER);
    expect(text).not.toContain('.env');
    expect(text).not.toContain('settings.local.json');
    expect(reads.filter((p) => isSecretBearingPath(p))).toEqual([]);
    const body = ContextResponseSchema.parse(JSON.parse(text));
    expect(body.layers.map((l) => [l.path, l.kind, l.verified])).toEqual([
      ['CLAUDE.md', 'instruction', true],
      ['AGENTS.md', 'import', false],
    ]);
  });

  it('GET /api/context/matrix lists which client loads each agent file, never secrets', async () => {
    const res = await get(app, '/api/context/matrix');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(LEAK_MARKER);
    const body = ContextMatrixResponseSchema.parse(JSON.parse(text));
    expect(body.rows.some((r) => isSecretBearingPath(r.path))).toBe(false);
    const agents = body.rows.find((r) => r.path === 'AGENTS.md');
    expect(agents?.cells.cursor).toMatchObject({ load: 'always', verified: true });
    expect(agents?.bytes).toBeGreaterThan(0);
    expect(body.dirs[0]).toBe('.');
    expect(body.truncated).toBe(false);
  });

  it('GET /api/context/matrix is computed once per graph version and never reads secrets', async () => {
    const files = repoFiles();
    files.set('CLAUDE.md', '# Claude\n\n@.env\n@.claude/.credentials.json\n@AGENTS.md\n');
    const fake = fakeServices(files, 'local:repo');
    const reads: string[] = [];
    const source = fake.services.source();
    const read = source.read.bind(source);
    source.read = async (path) => {
      reads.push(path);
      return read(path);
    };
    // One graph version (the fake rescans on every call otherwise).
    const scanned = fake.services.graph();
    fake.services.graph = () => scanned;
    const cold = createApp(fake.services);
    const first = await (await get(cold, '/api/context/matrix')).text();
    const readsAfterFirst = reads.length;
    const second = await (await get(cold, '/api/context/matrix')).text();
    expect(second).toBe(first);
    expect(reads.length).toBe(readsAfterFirst);
    expect(reads.filter((p) => isSecretBearingPath(p))).toEqual([]);
    expect(first).not.toContain(LEAK_MARKER);
    expect(first).not.toContain('.env');
    expect(first).not.toContain('credentials');
  });

  it.each([
    ['client=gemini', 400],
    ['dir=.', 400],
    ['client=claude&dir=../outside', 400],
    ['client=claude&dir=%2Fetc', 400],
  ])('GET /api/context?%s → %i', async (query, status) => {
    expect((await get(app, `/api/context?${query}`)).status).toBe(status);
  });

  it('GET /api/file without a path is a 400', async () => {
    expect((await get(app, '/api/file')).status).toBe(400);
  });

  it('round-trips view state through PUT and GET', async () => {
    const view = {
      schemaVersion: 1,
      pinned: { 'skill:.cursor/skills/code-review': { x: 1, y: 2 } },
    };
    expect((await send(app, 'PUT', '/api/view-state', view)).status).toBe(200);
    expect(await (await get(app, '/api/view-state')).json()).toEqual(view);
  });

  it.each([
    ['wrong schema', { schemaVersion: 2, pinned: {} }],
    ['non-finite position', '{"schemaVersion":1,"pinned":{"a":{"x":1e999,"y":0}}}'],
    ['malformed JSON', '{'],
  ])('rejects invalid view state (%s) with 400', async (_name, body) => {
    expect((await send(app, 'PUT', '/api/view-state', body)).status).toBe(400);
    expect(calls.puts).toBe(0);
  });

  it('rejects oversized bodies with 413', async () => {
    const pinned = Object.fromEntries(
      Array.from({ length: 40_000 }, (_, i) => [`node-${i}`, { x: i, y: i }]),
    );
    const res = await send(app, 'PUT', '/api/view-state', { schemaVersion: 1, pinned });
    expect(res.status).toBe(413);
    expect(calls.puts).toBe(0);
  });

  it('never returns a sentinel secret from any route', async () => {
    const responses = await Promise.all([
      get(app, '/api/meta'),
      get(app, '/api/graph'),
      send(app, 'POST', '/api/scan', {}),
      get(app, '/api/file?path=.cursor/mcp.json'),
      get(app, '/api/file?path=.env'),
      get(app, '/api/view-state'),
      send(app, 'POST', '/api/edits/preview', {
        path: '.cursor/mcp.json',
        expectedHash: 'a'.repeat(64),
        newText: leakyMcpJson(),
      }),
      send(app, 'POST', '/api/edits/apply', {
        path: '.env',
        expectedHash: 'a'.repeat(64),
        newText: `TOKEN=${LEAK_MARKER}`,
      }),
    ]);
    const graph = (await (await get(app, '/api/graph')).json()) as AgentGraph;
    const paths = new Set(graph.nodes.flatMap((n) => (n.source ? [n.source.path] : [])));
    for (const path of paths) {
      responses.push(await get(app, `/api/file?path=${encodeURIComponent(path)}`));
    }
    // The linked .env is a node, but the scanner never read it: no source, no hash.
    expect(graph.nodes.some((n) => n.attributes.path === '.env' && !n.source)).toBe(true);
    expect(paths.has('.env')).toBe(false);
    for (const res of responses) expect(await res.text()).not.toContain(LEAK_MARKER);
  });
});

describe('request guard', () => {
  const app = createApp(fakeServices(repoFiles(), 'memory:x').services);

  it.each(['evil.example.com', 'evil.example.com:5173', '127.0.0.1.nip.io', '0.0.0.0:5173', ''])(
    'rejects Host %j with 403',
    async (host) => {
      const res = await app.request('/api/meta', { headers: { host } });
      expect(res.status).toBe(403);
    },
  );

  it('accepts localhost and 127.0.0.1 on any port', async () => {
    for (const host of ['localhost', 'localhost:4173', '127.0.0.1:5173']) {
      expect((await app.request('/api/meta', { headers: { host } })).status).toBe(200);
    }
  });

  it.each([
    ['cross-site Origin', { origin: 'http://evil.example.com' }],
    ['other local port', { origin: 'http://127.0.0.1:9999' }],
    ['null Origin', { origin: 'null' }],
    ['Sec-Fetch-Site cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['Sec-Fetch-Site same-site', { 'sec-fetch-site': 'same-site' }],
  ])('rejects mutating requests with %s (403)', async (_name, headers) => {
    expect((await send(app, 'POST', '/api/scan', {}, headers)).status).toBe(403);
    expect((await send(app, 'PUT', '/api/view-state', emptyViewState(), headers)).status).toBe(403);
  });

  it('rejects mutating requests without a JSON content type (415)', async () => {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
      const res = await send(app, 'POST', '/api/scan', '{}', { 'content-type': type });
      expect(res.status).toBe(415);
    }
  });

  it('allows same-origin and Origin-less (non-browser) mutating requests', async () => {
    expect((await send(app, 'POST', '/api/scan', {})).status).toBe(200);
    const res = await app.request('/api/scan', {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
  });
});

describe('helpers', () => {
  it('hostnameOf strips ports and lowercases', () => {
    expect(hostnameOf('LOCALHOST:80')).toBe('localhost');
    expect(hostnameOf(undefined)).toBeNull();
  });

  it.each([
    ['.env', true],
    ['config/.env.production', true],
    ['keys/server.pem', true],
    ['.ssh/id_ed25519', true],
    ['.npmrc', true],
    ['aws/credentials', true],
    ['.git-credentials', true],
    ['deploy/prod.env', true],
    ['.pgpass', true],
    ['infra/prod.tfvars', true],
    ['infra/terraform.tfstate', true],
    ['home/.docker/config.json', true],
    ['.kube/config', true],
    ['config/secrets.yaml', true],
    ['keys/putty.ppk', true],
    ['keys/app.jks', true],
    ['.ssh/id_rsa.pub', true],
    ['.claude/settings.local.json', true],
    ['.claude/settings.json', true],
    ['.codex/config.toml', true],
    ['.gemini/settings.json', true],
    ['docs/id_conventions.md', false],
    ['docs/environment.md', false],
    ['.cursor/skills/x/SKILL.md', false],
  ])('isSecretBearingPath(%s) = %s', (path, expected) => {
    expect(isSecretBearingPath(path)).toBe(expected);
  });
});

describe('AI findings (H3, read-only)', () => {
  async function withFindings() {
    const fake = fakeServices(repoFiles(), 'local:repo');
    const graph = await scan(fake.source);
    const [a, b] = graph.nodes.filter((n) => n.source && n.kind === 'instruction');
    if (!a?.source || !b?.source) throw new Error('fixture needs two instruction nodes');
    const span = { offset: 0, line: 1, column: 1 };
    const citation = (node: typeof a, role: 'a' | 'b') => ({
      path: node.source?.path ?? '',
      contentHash: node.source?.contentHash ?? '',
      quote: 'x',
      role,
      nodeId: node.id,
      start: span,
      end: { offset: 1, line: 1, column: 2 },
    });
    const base = {
      kind: 'contradiction' as const,
      severity: 'warning' as const,
      title: 't',
      rationale: 'r',
      clients: ['claude' as const],
      rubricRefs: [],
      confidence: 0.5,
      validatedAt: '2026-12-11T10:00:00.000Z',
      runIds: ['run-1'],
      hosts: ['claude'],
      state: 'current' as const,
    };
    const findings: AcceptedFinding[] = [
      { ...base, id: '1'.repeat(64), citations: [citation(a, 'a'), citation(b, 'b')] },
      {
        ...base,
        id: '2'.repeat(64),
        citations: [{ ...citation(a, 'a'), path: '.env', quote: LEAK_MARKER }],
      },
    ];
    fake.services.findings = async () => findings;
    return { fake, a, b };
  }

  it('GET /api/findings returns findings with serve-time state and badges, never secret paths', async () => {
    const { fake, a } = await withFindings();
    const res = await get(createApp(fake.services), '/api/findings');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(LEAK_MARKER);
    const body = FindingsResponseSchema.parse(JSON.parse(text));
    expect(body.findings.map((f) => f.id)).toEqual(['1'.repeat(64)]);
    expect(body.badges.find((x) => x.nodeId === a.id)?.total).toBe(1);
  });

  it('GET /api/graph adds annotation edges only with ?annotations=1', async () => {
    const { fake, a, b } = await withFindings();
    const app = createApp(fake.services);
    const plain = AgentGraphSchema.parse(await (await get(app, '/api/graph')).json());
    expect(plain.edges.some((e) => e.relation === 'annotation')).toBe(false);
    const annotated = AgentGraphSchema.parse(
      await (await get(app, '/api/graph?annotations=1')).json(),
    );
    const ai = annotated.edges.filter((e) => e.linkKind === 'ai-finding');
    expect(ai.map((e) => e.id)).toEqual([
      `annotation:${encodeURIComponent(a.id)}->${encodeURIComponent(b.id)}#finding-${'1'.repeat(64)}`,
    ]);
    expect(annotated.edges).toHaveLength(plain.edges.length + 1);
  });

  it('works without a findings service and keeps auth on the new routes', async () => {
    const fake = fakeServices(repoFiles(), 'local:repo');
    const body = await (await get(createApp(fake.services), '/api/findings')).json();
    expect(body).toEqual({ schemaVersion: 1, findings: [], badges: [], triage: [], rules: [] });
    const locked = createApp(fake.services, { auth: { token: 't'.repeat(43) } });
    expect((await get(locked, '/api/findings')).status).toBe(401);
    expect((await get(locked, '/api/graph?annotations=1')).status).toBe(401);
    expect((await get(locked, '/api/context/matrix')).status).toBe(401);
    expect((await get(locked, '/api/context?client=claude')).status).toBe(401);
    expect((await get(locked, '/api/status')).status).toBe(401);
    const triage = { findingId: '1'.repeat(64), action: 'dismiss' };
    expect((await send(locked, 'POST', '/api/triage', triage)).status).toBe(401);
  });
});

describe('triage and status (H4)', () => {
  const ID = '1'.repeat(64);

  async function withTriage(extra?: AcceptedFinding[]) {
    const fake = fakeServices(repoFiles(), 'local:repo');
    const graph = await scan(fake.source);
    const node = graph.nodes.find((n) => n.source && n.kind === 'instruction');
    if (!node?.source) throw new Error('fixture needs an instruction');
    const finding: AcceptedFinding = {
      id: ID,
      kind: 'unclear-activation',
      severity: 'info',
      title: 't',
      rationale: 'r',
      clients: ['codex'],
      rubricRefs: ['cross-client/unclear-or-dangling@2'],
      rubricHashes: [{ id: 'cross-client', version: 2, hash: 'e'.repeat(64) }],
      confidence: 0.5,
      validatedAt: '2026-12-11T10:00:00.000Z',
      runIds: ['run-1'],
      hosts: ['claude'],
      state: 'current',
      citations: [
        {
          path: node.source.path,
          contentHash: node.source.contentHash,
          quote: 'x',
          role: 'a',
          nodeId: node.id,
          start: { offset: 0, line: 1, column: 1 },
          end: { offset: 1, line: 1, column: 2 },
        },
      ],
    };
    let entries: TriageEntry[] = [];
    const writes: TriageRequest[] = [];
    let failure: 'too-large' | 'unreadable' | 'busy' | undefined;
    fake.services.findings = async () => [finding, ...(extra ?? [])];
    fake.services.rubricRules = async () => [
      {
        ref: 'cross-client/unclear-or-dangling@2',
        title: 'unclear-or-dangling',
        statement: 's',
        source: 'https://agentskills.io/specification',
        hash: 'e'.repeat(64),
      },
      // Same ref, other rubric hash (edited since the finding was validated): never served.
      {
        ref: 'cross-client/unclear-or-dangling@2',
        title: 'unclear-or-dangling',
        statement: 'edited text',
        hash: 'f'.repeat(64),
      },
      { ref: 'cross-client/other@2', title: 'other', statement: 'not cited', hash: 'e'.repeat(64) },
    ];
    fake.services.triage = async () => entries;
    fake.services.updateTriage = async (request) => {
      writes.push(request);
      entries = applyTriage(
        { ...emptyTriage(), entries },
        request,
        '2026-12-11T11:00:00.000Z',
      ).entries;
      if (failure) return { ok: false, reason: failure };
      return { ok: true, entries };
    };
    fake.services.manifest = async () => ({
      schemaVersion: 1,
      toolVersion: '0.0.0',
      analyzedAt: '2026-12-11T10:00:00.000Z',
      packetId: 'a'.repeat(64),
      runIds: ['run-1'],
      rubrics: [],
      configHash: 'b'.repeat(64),
      files: [
        { path: node.source?.path ?? '', contentHash: 'c'.repeat(64), inclusion: 'full' },
        { path: 'gone.md', contentHash: 'c'.repeat(64), inclusion: 'full' },
      ],
      partsCovered: [0],
    });
    return {
      app: createApp(fake.services),
      services: fake.services,
      writes,
      node,
      finding,
      fail: (reason: typeof failure) => {
        failure = reason;
      },
      setEntries: (next: TriageEntry[]) => {
        entries = next;
      },
    };
  }

  it('POST /api/triage dismisses a served finding; GET /api/findings returns triage and cited rules', async () => {
    const { app, writes } = await withTriage();
    const res = await send(app, 'POST', '/api/triage', { findingId: ID, action: 'dismiss' });
    expect(res.status).toBe(200);
    expect(writes).toEqual([{ findingId: ID, action: 'dismiss' }]);
    const body = FindingsResponseSchema.parse(await (await get(app, '/api/findings')).json());
    expect(body.triage).toEqual([expect.objectContaining({ findingId: ID, state: 'dismissed' })]);
    expect(body.rules?.map((r) => [r.ref, r.statement])).toEqual([
      ['cross-client/unclear-or-dangling@2', 's'],
    ]);
  });

  it('GET /api/findings matches a pre-H5 finding (no rubricHashes) by the manifest rubrics', async () => {
    const { app, services, finding } = await withTriage();
    const { rubricHashes: _h, ...legacy } = finding;
    services.findings = async () => [legacy];
    const manifest = await services.manifest?.();
    if (!manifest) throw new Error('fake needs a manifest');
    services.manifest = async () => ({
      ...manifest,
      rubrics: [{ id: 'cross-client', client: 'cross-client', version: 2, hash: 'e'.repeat(64) }],
    });
    const body = FindingsResponseSchema.parse(await (await get(app, '/api/findings')).json());
    expect(body.rules?.map((r) => [r.ref, r.statement])).toEqual([
      ['cross-client/unclear-or-dangling@2', 's'],
    ]);
    expect(body.findings[0]?.rubricHashes).toEqual([
      { id: 'cross-client', version: 2, hash: 'e'.repeat(64) },
    ]);
  });

  it.each([
    ['unknown finding', { findingId: '2'.repeat(64), action: 'dismiss' }, 404],
    ['bad action', { findingId: ID, action: 'delete' }, 400],
    ['extra keys', { findingId: ID, action: 'dismiss', path: 'AGENTS.md' }, 400],
    ['control characters in the note', { findingId: ID, action: 'note', note: 'a\u0007b' }, 400],
    ['an oversized note', { findingId: ID, action: 'note', note: 'x'.repeat(2001) }, 400],
  ])('POST /api/triage rejects %s', async (_name, body, status) => {
    const { app, writes } = await withTriage();
    expect((await send(app, 'POST', '/api/triage', body)).status).toBe(status);
    expect(writes).toEqual([]);
  });

  it('POST /api/triage is CSRF-guarded and size-capped', async () => {
    const { app, writes } = await withTriage();
    const body = { findingId: ID, action: 'accept' };
    expect(
      (await send(app, 'POST', '/api/triage', body, { origin: 'http://evil.example' })).status,
    ).toBe(403);
    expect(
      (await send(app, 'POST', '/api/triage', body, { 'sec-fetch-site': 'cross-site' })).status,
    ).toBe(403);
    expect(
      (await send(app, 'POST', '/api/triage', body, { 'content-type': 'text/plain' })).status,
    ).toBe(415);
    const big = { ...body, note: 'x'.repeat(20 * 1024) };
    expect((await send(app, 'POST', '/api/triage', big)).status).toBe(413);
    expect(writes).toEqual([]);
  });

  it('POST /api/triage refuses a stored finding that /api/findings does not serve', async () => {
    const hidden = '3'.repeat(64);
    const { app, writes, finding } = await withTriage([]);
    const secretOnly: AcceptedFinding = {
      ...finding,
      id: hidden,
      citations: finding.citations.map((c) => ({ ...c, path: '.env' })),
    };
    const { app: app2, writes: writes2 } = await withTriage([secretOnly]);
    expect(
      (await send(app, 'POST', '/api/triage', { findingId: hidden, action: 'dismiss' })).status,
    ).toBe(404);
    expect(
      (await send(app2, 'POST', '/api/triage', { findingId: hidden, action: 'dismiss' })).status,
    ).toBe(404);
    expect([...writes, ...writes2]).toEqual([]);
  });

  it.each([
    ['too-large', 413],
    ['unreadable', 409],
    ['busy', 409],
  ] as const)('POST /api/triage maps a %s store to %i', async (reason, status) => {
    const { app, fail } = await withTriage();
    fail(reason);
    expect(
      (await send(app, 'POST', '/api/triage', { findingId: ID, action: 'accept' })).status,
    ).toBe(status);
  });

  it('GET /api/findings and POST /api/triage redact notes and self-reported strings', async () => {
    const token = 'ghp_SENTINELNOTASECRET0123456789abcdef';
    const { app, setEntries, finding } = await withTriage();
    finding.hosts = [`claude ${token}`];
    finding.runIds = ['run-1', token];
    finding.reports = [
      {
        host: 'claude',
        model: `opus ${token}`,
        runId: token,
        at: finding.validatedAt,
        selfReported: true,
      },
    ];
    setEntries([{ findingId: ID, state: 'open', note: `token ${token}`, at: finding.validatedAt }]);
    const text = await (await get(app, '/api/findings')).text();
    expect(text).not.toContain(token);
    expect(text).toContain('[redacted]');
    const served = FindingsResponseSchema.parse(JSON.parse(text)).findings[0];
    expect(served?.runIds).toEqual(['run-1', 'redacted-run-1']);
    expect(served?.reports?.[0]?.runId).toBe('redacted-run-1');
    const res = await send(app, 'POST', '/api/triage', { findingId: ID, action: 'accept' });
    expect(await res.text()).not.toContain(token);
  });

  it('POST /api/triage answers 501 without a triage service', async () => {
    const fake = fakeServices(repoFiles(), 'local:repo');
    const app = createApp(fake.services);
    const res = await send(app, 'POST', '/api/triage', { findingId: ID, action: 'accept' });
    expect(res.status).toBe(501);
  });

  it('GET /api/status compares the manifest with the scan', async () => {
    const { app, node } = await withTriage();
    const body = StatusResponseSchema.parse(await (await get(app, '/api/status')).json());
    expect(body.state).toBe('stale');
    expect(body.changed).toEqual([node.source?.path]);
    expect(body.removed).toEqual(['gone.md']);
    expect(body.counts.added).toBeGreaterThan(0);
    expect(body.findings).toEqual({ total: 1, stale: 0, staleRubric: 0, dismissed: 0 });
    expect(body.rerun[0]).toContain('analyze prepare --changed-only');
  });

  it('GET /api/status (H5) adds rubric changes, unanalysed files and upToDate, keeping H4 fields', async () => {
    const { app, services, node } = await withTriage();
    const manifest = await services.manifest?.();
    if (!manifest || !node.source) throw new Error('withTriage sets a manifest');
    services.manifest = async () => ({
      ...manifest,
      rubrics: [{ id: 'cross-client', version: 1, hash: '1'.repeat(64) }],
      files: [
        {
          path: node.source?.path ?? '',
          contentHash: node.source?.contentHash ?? '',
          inclusion: 'full',
          covered: false,
        },
      ],
    });
    services.rubricVersions = async () => [
      { id: 'cross-client', client: 'cross-client', version: 1, hash: '2'.repeat(64) },
    ];
    const json = await (await get(app, '/api/status')).json();
    const body = StatusResponseSchema.parse(json);
    // H4 fields are all still there with their H4 meaning.
    for (const key of [
      'state',
      'runs',
      'added',
      'changed',
      'removed',
      'counts',
      'findings',
      'rerun',
    ]) {
      expect(json).toHaveProperty(key);
    }
    expect(body).toMatchObject({
      state: 'stale',
      upToDate: false,
      changed: [],
      unanalyzed: [node.source.path],
      counts: { changed: 0, unanalyzed: 1 },
      rubricChanged: [{ id: 'cross-client', change: 'content', analysed: 1, shipped: 1 }],
      findings: { total: 1, stale: 1, staleRubric: 1 },
    });
    // `/api/findings` derives the same state.
    const findings = FindingsResponseSchema.parse(await (await get(app, '/api/findings')).json());
    expect(findings.findings[0]?.state).toBe('stale-rubric');
  });

  it('reads manifest and findings as one pair when the service offers results()', async () => {
    const { app, services } = await withTriage();
    const manifest = await services.manifest?.();
    const findings = (await services.findings?.()) ?? [];
    let separate = 0;
    services.manifest = async () => {
      separate++;
      return null;
    };
    services.findings = async () => {
      separate++;
      return [];
    };
    if (!manifest) throw new Error('withTriage sets a manifest');
    services.results = async () => ({ state: 'ok', manifest, findings });
    const status = StatusResponseSchema.parse(await (await get(app, '/api/status')).json());
    expect(status.state).toBe('stale');
    expect(status.findings.total).toBe(1);
    const served = FindingsResponseSchema.parse(await (await get(app, '/api/findings')).json());
    expect(served.findings).toHaveLength(1);
    expect(separate).toBe(0);
  });

  it('unreadable results give status `unreadable` and serve no findings (never half a pair)', async () => {
    const { app, services } = await withTriage();
    services.results = async () => ({ state: 'unreadable' });
    const status = StatusResponseSchema.parse(await (await get(app, '/api/status')).json());
    expect(status).toMatchObject({ state: 'unreadable', upToDate: false, findings: { total: 0 } });
    const served = FindingsResponseSchema.parse(await (await get(app, '/api/findings')).json());
    expect(served.findings).toEqual([]);
  });

  it('GET /api/status is `never` without an analysis', async () => {
    const fake = fakeServices(repoFiles(), 'local:repo');
    const body = StatusResponseSchema.parse(
      await (await get(createApp(fake.services), '/api/status')).json(),
    );
    expect(body).toMatchObject({ state: 'never', runs: 0, added: [] });
  });
});
