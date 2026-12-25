import { expect, test } from 'vitest';
import { resolvePartition } from './sidebar-partition.ts';

test('as a window narrows, the right sidebar gives way below 1280 pixels and the left one below 1024', () => {
  const at = (width: number) => ({
    width,
    left: resolvePartition(null, width, 'left'),
    right: resolvePartition(null, width, 'right'),
  });
  expect([1280, 1279, 1024, 1023].map(at)).toEqual([
    { width: 1280, left: 'above', right: 'above' },
    { width: 1279, left: 'above', right: 'below' },
    { width: 1024, left: 'above', right: 'below' },
    { width: 1023, left: 'below', right: 'below' },
  ]);
});

test('inside another app no window is wide enough for either sidebar', () => {
  expect(resolvePartition('cursor', 2000, 'left')).toBe('embedded');
  expect(resolvePartition('cursor', 2000, 'right')).toBe('embedded');
});
