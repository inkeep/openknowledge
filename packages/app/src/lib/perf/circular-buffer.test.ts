import { expect, test } from 'vitest';
import { CircularBuffer } from './circular-buffer';

test('keeps the newest items up to its capacity, oldest first', () => {
  const buffer = new CircularBuffer<number>(3);
  const kept = [1, 2, 3, 4, 5, 6, 7].map((item) => {
    buffer.push(item);
    return buffer.toArray();
  });

  expect(kept).toEqual([[1], [1, 2], [1, 2, 3], [2, 3, 4], [3, 4, 5], [4, 5, 6], [5, 6, 7]]);
  expect(buffer.length).toBe(3);
});

test('starts over empty after clear', () => {
  const buffer = new CircularBuffer<number>(3);
  for (const item of [1, 2, 3, 4]) buffer.push(item);

  buffer.clear();

  expect(buffer.length).toBe(0);
  expect(buffer.toArray()).toEqual([]);
  buffer.push(99);
  expect(buffer.toArray()).toEqual([99]);
});

test('refuses a capacity that is not a whole number above zero', () => {
  for (const capacity of [0, -1, 1.5]) expect(() => new CircularBuffer(capacity)).toThrow();
});
