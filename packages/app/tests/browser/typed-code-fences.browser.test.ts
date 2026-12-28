import { expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  markdown,
  mountClipboardEditor,
} from '../../src/editor/clipboard/clipboard-editor.test-helper';
import { textPosition } from '../../src/editor/editor-rig.test-helper';

async function openAtStart(source: string) {
  const editor = await mountClipboardEditor(source);
  editor.view.focus();
  expect(editor.view.hasFocus()).toBe(true);
  return editor;
}

test.each([
  ['```python{Enter}', '```python'],
  ['```c++{Enter}', '```c++'],
  ['```no-such-language{Enter}', '```no-such-language'],
  ['```{Enter}', '```'],
  ['```ts ', '```ts'],
  ['```c++ ', '```c++'],
  ['~~~python{Enter}', '~~~python'],
  ['````md{Enter}', '````md'],
])('typing %s and then code makes a block that opens with %s', async (typed, opener) => {
  const editor = await openAtStart('');

  await userEvent.keyboard(`${typed}x = 1`);

  const fence = opener.replace(/[^`~].*/, '');
  expect(markdown.serialize(editor.getJSON())).toBe(`${opener}\nx = 1\n${fence}\n`);
});

test('a shorter fence and other signs typed inside a code block stay in it', async () => {
  const editor = await openAtStart('');
  const example = '```js\nx = 1\n```\n~~~~';

  await userEvent.keyboard(`\`\`\`\`md{Enter}${example.replaceAll('\n', '{Enter}')}{Enter}`);
  await userEvent.keyboard('````{Enter}After');

  expect(markdown.serialize(editor.getJSON())).toBe(`\`\`\`\`md\n${example}\n\`\`\`\`\n\nAfter\n`);
});

test.each([
  ['a list', '- ```js\n  run\n  ```\n', '- ```js\n  run\n  ```\n  After\n'],
  ['a quote', '> ```js\n> run\n> ```\n', '> ```js\n> run\n> ```\n>\n> After\n'],
  [
    'a callout',
    '<Callout>\n\n```js\nrun\n```\n\n</Callout>\n',
    '<Callout>\n  ```js\n  run\n  ```\n\n  After\n</Callout>\n',
  ],
])('a closing fence longer than the opening one closes a block in %s', async (_, source, after) => {
  const editor = await openAtStart(source);
  editor.commands.setTextSelection(textPosition(editor, 'run') + 'run'.length);

  await userEvent.keyboard('{Enter}````{Enter}After');

  expect(markdown.serialize(editor.getJSON())).toBe(after);
});

test('three backticks stay text until the line is finished', async () => {
  const editor = await openAtStart('');

  await userEvent.keyboard('```py');

  expect(editor.getJSON().content).toEqual([
    { type: 'paragraph', content: [{ type: 'text', text: '```py' }] },
  ]);
});

test.each([
  ['a space', ' ', '```py [[Roadmap]] first'],
  ['Shift and Enter', '{Shift>}{Enter}{/Shift}', '```py\\\n[[Roadmap]] first'],
])('a fence typed in front of text stays text after %s', async (_, key, words) => {
  const editor = await openAtStart('[[Roadmap]] first');

  await userEvent.keyboard(`\`\`\`py${key}`);

  expect(markdown.serialize(editor.getJSON())).toBe(`${words.replaceAll('`', '\\`')}\n`);
});

test.each([
  ['Enter', '{Enter}', '|  ```py|\n| --- |\n| nextx |\n'],
  ['Shift and Enter', '{Shift>}{Enter}{/Shift}', '|  ```py<br />x|\n| --- |\n| next |\n'],
  ['a space', ' ', '|  ```py x|\n| --- |\n| next |\n'],
])('a fence typed in a table cell stays text after %s', async (_, key, table) => {
  const editor = await openAtStart('|  |\n| --- |\n| next |');

  await userEvent.keyboard(`\`\`\`py${key}x`);

  expect(markdown.serialize(editor.getJSON())).toBe(table);
});
