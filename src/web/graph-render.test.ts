import { describe, expect, it } from 'vitest';
import { shouldPin, strandedTarget } from './graph-render';

describe('shouldPin', () => {
  it('treats click jitter as a click', () => {
    expect(shouldPin(0, 0)).toBe(false);
    expect(shouldPin(3, 0)).toBe(false);
    expect(shouldPin(2, 2)).toBe(false);
  });

  it('pins once the total displacement reaches the click distance', () => {
    expect(shouldPin(4, 0)).toBe(true);
    expect(shouldPin(-3, -3)).toBe(true);
  });

  it('does not pin a drag that returns to its start', () => {
    expect(shouldPin(10 - 10, -5 + 5)).toBe(false);
  });
});

describe('strandedTarget', () => {
  it('resumes toward the recorded layout destination when the node was stopped short', () => {
    expect(strandedTarget('transform:translate(100,50)', 'translate(40,20)')).toBe(
      'translate(100,50)',
    );
  });

  it('does nothing when the node already sits at its destination or none was recorded', () => {
    expect(strandedTarget('transform:translate(100,50)', 'translate(100,50)')).toBeNull();
    expect(strandedTarget(undefined, 'translate(1,2)')).toBeNull();
    expect(strandedTarget('d:M0,0', 'translate(1,2)')).toBeNull();
  });
});
