import { clsx } from 'clsx';
import { expect, test } from 'vitest';
import { describeBoth } from './mock-consumer';

test('a file loads the real source module and the real dependency', () => {
  expect(describeBoth()).toBe('real-alpha+real-beta');
  expect(clsx('real', 'dependency')).toBe('real dependency');
});
