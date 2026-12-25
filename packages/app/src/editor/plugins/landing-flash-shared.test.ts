import { expect, test } from 'vitest';
import { clampFlashRange } from './landing-flash-shared';

test.for([
  { landed: 'on the block', range: [10, 20, 'exact'], shown: { from: 10, to: 20 } },
  {
    landed: 'on a block of its kind',
    range: [10, 20, 'same-type-ordinal'],
    shown: { from: 10, to: 20 },
  },
  { landed: 'on a guess by position', range: [10, 20, 'ordinal'], shown: null },
  { landed: 'on the nearest block left', range: [10, 20, 'clamped'], shown: null },
  {
    landed: 'on a block that runs past the end',
    range: [90, 9999, 'exact'],
    shown: { from: 90, to: 100 },
  },
  { landed: 'from before the start', range: [-5, 20, 'exact'], shown: { from: 0, to: 20 } },
  { landed: 'on an empty block', range: [20, 20, 'exact'], shown: null },
  { landed: 'on a block that is gone', range: [140, 160, 'exact'], shown: null },
] as const)('a landing $landed highlights $shown', ({ range: [from, to, grade], shown }) => {
  expect(clampFlashRange(100, from, to, grade)).toEqual(shown);
});
