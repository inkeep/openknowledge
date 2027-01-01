import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import type { Editor } from '@tiptap/core';
import { expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { mountClipboardEditor } from '../clipboard/clipboard-editor.test-helper';
import { sharedExtensions } from './shared';
import { openTableEditor } from './table-editor.test-helper';

const markdown = new MarkdownManager({ extensions: sharedExtensions });

function shownPart(editor: Editor, selector = 'a[href="#tag/topic"]'): Promise<Element> {
  return vi.waitFor(() => {
    const part = editor.view.dom.querySelector(selector);
    return part?.firstChild instanceof Text ? part : expect.unreachable(`no ${selector}`);
  });
}

function pressAsFirefoxDoes({ view }: Editor, keys: string, part: Element) {
  const selection = document.getSelection() ?? expect.unreachable('no selection');
  const [key = '', ...held] = keys.split('+').reverse();
  const shiftKey = held.includes('Shift');
  const press = { key, shiftKey, metaKey: held.includes('Meta'), bubbles: true };
  view.dom.dispatchEvent(new KeyboardEvent('keydown', press));
  if (shiftKey) selection.extend(part, 0);
  else selection.collapse(part, 0);
}

const KEYS_BESIDE_A_TAG = [
  { keys: 'Home', line: 'one #topic|', becomes: 'qone #topic' },
  { keys: 'Home', line: '#topic|', becomes: 'q#topic' },
  { keys: 'Home', line: '|#topic one', becomes: 'q#topic one' },
  { keys: 'Shift+Home', line: 'one #topic|', becomes: 'q' },
  { keys: 'Meta+ArrowLeft', line: 'one #topic|', becomes: 'qone #topic' },
  { keys: 'End', line: '|#topic one', becomes: '#topic oneq' },
  { keys: 'End', line: 'one #topic|', becomes: 'one #topicq' },
  { keys: 'Shift+End', line: '|#topic one', becomes: 'q' },
];

const ABOVE = 'above';
const BELOW = 'below';
const amongLines = (line: string) => `${ABOVE}\n\n${line}\n\n${BELOW}\n`;

async function pageAfterKeysAndLetter(
  { keys, line }: { keys: string; line: string },
  changePage: (part: Element) => void = () => {},
): Promise<string> {
  const editor = await mountClipboardEditor(amongLines(line.replace('|', '')));
  editor.view.focus();
  editor.commands.setTextSelection(
    line.startsWith('|') ? ABOVE.length + 3 : editor.state.doc.content.size - BELOW.length - 3,
  );

  const part = await shownPart(editor);
  pressAsFirefoxDoes(editor, keys, part);
  changePage(part);
  await userEvent.keyboard('q');

  return markdown.serialize(editor.getJSON());
}

test.each(KEYS_BESIDE_A_TAG)(
  '$keys in "$line" goes to the edge of the line when the browser stops inside the tag',
  async ({ becomes, ...press }) => {
    expect(await pageAfterKeysAndLetter(press)).toBe(amongLines(becomes));
  },
);

test.each(KEYS_BESIDE_A_TAG)(
  '$keys in "$line" goes there also when the page changes before the browser reports the cursor',
  async ({ becomes, ...press }) => {
    const after = await pageAfterKeysAndLetter(press, (part) => {
      part.closest('p')?.setAttribute('data-changed', '');
    });
    expect(after).toBe(amongLines(becomes));
  },
);

test.each(['Home', 'Shift+Home'])(
  'words that change in the line of a tag right after %s are kept',
  async (keys) => {
    const editor = await mountClipboardEditor('one #topic');
    const tag = await shownPart(editor);
    editor.view.focus();
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);

    pressAsFirefoxDoes(editor, keys, tag);
    tag.closest('p')?.firstChild?.replaceWith('once ');

    await expect.poll(() => markdown.serialize(editor.getJSON())).toBe('once #topic\n');
  },
);

test('Home goes to the start of the row the tag stands in, before another key is pressed', async () => {
  await document.fonts.ready;
  const editor = await mountClipboardEditor(`${'word '.repeat(60)}#topic`);
  const { view } = editor;
  view.focus();
  const end = editor.state.doc.content.size - 1;
  editor.commands.setTextSelection(end);

  const tag = await shownPart(editor);
  pressAsFirefoxDoes(editor, 'Home', tag);
  await expect.poll(() => editor.state.selection.head).toBeLessThan(end);

  const row = tag.getBoundingClientRect();
  const isInRow = (pos: number) => {
    const { top, bottom } = view.coordsAtPos(pos, 1);
    const middle = (top + bottom) / 2;
    return middle > row.top && middle < row.bottom;
  };
  const { head } = editor.state.selection;
  expect([head - 1, head].map(isInRow)).toEqual([false, true]);
});

