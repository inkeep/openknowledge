import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { MASCOT_OUTLINE_PATH } from './mascot-outline';
import {
  buildMorphedPath,
  ease,
  MORPH_SOURCE,
  morphFrameAt,
  POSE_SEQUENCE,
  RESTING_PATH,
  STROKE_WIDTH,
  toMorphSource,
} from './working-avatar-shapes';

describe('morphFrameAt', () => {
  const SEQ = 4;
  const DUR = 8;

  test('starts on the first segment with zero progress', () => {
    expect(morphFrameAt(0, SEQ, DUR, false)).toEqual({ from: 0, to: 1, t: 0 });
  });

  test('walks segments in order across the cycle', () => {
    expect(morphFrameAt(2.5, SEQ, DUR, false).from).toBe(0);
    expect(morphFrameAt(3, SEQ, DUR, false).from).toBe(1);
    expect(morphFrameAt(6, SEQ, DUR, false).from).toBe(2);
    expect(morphFrameAt(6, SEQ, DUR, false).to).toBe(3);
  });

  test('wraps at the cycle boundary rather than running off the end', () => {
    expect(morphFrameAt(DUR, SEQ, DUR, false)).toEqual(morphFrameAt(0, SEQ, DUR, false));
    expect(morphFrameAt(DUR * 3 + 1, SEQ, DUR, false)).toEqual(morphFrameAt(1, SEQ, DUR, false));
  });

  test('never indexes past the last pose', () => {
    const frame = morphFrameAt(DUR - 1e-9, SEQ, DUR, false);
    expect(frame.to).toBeLessThanOrEqual(SEQ - 1);
  });

  test('hold finishes the morph early and then sits still', () => {
    const segment = DUR / (SEQ - 1);
    expect(morphFrameAt(segment * 0.58, SEQ, DUR, true).t).toBe(1);
    expect(morphFrameAt(segment * 0.9, SEQ, DUR, true).t).toBe(1);
    expect(morphFrameAt(segment * 0.9, SEQ, DUR, false).t).toBeLessThan(1);
  });
});

describe('ease', () => {
  test('is pinned at both ends and symmetric about the midpoint', () => {
    expect(ease(0)).toBe(0);
    expect(ease(1)).toBe(1);
    expect(ease(0.5)).toBeCloseTo(0.5, 10);
    expect(ease(0.25) + ease(0.75)).toBeCloseTo(1, 10);
  });
});

describe('POSE_SEQUENCE', () => {
  test('starts and ends at home so the loop closes seamlessly', () => {
    expect(POSE_SEQUENCE[0].path).toBe(RESTING_PATH);
    expect(POSE_SEQUENCE.at(-1)).toEqual(POSE_SEQUENCE[0]);
  });

  test('every pose can be drawn with the same path commands', () => {
    for (const [index, pose] of POSE_SEQUENCE.entries()) {
      expect(buildMorphedPath(MORPH_SOURCE.fragments, MORPH_SOURCE.numbers[index])).toBe(pose.path);
    }
  });

  test('only the comma lifts the face', () => {
    expect(POSE_SEQUENCE.map((pose) => pose.eyeOffsetY)).toEqual([0, 0, 0, 0, -2.9, 0, 0, 0]);
  });
});

describe('morph source', () => {
  const A = 'M1.00 2.00C3.00 4.00 5.00 6.00 7.00 8.00Z';
  const B = 'M3.00 4.00C5.00 6.00 7.00 8.00 9.00 10.00Z';

  test('splits a path into shared command fragments plus its numbers', () => {
    const source = toMorphSource([A, B]);
    expect(source.numbers[0]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(source.numbers[1]).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);
  });

  test('rebuilds the original path when handed the original numbers', () => {
    const source = toMorphSource([A, B]);
    expect(buildMorphedPath(source.fragments, source.numbers[0])).toBe(A);
  });

  test('a half-way lerp lands half-way between the two shapes', () => {
    const source = toMorphSource([A, B]);
    const mid = source.numbers[0].map((n, i) => n + (source.numbers[1][i] - n) * 0.5);
    expect(buildMorphedPath(source.fragments, mid)).toBe(
      'M2.00 3.00C4.00 5.00 6.00 7.00 8.00 9.00Z',
    );
  });
});

describe('resting pose', () => {
  test('the resting pose is a closed path the morph engine can parse', () => {
    expect(RESTING_PATH.endsWith('Z')).toBe(true);
    expect(MORPH_SOURCE.numbers[0]).toHaveLength(40 * 6 + 2);
  });

  test('the outline the resting pose was traced from has not moved', () => {
    const digest = createHash('sha256').update(MASCOT_OUTLINE_PATH).digest('hex').slice(0, 16);
    expect(
      digest,
      'MASCOT_OUTLINE_PATH changed. Check the resting pose and stroke width before updating this digest.',
    ).toBe('abc881bcf4959fe4');
  });

  test('the stroke width is the weight the pose was traced at', () => {
    expect(STROKE_WIDTH).toBeCloseTo(2.26, 2);
  });
});
