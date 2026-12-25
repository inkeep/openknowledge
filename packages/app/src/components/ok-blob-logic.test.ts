import { expect, test } from 'vitest';
import { nextClickLevel, RAGE_WINDOW_MS } from './ok-blob-logic';

test.each([
  { what: 'the first click', previous: 0, after: 0, level: 1 },
  { what: 'a quick second click', previous: 1, after: 100, level: 2 },
  { what: 'a click at the end of the window', previous: 2, after: RAGE_WINDOW_MS - 1, level: 3 },
  { what: 'more quick clicks', previous: 3, after: 0, level: 3 },
  { what: 'a click after the window', previous: 2, after: RAGE_WINDOW_MS, level: 1 },
] as const)('$what brings the mascot to level $level', ({ previous, after, level }) => {
  expect(nextClickLevel(previous, after)).toBe(level);
});