test.each([
  {
    key: 'End',
    line: '[[Plan for the whole year]] tail',
    becomes: '[[Plan for the whole year]]q tail',
  },
  {
    key: 'Home',
    line: 'lead [[Plan for the whole year]]',
    becomes: 'lead q[[Plan for the whole year]]',
  },
  {
    key: 'Home',
    line: 'ראשית [[תוכנית לכל השנה הבאה]]',
    becomes: 'ראשית q[[תוכנית לכל השנה הבאה]]',
  },
])(
  '$key in "$line" keeps to the row when the link runs over two',
  async ({ key, line, becomes }) => {
    await document.fonts.ready;
    const editor = await mountClipboardEditor(line);
    const { view } = editor;
    const link = await shownPart(editor, '[data-wiki-link]');
    view.dom.style.boxSizing = 'content-box';
    view.dom.style.width = `${link.getBoundingClientRect().width * 0.8}px`;
    expect(link.getClientRects()).toHaveLength(2);
    view.focus();
    editor.commands.setTextSelection(key === 'End' ? 1 : editor.state.doc.content.size - 1);

    pressAsFirefoxDoes(editor, key, link);
    await userEvent.keyboard('q');

    expect(markdown.serialize(editor.getJSON())).toBe(`${becomes}\n`);
  },
);

test('Home keeps to its cell when the start of the cell is scrolled under the first column', async () => {
  const names = Array.from({ length: 9 }, (_, i) => (i === 2 ? 'alphabet #topic' : `Column ${i}`));
  const { editor, wrapper, cell } = await openTableEditor(
    `| ${names.join(' | ')} |\n|${' --- |'.repeat(names.length)}`,
    { width: 420, height: 400 },
  );
  const tag = await shownPart(editor);
  editor.view.focus();
  editor.commands.setTextSelection(editor.view.posAtDOM(tag, 0));
  wrapper.scrollLeft +=
    cell(0, 2).getBoundingClientRect().left - cell(0).getBoundingClientRect().left;

  pressAsFirefoxDoes(editor, 'Home', tag);
  await userEvent.keyboard('q');

  expect(cell(0, 2).textContent).toBe('alphabet q#topic');
});

test('a letter that follows Home at once finds the cursor outside the tag', async () => {
  const editor = await mountClipboardEditor('one #topic');
  const tag = await shownPart(editor);
  editor.view.focus();
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);

  pressAsFirefoxDoes(editor, 'Home', tag);
  editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', bubbles: true }));

  expect(tag.contains(document.getSelection()?.focusNode ?? null)).toBe(false);
});

test.each([
  {
    next: 'the mouse',
    begin: ({ left, bottom }: { left: number; bottom: number }) =>
      new MouseEvent('mousedown', { clientX: left + 20, clientY: bottom - 1, bubbles: true }),
  },
  {
    next: 'Shift+ArrowLeft',
    begin: () => new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true }),
  },
])(
  'a selection into the tag made with $next stays when an End before it moved nothing',
  async ({ begin }) => {
    const editor = await mountClipboardEditor('one #topic');
    const { view } = editor;
    const tag = await shownPart(editor);
    const end = editor.state.doc.content.size - 1;
    view.focus();
    editor.commands.setTextSelection(end);
    view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));

    view.dom.dispatchEvent(begin(view.coordsAtPos(end)));
    document.getSelection()?.extend(tag, 0);
    tag.closest('p')?.setAttribute('data-changed', '');

    await expect.poll(() => editor.state.selection.head).toBe(end - 1);
    expect(editor.state.selection.anchor).toBe(end);
  },
);

test('a key that moves nothing leaves a cursor alone that lands in the tag later', async () => {
  const editor = await mountClipboardEditor('one #topic two');
  const tag = await shownPart(editor);
  editor.view.focus();
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  await userEvent.keyboard('{End}');

  const caretMoved = new Promise((resolve) => {
    document.addEventListener('selectionchange', resolve, { once: true });
  });
  document.getSelection()?.collapse(tag, 0);
  await caretMoved;

  expect(tag.contains(document.getSelection()?.focusNode ?? null)).toBe(true);
});
