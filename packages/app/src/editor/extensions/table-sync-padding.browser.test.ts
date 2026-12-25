import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor, Extension, getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import {
  prosemirrorJSONToYXmlFragment,
  ySyncPlugin,
  yXmlFragmentToProseMirrorRootNode,
} from '@tiptap/y-tiptap';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { mountClipboardEditor } from '../clipboard/clipboard-editor.test-helper';
import { dispatchPaste } from '../clipboard/paste-event.test-helper';
import { mountAppEditor, pressEditorKey, textPosition } from '../editor-rig.test-helper';
import { sharedExtensions } from './shared';

const mdManager = new MarkdownManager({ extensions: coreExtensions });
const schema = getSchema(sharedExtensions);
const TABLE_MD = '| a | b |\n| - | - |\n| c | d |\n';
const PEER = 'test-peer';

const editors: Editor[] = [];
const docs: Y.Doc[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  for (const doc of docs.splice(0)) doc.destroy();
  document.body.replaceChildren();
});

function linkedDocs(): { server: Y.Doc; client: Y.Doc } {
  const server = new Y.Doc();
  const client = new Y.Doc();
  docs.push(server, client);
  prosemirrorJSONToYXmlFragment(
    schema,
    mdManager.parse(TABLE_MD),
    server.getXmlFragment('default'),
  );
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server), PEER);
  server.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== PEER) Y.applyUpdate(client, update, PEER);
  });
  client.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== PEER) Y.applyUpdate(server, update, PEER);
  });
  return { server, client };
}

function mountOn(client: Y.Doc): Editor {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: [
      ...sharedExtensions,
      Extension.create({
        name: 'testYSync',
        addProseMirrorPlugins: () => [ySyncPlugin(client.getXmlFragment('default'))],
      }),
    ],
  });
  editors.push(editor);
  return editor;
}

function rowCellCounts(doc: PmNode): number[] {
  const counts: number[] = [];
  doc.descendants((node) => {
    if (node.type.name !== 'tableRow') return true;
    counts.push(node.childCount);
    return false;
  });
  return counts;
}

function tableText(doc: PmNode): string[][] {
  const table = doc.children.find((node) => node.type.name === 'table');
  if (!table) throw new Error('The page has no table');
  return table.children.map((row) => row.children.map((cell) => cell.textContent));
}

function storedRows(server: Y.Doc): number[] {
  return rowCellCounts(yXmlFragmentToProseMirrorRootNode(server.getXmlFragment('default'), schema));
}

function lengthenBodyRowOnServer(server: Y.Doc): void {
  server.transact(() => {
    const table = server.getXmlFragment('default').get(0) as Y.XmlElement;
    const body = table.get(1) as Y.XmlElement;
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('e')]);
    const cell = new Y.XmlElement('tableCell');
    cell.insert(0, [paragraph]);
    body.insert(body.length, [cell]);
  });
}

function firstHeaderCellText(doc: PmNode): number {
  let position = -1;
  doc.descendants((node, pos) => {
    if (position >= 0) return false;
    if (node.type.name === 'tableHeader') position = pos + 2;
    return true;
  });
  if (position < 0) throw new Error('The table has no header cell');
  return position;
}

test('a row another writer lengthens is not padded out by an open editor', async () => {
  const { server, client } = linkedDocs();
  const editor = mountOn(client);
  await expect.poll(() => rowCellCounts(editor.state.doc)).toEqual([2, 2]);

  lengthenBodyRowOnServer(server);
  await expect.poll(() => rowCellCounts(editor.state.doc)[1]).toBe(3);

  expect(rowCellCounts(editor.state.doc)).toEqual([2, 3]);
  editor.view.dispatch(editor.state.tr.setMeta(PEER, 'flush'));
  expect(storedRows(server)).toEqual([2, 3]);
});

test('an edit inside a ragged table still squares it up', async () => {
  const { server, client } = linkedDocs();
  const editor = mountOn(client);
  await expect.poll(() => rowCellCounts(editor.state.doc)).toEqual([2, 2]);
  lengthenBodyRowOnServer(server);
  await expect.poll(() => rowCellCounts(editor.state.doc)).toEqual([2, 3]);

  editor.commands.insertContentAt(firstHeaderCellText(editor.state.doc), 'x');

  expect(rowCellCounts(editor.state.doc)).toEqual([3, 3]);
  expect(storedRows(server)).toEqual([3, 3]);
});

