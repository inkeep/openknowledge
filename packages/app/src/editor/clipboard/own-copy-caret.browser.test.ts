import { TextSelection } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import { describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { textPosition } from '../editor-rig.test-helper';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from './clipboard-editor.test-helper';

type Position = (editor: Editor) => number;

const endOf =
  (text: string): Position =>
  (editor) =>
    textPosition(editor, text) + text.length;
const endOfFirstLine: Position = (editor) => (editor.state.doc.firstChild?.nodeSize ?? 0) - 1;
const emptyLine: Position = (editor) => {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found < 0 && node.isTextblock && node.content.size === 0) found = pos + 1;
  });
  return found;
};

function select(editor: Editor, from: Position, to: Position = from): void {
  const { doc, tr } = editor.state;
  editor.view.focus();
  editor.view.dispatch(tr.setSelection(TextSelection.create(doc, from(editor), to(editor))));
}

async function firstLinePasted(source: string, target: string, place: Position) {
  const from = await mountClipboardEditor(source);
  select(from, () => 1, endOfFirstLine);
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(from, 'copy', clipboard);
  const page = await mountClipboardEditor(target);
  select(page, place);
  dispatchClipboardEvent(page, 'paste', clipboard);
  return page;
}

const linesOf = (page: Editor) => page.state.doc.textBetween(0, page.state.doc.content.size, '\n');

describe.each([
  ['a tag', 'About #topic now.'],
  ['a web address', 'Read https://localhost/one now.'],
  ['a line break', 'Alpha\\\nbeta now.'],
  ['plain words', 'Alpha beta now.'],
])('after one line with %s is pasted, typing goes on behind it', (_what, line) => {
  test.each<[string, string, Position]>([
    ['at the end of a sentence', 'start\n\nnext line', endOf('start')],
    ['on an empty line', 'start\n\n\nnext line', emptyLine],
    ['at the end of a list item', '- first\n- next line', endOf('first')],
    ['at the end of a heading', '## Head\n\nnext line', endOf('Head')],
  ])('%s', async (_where, target, place) => {
    const page = await firstLinePasted(`${line}\n\nTail.`, target, place);

    await userEvent.keyboard('!');

    expect(linesOf(page)).toMatch(/now\.!\nnext line$/);
  });
});

test('after lines that end with a rule are pasted into an empty page, typing goes on below it', async () => {
  const from = await mountClipboardEditor('About #topic now.\n\n---\n\nnext line');
  select(
    from,
    () => 1,
    (editor) => textPosition(editor, 'next line'),
  );
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(from, 'copy', clipboard);
  const page = await mountClipboardEditor('');
  select(page, () => 1);
  dispatchClipboardEvent(page, 'paste', clipboard);

  await userEvent.keyboard('!');

  expect(markdown.serialize(page.getJSON())).toBe('About #topic now.\n\n---\n\n!\n');
});

test('highlighted words copied from inside a line arrive highlighted', async () => {
  const page = await firstLinePasted('The ==quiet hours==.', '', () => 1);

  expect(page.view.dom.querySelector('mark')?.textContent).toBe('quiet hours');
  expect(linesOf(page)).toBe('The quiet hours.');
});
