import { clsx } from 'clsx';
import { afterAll, expect, test } from 'vitest';
import { openDatabase } from '../idb-fixture.test-helper';
import { describeBoth } from '../mock-consumer';

test('loads the real source module and the real dependency', () => {
  expect(describeBoth()).toBe('real-alpha+real-beta');
  expect(clsx('real', 'dependency')).toBe('real dependency');
});

afterAll(async () => {
  localStorage.setItem('left-behind', 'local');
  sessionStorage.setItem('left-behind', 'session');
  (await openDatabase('left-behind')).close();
});
