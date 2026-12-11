/**
 * Semantic zoom (UI2). The graph changes what it draws with the zoom scale `k`:
 *
 * - `far` (k < {@link ZOOM_FAR_BELOW}): clusters with titles, counts and severity halos; node
 *   names are hidden;
 * - `mid`: shapes and names (the UI1 view). Zoomed out within `mid`, names grow (and are cut
 *   shorter) so they stay readable on screen: see {@link labelScale};
 * - `close` (k ≥ {@link ZOOM_CLOSE_AT}): cards under each node (description, globs, badges)
 *   and edge kind labels.
 */
export type ZoomLevel = 'far' | 'mid' | 'close';

export const ZOOM_LEVELS: readonly ZoomLevel[] = ['far', 'mid', 'close'];

/** Below this scale even enlarged node names (≤ {@link MAX_LABEL_SCALE}×) fall under ~9 px. */
export const ZOOM_FAR_BELOW = 0.42;
/** At and above this scale cards (7.5 px text) render at ≥ 10 px. */
export const ZOOM_CLOSE_AT = 1.4;

/**
 * Below this scale even capped (3×) cluster titles fall under ~9 px on screen: the canvas
 * renderer then draws one readable summary per topmost visible directory group instead
 * (see `summaryClusters` in `canvas-draw.ts`), and the members show again when zooming in.
 */
export const SUMMARY_BELOW = 9 / (12.5 * 3);

export function zoomLevel(k: number): ZoomLevel {
  if (!Number.isFinite(k) || k < ZOOM_FAR_BELOW) return 'far';
  return k >= ZOOM_CLOSE_AT ? 'close' : 'mid';
}

/**
 * Factor that keeps cluster titles at a constant screen size when zoomed out (never shrinks
 * them below their graph size when zoomed in).
 */
export function inverseScale(k: number): number {
  if (!Number.isFinite(k) || k <= 0) return 1;
  return Math.max(1, 1 / k);
}

/** Zoom scale that shows the given level (used by zoom buttons / palette "zoom to …"). */
export function scaleForLevel(level: ZoomLevel): number {
  if (level === 'far') return 0.4;
  if (level === 'mid') return 1;
  return 1.8;
}

/** Graph font size of node names at scale 1. */
export const LABEL_PX = 12;
/** Screen size node names keep when zoomed out (within `mid`). */
export const LABEL_SCREEN_PX = 9.2;
export const MAX_LABEL_SCALE = 1.8;

/**
 * Factor for node-name font size: 1 from {@link LABEL_SCREEN_PX} / {@link LABEL_PX} zoom up,
 * growing as the view zooms out (names stay ~9 px on screen), capped at
 * {@link MAX_LABEL_SCALE}. Quantised to 0.1 so names are re-cut only a few times per zoom.
 */
export function labelScale(k: number): number {
  if (!Number.isFinite(k) || k <= 0) return MAX_LABEL_SCALE;
  const raw = LABEL_SCREEN_PX / (LABEL_PX * k);
  const clamped = Math.min(MAX_LABEL_SCALE, Math.max(1, raw));
  return Math.round(clamped * 10) / 10;
}
