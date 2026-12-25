import { expect, test } from 'vitest';
import { normalizePathInput } from './path-input';

test.each([
  ['  a // b.md ', 'a/b.md'],
  [' planning .md ', 'planning .md'],
])('%j becomes %j', (raw, path) => {
  expect(normalizePathInput(raw, 'path')).toEqual({ ok: true, path });
});

test.each(['/a', 'a/', 'a/   /b', 'a\n', 'a/../b'])('%j is refused, not repaired', (raw) => {
  expect(normalizePathInput(raw, 'path').ok).toBe(false);
});

test('inline rename cannot change the parent', () => {
  expect(normalizePathInput('a//b', 'name').ok).toBe(false);
});
