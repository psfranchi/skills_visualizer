import { describe, expect, it } from 'vitest';
// Vitest serves CSS imports empty unless listed in `test.css.include` (vitest.config.ts).
import css from './styles.css?raw';
import {
  contrastRatio,
  EDGE_LABEL_ZOOM,
  ENGINE_COLORS,
  edgeConfidence,
  edgeStyle,
  motionDuration,
  nextThemePreference,
  parseThemePreference,
  resolveTheme,
  SEVERITY_COLORS,
  TRANSITION_MS,
} from './theme';

/** `--name: value;` declarations inside the first block matching `selector {`. */
function tokens(selector: string): Map<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`missing ${selector}`);
  const body = css.slice(start, css.indexOf('\n}', start));
  return new Map(
    [...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [
      m[1] as string,
      (m[2] as string).trim(),
    ]),
  );
}

describe('CSS tokens mirror the validated palettes', () => {
  const blocks = { light: tokens(':root'), dark: tokens(':root[data-theme="dark"]') };
  for (const mode of ['light', 'dark'] as const) {
    it(`${mode}: engine and severity tokens`, () => {
      for (const [engine, hex] of Object.entries(ENGINE_COLORS[mode])) {
        expect(blocks[mode].get(`--engine-${engine}`)).toBe(hex);
      }
      for (const [severity, hex] of Object.entries(SEVERITY_COLORS[mode])) {
        expect(blocks[mode].get(`--severity-${severity}`)).toBe(hex);
      }
    });
  }

  for (const mode of ['light', 'dark'] as const) {
    it(`${mode}: glyphs clear their contrast floors`, () => {
      const t = blocks[mode];
      const get = (name: string) => t.get(name) ?? '';
      for (const severity of ['info', 'warning', 'error']) {
        // Severity glyphs are 9 px text: WCAG text contrast.
        expect(
          contrastRatio(get(`--severity-ink-${severity}`), get(`--severity-${severity}`)),
        ).toBeGreaterThanOrEqual(4.5);
      }
      // Subagent role glyph / card fold are graphics on the node fill: 3:1.
      expect(contrastRatio(get('--node-detail'), get('--node-fill'))).toBeGreaterThanOrEqual(3);
    });
  }

  it('computes WCAG contrast', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#777777', '#777777')).toBe(1);
  });

  it('dark theme overrides every colour token the light theme defines', () => {
    const shared = new Set(['--motion', '--font-sans', '--font-mono', '--canvas', '--node-halo']);
    const missing = [...blocks.light.keys()].filter(
      (name) => !shared.has(name) && !name.startsWith('--edge-active') && !blocks.dark.has(name),
    );
    expect(missing).toEqual([]);
  });

  it('keeps colour literals out of rules (only token blocks hold hex values)', () => {
    const rest = css.slice(css.indexOf('@media (prefers-reduced-motion'));
    expect(rest.match(/#[0-9a-f]{3,8}\b|rgba?\(/gi)).toBeNull();
  });
});
describe('theme preference', () => {
  it('parses stored values, defaulting to system', () => {
    expect(parseThemePreference('dark')).toBe('dark');
    expect(parseThemePreference('light')).toBe('light');
    expect(parseThemePreference(null)).toBe('system');
    expect(parseThemePreference('purple')).toBe('system');
  });

  it('cycles system → light → dark → system', () => {
    expect(nextThemePreference('system')).toBe('light');
    expect(nextThemePreference('light')).toBe('dark');
    expect(nextThemePreference('dark')).toBe('system');
  });

  it('resolves system from the OS preference; explicit choices win', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });
});

describe('motion', () => {
  it('uses ~300 ms unless reduced motion is preferred', () => {
    expect(motionDuration(false)).toBe(TRANSITION_MS);
    expect(TRANSITION_MS).toBe(300);
    expect(motionDuration(true)).toBe(0);
  });
});

describe('edgeStyle', () => {
  it('treats a missing confidence as 1 and clamps out-of-range values', () => {
    expect(edgeConfidence({})).toBe(1);
    expect(edgeConfidence({ confidence: 1.7 })).toBe(1);
    expect(edgeConfidence({ confidence: -1 })).toBe(0);
  });

  it('grows width and opacity with confidence', () => {
    const low = edgeStyle({ evidence: 'inferred', confidence: 0.5 });
    const high = edgeStyle({ evidence: 'explicit' });
    expect(high).toEqual({ width: 2.25, opacity: 0.9, dash: null });
    expect(low.width).toBe(1.5);
    expect(low.opacity).toBe(0.6);
    expect(low.width).toBeLessThan(high.width);
  });

  it('dashes by evidence: solid explicit, distinct patterns otherwise', () => {
    const dashes = (['explicit', 'derived', 'inferred', 'annotation'] as const).map(
      (evidence) => edgeStyle({ evidence }).dash,
    );
    expect(dashes[0]).toBeNull();
    expect(new Set(dashes).size).toBe(4);
  });

  it('shows edge labels from a close zoom', () => {
    expect(EDGE_LABEL_ZOOM).toBeGreaterThan(1);
  });
});
