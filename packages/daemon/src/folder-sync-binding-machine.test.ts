import { expect, test } from 'vitest';
import { nextRefusalRecheckMs } from './folder-sync-binding-machine.ts';

test('the base delay for rechecking refused changes doubles from one minute up to one hour', () => {
  const pauses: number[] = [];
  let previous: number | undefined;
  for (let check = 0; check < 8; check++) {
    previous = nextRefusalRecheckMs(previous);
    pauses.push(previous / 60_000);
  }
  expect(pauses).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
});