test('a row another writer lengthens stays as written while the pointer rests on the table', async () => {
  const { server, client } = linkedDocs();
  const editor = mountOn(client);
  await expect.poll(() => rowCellCounts(editor.state.doc)).toEqual([2, 2]);
  const cell = editor.view.dom.querySelector('td');
  if (!(cell instanceof HTMLElement)) throw new Error('The table has no body cell');
  await userEvent.hover(cell);
  await expect
    .poll(() => document.querySelector('.ok-drag-grip')?.getAttribute('aria-label') ?? '')
    .toMatch(/table/i);

  lengthenBodyRowOnServer(server);
  await expect.poll(() => rowCellCounts(editor.state.doc)[1]).toBe(3);

  expect(rowCellCounts(editor.state.doc)).toEqual([2, 3]);
  editor.view.dispatch(editor.state.tr.setMeta(PEER, 'flush'));
  expect(storedRows(server)).toEqual([2, 3]);
});

test.each([
  {
    short: 'two neighboring rows that stop early',
    markdown: '| Task | Owner | Status |\n| - | - | - |\n| Prep | Ada |\n| Draft |\n',
    cellsBefore: [3, 2, 1],
    rows: [
      ['Task', 'Owner', 'Status'],
      ['Preps', 'Ada', ''],
      ['Draft', '', ''],
    ],
  },
  {
    short: 'only its heading row shorter than another row',
    markdown: '| Task | Owner |\n| - | - |\n| Prep | Ada | Late |\n',
    cellsBefore: [2, 3],
    rows: [
      ['Task', 'Owner', ''],
      ['Preps', 'Ada', 'Late'],
    ],
  },
])(
  'typing in a table with $short leaves every value in its column',
  ({ markdown, cellsBefore, rows }) => {
    const editor = mountAppEditor(mdManager.parse(markdown));
    editors.push(editor);
    expect(rowCellCounts(editor.state.doc)).toEqual(cellsBefore);

    editor.commands.insertContentAt(textPosition(editor, 'Prep') + 'Prep'.length, 's');

    expect(tableText(editor.state.doc)).toEqual(rows);
  },
);

test.each([
  {
    selection: 'the whole paragraph above a table',
    from: 0,
    markdown: 'Intro\n\n| Task | Owner | Status |\n| - | - | - |\n| Prep | Ada | Late |\n',
    rows: [
      ['', 'ner', 'Status'],
      ['Prep', 'Ada', 'Late'],
    ],
  },
  {
    selection: 'the end of the paragraph above a table whose next row is short',
    from: 2,
    markdown:
      'Intro\n\n| Task | Owner | Status |\n| - | - | - |\n| Prep | Ada |\n| Plan | Dima | Early |\n',
    rows: [
      ['', '', 'Status'],
      ['Prep', 'Ada', ''],
      ['Plan', 'Dima', 'Early'],
    ],
  },
  {
    selection: 'the whole paragraph above a table whose heading row is short',
    from: 0,
    markdown: 'Intro\n\n| Task | Owner |\n| - | - |\n| Prep | Ada | Late |\n',
    rows: [
      ['', 'ner', ''],
      ['Prep', 'Ada', 'Late'],
    ],
  },
])(
  'deleting $selection and part of its headings leaves the other headings in their columns',
  ({ from, markdown, rows }) => {
    const editor = mountAppEditor(mdManager.parse(markdown));
    editors.push(editor);
    editor.commands.setTextSelection({
      from: textPosition(editor, 'Intro') + from,
      to: textPosition(editor, 'Owner') + 'Ow'.length,
    });

    pressEditorKey(editor, 'Delete');

    expect(tableText(editor.state.doc)).toEqual(rows);
  },
);

test('a pasted table keeps its values in their columns when it replaces headings of a table with a short row', async () => {
  const editor = await mountClipboardEditor(
    'Intro\n\n| Task | Owner | Status |\n| - | - | - |\n| Prep | Ada |\n',
  );
  expect(rowCellCounts(editor.state.doc)).toEqual([3, 2]);
  editor.commands.setTextSelection({
    from: textPosition(editor, 'Intro'),
    to: textPosition(editor, 'Owner') + 'Ow'.length,
  });

  dispatchPaste(
    editor,
    { 'text/plain': '| Day | Room | Host |\n| - | - | - |\n| Monday | Blue |\n| Friday |\n' },
    [],
  );

  expect(tableText(editor.state.doc)).toEqual([
    ['Day', 'Room', 'Host'],
    ['Monday', 'Blue', ''],
    ['Friday', '', ''],
  ]);
});

test('two blocks pasted over two headings of a complete table leave the next heading over its values', async () => {
  const editor = await mountClipboardEditor(
    '| Task | Owner | Status |\n| - | - | - |\n| Prep | Ada | Late |\n',
  );
  editor.commands.setTextSelection({
    from: textPosition(editor, 'Task'),
    to: textPosition(editor, 'Owner') + 'Owner'.length,
  });

  dispatchPaste(editor, { 'text/plain': 'first line\n\n- second line' }, []);

  expect(tableText(editor.state.doc)).toEqual([
    ['', 'first linesecond line', 'Status'],
    ['Prep', 'Ada', 'Late'],
  ]);
});
