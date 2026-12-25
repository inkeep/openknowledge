import { expect, test } from 'vitest';
import { computeBaseScale } from './pdf-layout.ts';

const PAGES = {
  letter: { naturalWidth: 612, naturalHeight: 792 },
  slide: { naturalWidth: 960, naturalHeight: 540 },
};

test.each([
  ['letter', 'fit-width', 720, 600, 696 / 612],
  ['slide', 'fit-width', 720, 9999, 696 / 960],
  ['letter', 'fit-width', 0, 600, 1],
  ['letter', 'fit-width', 30, 600, 0.1],
  ['letter', 'fit-height', 720, 1000, 976 / 792],
  ['slide', 'fit-height', 9999, 1000, 976 / 540],
  ['letter', 'fit-height', 720, 0, 1],
  ['letter', 'single', 720, 600, 1],
  ['slide', 'single', 720, 600, 1],
  ['letter', 'two-odd', 720, 600, 336 / 612],
  ['letter', 'two-odd', 0, 600, 1],
  ['slide', 'two-even', 720, 600, 336 / 960],
  ['letter', 'two-even', 0, 600, 1],
] as const)(
  'a %s page, %s in a viewer of %d by %d, is scaled by %d',
  (page, mode, width, height, scale) => {
    expect(computeBaseScale(mode, PAGES[page], width, height)).toBeCloseTo(scale, 5);
  },
);
