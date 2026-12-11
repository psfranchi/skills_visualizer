import type { ConfigRoot } from './adapter';

/** First-class engine tags on every graph node. */
export const ENGINES = ['cursor', 'claude', 'codex', 'shared'] as const;
export type Engine = (typeof ENGINES)[number];

/** UI filter chips (excludes `shared`, which always shows when its kinds are on). */
export const ENGINE_FILTERS = ['cursor', 'claude', 'codex'] as const;
export type EngineFilter = (typeof ENGINE_FILTERS)[number];

export const ENGINE_LABELS: Record<Engine, string> = {
  cursor: 'Cursor',
  claude: 'Claude',
  codex: 'Codex',
  shared: 'Shared',
};

/** Map a discovery root directory to an engine. */
export function engineForRoot(root: ConfigRoot | undefined): Engine {
  switch (root) {
    case '.cursor':
      return 'cursor';
    case '.claude':
      return 'claude';
    case '.codex':
      return 'codex';
    case '.agents':
      return 'shared';
    default:
      return 'shared';
  }
}

/** Precedence for name-collision diagnostics (lower index wins). */
export const ROOT_PRECEDENCE: readonly ConfigRoot[] = ['.cursor', '.claude', '.codex', '.agents'];

/**
 * Which engines load agents/skills from each repo-level root (per docs/supported-formats.md).
 * Same-name definitions only shadow each other when one engine loads both roots.
 * `.agents`: Cursor is verified; Codex is documented under "Shared / elsewhere" (not re-verified).
 * Claude Code does not read `.agents`, `.cursor`, or `.codex`.
 */
export const ROOT_LOADED_BY: Readonly<Record<ConfigRoot, readonly EngineFilter[]>> = {
  '.cursor': ['cursor'],
  '.claude': ['claude'],
  '.codex': ['codex'],
  '.agents': ['cursor', 'codex'],
};

/** Engines that load a root; unknown roots conservatively collide with every engine. */
export function enginesLoadingRoot(root: string): readonly EngineFilter[] {
  return Object.hasOwn(ROOT_LOADED_BY, root) ? ROOT_LOADED_BY[root as ConfigRoot] : ENGINE_FILTERS;
}
