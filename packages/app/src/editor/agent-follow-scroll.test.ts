import { describe, expect, test } from 'vitest';
import { changedRangeIsOnScreen, followPlacement, scrollTargetOf } from './agent-follow-scroll';

const REGION = { top: 56, bottom: 700 };

describe('changedRangeIsOnScreen', () => {
  test.each([
    ['above what you see', { top: 10, bottom: 50 }, false],
    ['across the top edge', { top: 20, bottom: 80 }, true],
    ['inside', { top: 100, bottom: 140 }, true],
    ['across the bottom edge', { top: 680, bottom: 740 }, true],
    ['below what you see', { top: 720, bottom: 760 }, false],
    ['past both edges', { top: -12_000, bottom: 20_000 }, true],
  ])('a change %s', (_where, range, onScreen) => {
    expect(changedRangeIsOnScreen(range, REGION)).toBe(onScreen);
  });

  test('a collapsed band stands down only for a range that straddles it', () => {
    const collapsed = { top: 300, bottom: 300 };
    expect(changedRangeIsOnScreen({ top: 280, bottom: 320 }, collapsed)).toBe(true);
    expect(changedRangeIsOnScreen({ top: 400, bottom: 450 }, collapsed)).toBe(false);
    expect(changedRangeIsOnScreen({ top: 100, bottom: 150 }, collapsed)).toBe(false);
  });

  test('unmeasurable geometry reports on-screen so the reader is never yanked on a guess', () => {
    expect(changedRangeIsOnScreen({ top: Number.NaN, bottom: Number.NaN }, REGION)).toBe(true);
    expect(changedRangeIsOnScreen({ top: 0, bottom: Number.POSITIVE_INFINITY }, REGION)).toBe(true);
  });
});

describe('followPlacement', () => {
  test('a change that fits in the region is centered', () => {
    expect(followPlacement({ top: 20_000, bottom: 20_300 }, REGION)).toBe('center');
  });

  test('a change taller than the region lands with its start at the top', () => {
    expect(followPlacement({ top: 20_000, bottom: 23_800 }, REGION)).toBe('top');
  });
});

describe('scrollTargetOf', () => {
  test('a scrolled container adds its scroll offset to the change position', () => {
    expect(scrollTargetOf({ top: 300, bottom: 340 }, { top: 100, scrollTop: 5_000 })).toEqual({
      top: 5_200,
      height: 40,
    });
  });
});
