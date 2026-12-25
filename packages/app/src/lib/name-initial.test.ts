import { expect, test } from 'vitest';
import { nameInitial } from './name-initial';

test.each([
  ['dima', 'D'],
  ['ß Example', 'S'],
  ['  émile', 'É'],
  ['🚀 Launch', '🚀'],
  ['   ', ''],
])('the initial of "%s" is "%s"', (name, initial) => {
  expect(nameInitial(name)).toBe(initial);
});
