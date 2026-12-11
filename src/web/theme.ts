import type { AgentEdge, Evidence, Severity } from '../core';
import type { Engine } from './model';

/**
 * Colour roles and edge encodings for the graph. Every colour used by the viewer is a CSS
 * token in `styles.css`; the hex values below are the validated sources those tokens mirror
 * (`theme.test.ts` keeps them in sync). Validated with the `dataviz` skill's
 * `validate_palette.js`:
 *
 * - Engines (categorical, first three reference slots, all-pairs because any two nodes can sit
 *   side by side): light CVD ΔE 12.6 / normal 23.0, dark CVD ΔE 12.8 / normal 19.4. Light
 *   orange and aqua are below 3:1 on white, so engine identity always ships with a text label
 *   (legend, node-list badge, tooltip) — the relief rule.
 * - Severity (ordinal, one red hue, monotone lightness): light end 2.36:1 on white, dark end
 *   2.93:1 on the dark surface. Severity marks also carry a glyph (`i` / `!` / `×`).
 */
export const ENGINE_COLORS: Record<'light' | 'dark', Record<Exclude<Engine, 'shared'>, string>> = {
  light: { cursor: '#257de0', claude: '#f47230', codex: '#00b894' },
  dark: { cursor: '#338ced', claude: '#e76624', codex: '#00a888' },
};

export const SEVERITY_COLORS: Record<'light' | 'dark', Record<Severity, string>> = {
  light: { info: '#ee8f87', warning: '#dc4a43', error: '#a3191f' },
  dark: { info: '#b03a36', warning: '#e5554e', error: '#f7a39b' },
};

export const SEVERITY_GLYPH: Record<Severity, string> = {
  info: 'i',
  warning: '!',
  error: '×',
};

export type ThemePreference = 'system' | 'light' | 'dark';
export type Theme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'skills-visualizer.theme';

export function parseThemePreference(value: unknown): ThemePreference {
  return value === 'light' || value === 'dark' ? value : 'system';
}

/** Toggle order: system → light → dark → system. */
export function nextThemePreference(current: ThemePreference): ThemePreference {
  if (current === 'system') return 'light';
  if (current === 'light') return 'dark';
  return 'system';
}

export function resolveTheme(preference: ThemePreference, systemDark: boolean): Theme {
  if (preference === 'system') return systemDark ? 'dark' : 'light';
  return preference;
}

export const THEME_LABELS: Record<ThemePreference, string> = {
  system: 'Theme: system',
  light: 'Theme: light',
  dark: 'Theme: dark',
};

/** Transition length for layout / filter changes; zero when the user prefers reduced motion. */
export const TRANSITION_MS = 300;

export function motionDuration(prefersReducedMotion: boolean): number {
  return prefersReducedMotion ? 0 : TRANSITION_MS;
}

/** Stroke dash per evidence: solid = declared, dashed = derived, dotted = inferred. */
export const EVIDENCE_DASH: Record<Evidence, string | null> = {
  explicit: null,
  derived: '6 4',
  inferred: '1.5 4',
  annotation: '10 3 2 3',
};

export interface EdgeStyle {
  width: number;
  opacity: number;
  dash: string | null;
}

/** Edges without a confidence are declared facts (confidence 1). */
export function edgeConfidence(edge: Pick<AgentEdge, 'confidence'>): number {
  const value = edge.confidence;
  if (value === undefined || !Number.isFinite(value)) return 1;
  return Math.min(1, Math.max(0, value));
}

/** Width 0.75–2.25 px and opacity 0.3–0.9 grow with confidence; dash comes from evidence. */
export function edgeStyle(edge: Pick<AgentEdge, 'confidence' | 'evidence'>): EdgeStyle {
  const c = edgeConfidence(edge);
  return {
    width: round(0.75 + 1.5 * c),
    opacity: round(0.3 + 0.6 * c),
    dash: EVIDENCE_DASH[edge.evidence],
  };
}

/** Zoom scale at and above which edge kind labels are always shown. */
export const EDGE_LABEL_ZOOM = 1.4;

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
