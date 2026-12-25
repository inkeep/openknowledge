import { expect, test } from 'vitest';
import { isolatePath } from './path-utils';

test.each([
  ['closes an isolate it did not open', 'pic\u2069tures/', '\u2066pictures/\u2069'],
  ['opens an isolate and never closes it', 'pic\u2067tures/', '\u2066pic\u2067tures/\u2069\u2069'],
  ['opens an isolate and closes it', 'a\u2068b\u2069c/', '\u2066a\u2068b\u2069c/\u2069'],
])('a folder whose name %s cannot turn the text around it', (_case, path, isolated) => {
  expect(isolatePath(path)).toBe(isolated);
});
