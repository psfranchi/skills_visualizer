import {
  type AgentGraph,
  basename,
  buildGraph,
  decodeUtf8Strict,
  type FileSource,
  fileNodePaths,
  type GraphDiagnostic,
  type GraphFragment,
  isSecretBearingPath,
  type RepoPath,
  sha256Hex,
} from '../core';
import type { ClientAdapter } from './adapter';
import { multiEngineAdapter } from './adapters/multi';
import {
  CODEX_OVERRIDE_FILENAME,
  type CodexOverride,
  conflictDiagnostics,
  type TextEntry,
} from './conflicts';

/** Appends without spreading (spread arguments overflow the call stack on huge arrays). */
function append<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item);
}

const CODEX_DOC_NAMES = new Set(['AGENTS.md', CODEX_OVERRIDE_FILENAME]);

/**
 * Codex project docs that exist but were not read: skipped by the source (e.g. too large, reported
 * in its diagnostics) or listed but unreadable / undecodable.
 */
function unreadCodexDocs(
  files: readonly RepoPath[],
  diagnostics: readonly GraphDiagnostic[],
  texts: readonly TextEntry[],
  overrides: readonly CodexOverride[],
): RepoPath[] {
  const read = new Set<string>();
  for (const entry of texts) read.add(entry.path);
  for (const override of overrides) read.add(override.path);
  const unread = new Set<RepoPath>();
  for (const path of files) {
    if (CODEX_DOC_NAMES.has(basename(path)) && !read.has(path)) unread.add(path);
  }
  for (const d of diagnostics) {
    const path = d.path as RepoPath | undefined;
    if (path && CODEX_DOC_NAMES.has(basename(path)) && !read.has(path)) unread.add(path);
  }
  return [...unread];
}

/**
 * Secret-bearing paths (`src/core/secret-paths.ts`) are denied before any read: the scanner sees
 * them as unreadable, so they never get a content hash and their bytes never enter the process.
 */
function denySecretReads(source: FileSource): FileSource {
  return {
    id: source.id,
    capabilities: source.capabilities,
    list: () => source.list(),
    read: (path) => (isSecretBearingPath(path) ? Promise.resolve(null) : source.read(path)),
    size: async (path) =>
      isSecretBearingPath(path) ? null : ((await source.size?.(path)) ?? null),
    ...(source.diagnostics
      ? { diagnostics: () => source.diagnostics?.() ?? Promise.resolve([]) }
      : {}),
  };
}

/** Lists, classifies, parses, and builds the graph. Reads only; never writes or executes. */
export async function scan(
  input: FileSource,
  adapter: ClientAdapter = multiEngineAdapter,
): Promise<AgentGraph> {
  const source = denySecretReads(input);
  const files = await source.list();
  const diagnostics: GraphDiagnostic[] = [...((await source.diagnostics?.()) ?? [])];
  const classified = adapter.classify(files);
  append(diagnostics, classified.diagnostics);

  const fragments: GraphFragment[] = [];
  const texts: TextEntry[] = [];
  for (const discovered of classified.discovered) {
    const bytes = await source.read(discovered.path);
    if (!bytes) {
      diagnostics.push({
        code: 'unreadable-file',
        message: 'File was listed but could not be read.',
        severity: 'error',
        path: discovered.path,
      });
      continue;
    }
    const decoded = decodeUtf8Strict(bytes);
    if (!decoded.ok) {
      diagnostics.push({
        code: 'undecodable-file',
        message: decoded.reason === 'binary' ? 'File looks binary.' : 'File is not valid UTF-8.',
        severity: 'error',
        path: discovered.path,
      });
      continue;
    }
    const contentHash = await sha256Hex(bytes);
    const fragment = adapter.parse(discovered, {
      path: discovered.path,
      text: decoded.text,
      bom: decoded.bom,
      contentHash,
    });
    fragments.push(fragment);
    const [node] = fragment.nodes;
    if (node && discovered.kind !== 'mcp-config') {
      texts.push({
        node,
        path: discovered.path,
        text: decoded.text,
        bytes: bytes.length,
        contentHash,
      });
    }
  }
  append(diagnostics, adapter.finalize?.(fragments) ?? []);
  const codexOverrides: CodexOverride[] = [];
  for (const path of files) {
    if (basename(path) !== CODEX_OVERRIDE_FILENAME) continue;
    const bytes = await source.read(path);
    if (bytes) codexOverrides.push({ path, bytes: bytes.length });
  }
  append(
    diagnostics,
    conflictDiagnostics(texts, {
      codexOverrides,
      codexUnread: unreadCodexDocs(files, diagnostics, texts, codexOverrides),
    }),
  );
  const enriched = adapter.enrich?.(fragments, files);
  if (enriched) fragments.push(enriched);

  const hashes = new Map<RepoPath, string>();
  for (const path of fileNodePaths(files, fragments)) {
    const bytes = await source.read(path);
    if (bytes) hashes.set(path, await sha256Hex(bytes));
  }

  return buildGraph({
    source: { id: source.id, capabilities: source.capabilities },
    generatedBy: { adapter: adapter.id, version: adapter.version },
    files,
    fragments,
    diagnostics,
    hashes,
  });
}
