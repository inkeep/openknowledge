import { CellSelection, cellAround } from '@tiptap/pm/tables';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { textPosition } from '../editor-rig.test-helper';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from './clipboard-editor.test-helper';

const TABLE = '| a | b |\n| - | - |\n| Eat @ | c |';

async function copied(page: string, inAnotherBrowser = false): Promise<DataTransfer> {
  const editor = await mountClipboardEditor(page);
  editor.view.focus();
  editor.commands.selectAll();
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', clipboard);
  if (!inAnotherBrowser) return clipboard;
  const visible = new DataTransfer();
  for (const type of ['text/plain', 'text/html'])
    visible.setData(type, clipboard.getData(type).replaceAll(/data-ok-copy="[^"]*"/g, ''));
  return visible;
}

async function openAtWord(shared?: Y.Doc) {
  const editor = await mountClipboardEditor(TABLE, null, { shared });
  const from = textPosition(editor, '@');
  editor.commands.setTextSelection({ from, to: from + 1 });
  editor.view.focus();
  const row = () => markdown.serialize(editor.getJSON()).trimEnd().split('\n').slice(2).join('\n');
  return { editor, row };
}

async function pasteAtWord(clipboard: DataTransfer) {
  const opened = await openAtWord();
  dispatchClipboardEvent(opened.editor, 'paste', clipboard);
  return opened;
}

const PLAN = `Plan:

<Callout type="tip" title="Mind">

Soak %%two days%% first.

- [x] Pack
- Go

![Seal](seal.png)

</Callout>

{name}`;

test.each([
  {
    where: 'the same browser',
    isOther: false,
    row: '| Eat <br />Plan:<br />**Mind**<br />Soak %%two days%% first.<br />- [x] Pack<br />- Go<br />![Seal](seal.png)<br />{name} | c |',
  },
  {
    where: 'another browser, without its notes',
    isOther: true,
    row: '| Eat <br />Plan:<br />**Mind**<br />Soak  first.<br />- [x] Pack<br />- Go<br />![Seal](seal.png)<br />{name} | c |',
  },
])('a page with a callout, copied in $where, arrives in a cell', async ({ isOther, row }) => {
  const pasted = await pasteAtWord(await copied(PLAN, isOther));

  expect(pasted.row()).toBe(row);
});

test.each([1, 12])(
  'a callout that holds only a table of %i rows leaves the cells beside it alone',
  async (count) => {
    const rows = Array.from({ length: count }, (_, row) => `| Salt ${row} | 2 |`);
    const table = ['| k | v |', '| - | - |', ...rows].join('\n');
    const { row } = await pasteAtWord(await copied(`<Callout>\n\n${table}\n\n</Callout>`));

    const words = rows.map((_, at) => `Salt ${at}<br />2`).join('<br />');
    expect(row()).toBe(`| Eat <br />k<br />v<br />${words} | c |`);
  },
);

test('a passage of a web page with a picture arrives whole', async () => {
  const clipboard = new DataTransfer();
  clipboard.setData(
    'text/html',
    '<h2>Beans</h2><p>Soak.</p><p><img src="/seal.png" alt="Seal"></p><p>Rinse.</p>',
  );
  clipboard.setData('text/plain', 'Beans\n\nSoak.\n\nRinse.');
  const { row } = await pasteAtWord(clipboard);

  expect(row()).toBe('| Eat <br />Beans<br />Soak.<br />![Seal](/seal.png)<br />Rinse. | c |');
});

test('a pasted picture is a step of its own for Undo, between the letters typed around it', async () => {
  const clipboard = await copied('![Seal](seal.png)');
  const { editor, row } = await openAtWord(new Y.Doc());
  editor.commands.insertContent('A');
  dispatchClipboardEvent(editor, 'paste', clipboard);
  editor.commands.insertContent('X');
  expect(row()).toBe('| Eat A![Seal](seal.png)X | c |');

  editor.commands.undo();
  expect(row()).toBe('| Eat A![Seal](seal.png) | c |');
  editor.commands.undo();
  expect(row()).toBe('| Eat A | c |');
});

test('a picture pasted over marked cells goes into each of them', async () => {
  const editor = await mountClipboardEditor(TABLE);
  const cellOf = (text: string) =>
    cellAround(editor.state.doc.resolve(textPosition(editor, text)))?.pos ?? 0;
  const { doc, tr } = editor.state;
  editor.view.dispatch(tr.setSelection(CellSelection.create(doc, cellOf('Eat'), cellOf('c'))));
  editor.view.focus();

  dispatchClipboardEvent(editor, 'paste', await copied('![Seal](seal.png)'));

  expect(markdown.serialize(editor.getJSON())).toContain(
    '| ![Seal](seal.png) | ![Seal](seal.png) |',
  );
});
