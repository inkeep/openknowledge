import { expect, test } from 'vitest';
import { extractAuthoredTags } from './tag-catalog.ts';

test.each([
  ['a line that starts with triple-backtick code', '```run``` first'],
  ["a code block on a list item's own line", '- ```sh\n  echo #inside\n  ```'],
])('reads only the tags below %s', (_, code) => {
  expect([...extractAuthoredTags(`${code}\n\nA page about #after`)]).toEqual(['after']);
});
