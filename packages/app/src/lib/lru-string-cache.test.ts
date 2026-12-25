import { expect, test } from 'vitest';
import { LruStringCache } from './lru-string-cache';

test('past its limit the cache lets go of the entry read or written longest ago', () => {
  const cache = new LruStringCache(3);
  cache.set('read again', '1');
  cache.set('written again', '1');
  cache.set('left alone', '1');
  expect(cache.get('read again')).toBe('1');
  cache.set('written again', '2');

  cache.set('new', '1');

  expect(cache.get('left alone')).toBeUndefined();
  expect(cache.get('read again')).toBe('1');
  expect(cache.get('written again')).toBe('2');
  expect(cache.get('new')).toBe('1');
});
