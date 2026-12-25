import { expect, test, vi } from 'vitest';
import { thoughtPreview } from './thought-preview.ts';

test('a streaming thought converts only its last paragraph', () => {
  const toPlainText = vi.fn((markdown: string) => markdown);
  const earlier = 'An earlier paragraph. '.repeat(500);

  expect(thoughtPreview(`${earlier}\n\nThe latest words`, true, toPlainText)).toBe(
    'The latest words',
  );
  expect(toPlainText).toHaveBeenCalledTimes(1);
  expect(toPlainText).toHaveBeenCalledWith('The latest words');
});

test.for([
  [
    'the last paragraph, its markdown removed',
    '**Plan**\n\nNow **checking the te',
    'Now checking the te',
  ],
  ['the last line of bold text that wraps', 'Plan\n\n**Running the\ntest suite**', 'test suite'],
  ['past a line of spaces', 'Earlier\n  \nLatest', 'Latest'],
  ['code as written', 'Plan\n\n```js\nconst a = 1\n\nconst b = a**2', 'const b = a**2'],
  ['a comment in code, not a heading', 'Plan\n\n```py\nx = 1\n\n# retry', '# retry'],
  ['code between tildes', 'Plan\n\n~~~\nfirst\n\n- not a list', '- not a list'],
  ['code with its spaces closed up', 'Plan\n\n```py\nx  =  1', 'x = 1'],
  ['the end of a closed code block', 'Plan\n\n```\nx = 1\n\n# note\n```', '# note'],
  ['the text after a code block', '```\ncode\n```\n\nAfter the fence', 'After the fence'],
  [
    'the line before a code block that is still empty',
    'Planning the edit\n\n```ts',
    'Planning the edit',
  ],
  ['the line above code that has not started yet', '- ```sh\n  run\n```js', 'run'],
] as const)('a streaming thought previews %s', ([, text, preview]) => {
  expect(thoughtPreview(text, true)).toBe(preview);
});

test('a finished thought previews its first line, keeping the text of inline code', () => {
  expect(thoughtPreview('**Planning the change**\n\nThen the tests.', false)).toBe(
    'Planning the change',
  );
  expect(thoughtPreview('`**kwargs` must be forwarded', false)).toBe('**kwargs must be forwarded');
});
