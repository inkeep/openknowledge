import { expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import {
  markdown,
  mountClipboardEditor,
} from '../../src/editor/clipboard/clipboard-editor.test-helper';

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
  ['~~~python{Enter}', '```python'],
  ['````md{Enter}', '```md'],
])('typing %s and then code makes a block that opens with %s', async (typed, opener) => {
  const editor = await openAtStart('');

  await userEvent.keyboard(`${typed}x = 1`);

  expect(markdown.serialize(editor.getJSON())).toBe(`${opener}\nx = 1\n\`\`\`\n`);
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
