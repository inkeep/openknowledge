import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor, getSchema } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { expect, onTestFinished, test } from 'vitest';
import { page as screen, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { withEmptyFileList } from '../../tests/browser/editor-files.test-helper';
import { createEditorClipboard } from './clipboard';
import { dispatchClipboardEvent } from './clipboard/clipboard-editor.test-helper';
import {
  joinQuickChangesIntoOneUndoStep,
  textPosition,
  untilLaidOut,
} from './editor-rig.test-helper';
import { chunkWrapperDecorationKey } from './extensions/chunk-wrapper-decoration';
import { sharedExtensions } from './extensions/shared';
import {
  buildSeededPatternDProvider,
  type SeededPatternDProvider,
} from './pattern-d-provider.test-helper';
import { buildPatternDConstructorOptions } from './TiptapEditor';

withEmptyFileList();

const markdown = new MarkdownManager({ extensions: sharedExtensions });
const FROM_THE_OTHER_WRITER = Symbol('from the other writer');

function relay(from: Y.Doc, to: Y.Doc): void {
  from.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== FROM_THE_OTHER_WRITER) Y.applyUpdate(to, update, FROM_THE_OTHER_WRITER);
  });
}

function mountIn(editor: Editor): Editor {
  const host = document.body.appendChild(document.createElement('div'));
  editor.mount(host);
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  return editor;
}

function openShippedEditor(page: SeededPatternDProvider): Editor {
  return mountIn(
    new Editor(
      buildPatternDConstructorOptions({
        provider: page.provider,
        clipboard: createEditorClipboard({}),
        ctorStart: 0,
      }),
    ),
  );
}

function openForTwoWriters(source: string): { writer: Editor; peer: Editor } {
  const page = buildSeededPatternDProvider('caret', (doc) => {
    const fragment = doc.getXmlFragment('default');
    prosemirrorJSONToYXmlFragment(getSchema(sharedExtensions), markdown.parse(source), fragment);
  });
  const shared = new Y.Doc();
  Y.applyUpdate(shared, Y.encodeStateAsUpdate(page.ydoc));
  onTestFinished(() => {
    page.cleanup();
    shared.destroy();
  });
  relay(page.ydoc, shared);
  relay(shared, page.ydoc);
  const peer = mountIn(
    new Editor({
      element: null,
      extensions: [...sharedExtensions, Collaboration.configure({ document: shared })],
    }),
  );
  const writer = openShippedEditor(page);
  writer.view.focus();
  expect(writer.view.hasFocus()).toBe(true);
  return { writer, peer };
}

function blocks(editor: Editor): string[] {
  return editor.state.doc.content.content.map((node) =>
    node.isTextblock ? node.textContent : node.type.name,
  );
}

function deleteBlock(editor: Editor, index: number): void {
  const { doc, tr } = editor.state;
  let start = 0;
  for (let i = 0; i < index; i++) start += doc.child(i).nodeSize;
  editor.view.dispatch(tr.delete(start, start + doc.child(index).nodeSize));
}

const STOCK =
  'Stock\n\n| Item | Packs | Zone |\n| --- | --- | --- |\n| Moss | 25 | East |\n| Pine | 19 | West |\n';

function selectCells(editor: Editor, from: string, to: string) {
  const cell = (text: string) => editor.state.doc.resolve(textPosition(editor, text)).before(-1);
  editor.commands.setCellSelection({ anchorCell: cell(from), headCell: cell(to) });
}

async function openStockTable(source = STOCK) {
  const editors = openForTwoWriters(source);
  await expect.poll(() => editors.writer.isInitialized).toBe(true);
  return editors;
}

function copyCells(editor: Editor, from: string, to: string) {
  selectCells(editor, from, to);
  const data = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', data);
  return data;
}

test('a paste still replaces the selected cells after a peer types above the table', async () => {
  const { writer, peer } = await openStockTable();
  const data = new DataTransfer();
  selectCells(writer, 'Moss', '25');
  dispatchClipboardEvent(writer, 'cut', data);
  selectCells(writer, 'Pine', '19');
  peer.commands.insertContentAt(1, 'New ');
  dispatchClipboardEvent(writer, 'paste', data);

  expect(markdown.serialize(peer.getJSON())).toBe(
    'New Stock\n\n| Item | Packs | Zone |\n| --- | --- | --- |\n|  |  | East |\n| Moss | 25 | West |\n',
  );
});

test.each(['Cut', 'Backspace', 'Delete'])(
  'what was in two cells goes back into them when one pastes right after %s',
  async (action) => {
    const { writer, peer } = await openStockTable();
    selectCells(writer, 'Moss', '25');
    const data = new DataTransfer();
    dispatchClipboardEvent(writer, action === 'Cut' ? 'cut' : 'copy', data);
    if (action !== 'Cut') await userEvent.keyboard(`{${action}}`);

    dispatchClipboardEvent(writer, 'paste', data);
    expect(markdown.serialize(peer.getJSON())).toBe(STOCK);
  },
);

test('what a colleague types into a cell one has just cleared stays when one types on', async () => {
  const { writer, peer } = await openStockTable();
  selectCells(writer, 'Moss', '25');
  await userEvent.keyboard('{Delete}');
  peer.commands.insertContentAt(textPosition(peer, 'East') - 4, 'Fern');

  await userEvent.keyboard('x');
  expect(markdown.serialize(peer.getJSON())).toBe(STOCK.replace('Moss | 25', 'x | Fern'));
});

test('typing after a diagonal cut starts in the top left cell', async () => {
  const { writer, peer } = await openStockTable();
  selectCells(writer, 'Pine', '25');
  dispatchClipboardEvent(writer, 'cut', new DataTransfer());

  await userEvent.keyboard('x');
  expect(markdown.serialize(peer.getJSON())).toBe(
    STOCK.replace('Moss | 25', 'x | ').replace('Pine | 19', ' | '),
  );
});

test('clearing two already empty cells starts typing in the first one', async () => {
  const { writer, peer } = openForTwoWriters(STOCK.replace('Moss | 25', ' | '));
  await expect.poll(() => writer.isInitialized).toBe(true);
  writer.chain().setTextSelection(textPosition(writer, 'Zone')).goToNextCell().run();

  await userEvent.keyboard('{Shift>}{ArrowRight}{/Shift}{Backspace}x');
  const cells = peer.view.dom.querySelectorAll('td');
  expect(Array.from(cells, (cell) => cell.textContent)).toEqual([
    'x',
    '',
    'East',
    'Pine',
    '19',
    'West',
  ]);
});

test('Undo and Redo keep a paste on the same cells', async () => {
  const { writer, peer } = await openStockTable();
  const data = copyCells(writer, 'Moss', '25');
  selectCells(writer, 'Pine', '19');
  const pasted = STOCK.replace('Pine | 19', 'Moss | 25');
  const selected = () =>
    Array.from(writer.view.dom.querySelectorAll('tr'), (row) =>
      Array.from(row.querySelectorAll('.selectedCell'), (cell) => cell.textContent),
    );
  dispatchClipboardEvent(writer, 'paste', data);
  for (let i = 0; i < 2; i++) {
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(markdown.serialize(peer.getJSON())).toBe(STOCK);
    expect(selected()).toEqual([[], [], ['Pine', '19']]);
    await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
    expect(markdown.serialize(peer.getJSON())).toBe(pasted);
    expect(selected()).toEqual([[], [], ['Moss', '25']]);
  }
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  dispatchClipboardEvent(writer, 'paste', data);
  expect(markdown.serialize(peer.getJSON())).toBe(pasted);
});

test('undoing a second paste keeps the same two cells ready for another paste', async () => {
  const { writer, peer } = await openStockTable();
  const first = copyCells(writer, 'Moss', '25');
  const second = copyCells(writer, '25', 'East');
  selectCells(writer, 'Pine', '19');
  dispatchClipboardEvent(writer, 'paste', first);
  dispatchClipboardEvent(writer, 'paste', second);
  const replaced = STOCK.replace('Pine | 19', '25 | East');
  expect(markdown.serialize(peer.getJSON())).toBe(replaced);
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(markdown.serialize(peer.getJSON())).toContain('| Moss | 25 | West |');

  dispatchClipboardEvent(writer, 'paste', second);
  expect(markdown.serialize(peer.getJSON())).toBe(replaced);
});

test('Undo of a paste into more cells than were selected keeps all of them for the next one', async () => {
  const { writer, peer } = await openStockTable();
  const row = copyCells(writer, 'Moss', 'East');
  const value = copyCells(writer, '25', '25');
  selectCells(writer, 'Pine', '19');
  dispatchClipboardEvent(writer, 'paste', row);
  dispatchClipboardEvent(writer, 'paste', value);
  const filled = STOCK.replace('Pine | 19 | West', '25 | 25 | 25');
  expect(markdown.serialize(peer.getJSON())).toBe(filled);
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(markdown.serialize(peer.getJSON())).toContain('East |\n| Moss | 25 | East |');

  dispatchClipboardEvent(writer, 'paste', value);
  expect(markdown.serialize(peer.getJSON())).toBe(filled);
});

const undoKeys = '{ControlOrMeta>}z{/ControlOrMeta}';
const redoKeys = '{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}';

test.each([
  ['Redo of a paste', 1, `${undoKeys}${redoKeys}`, 'Moss | 25x'],
  ['Undo of a second paste', 2, undoKeys, 'Moss | 25x'],
  ['Redo of a second paste', 2, `${undoKeys}${redoKeys}`, '25 | Eastx'],
])('%s at a cursor brings a cursor back and no selected cells', async (_, pastes, keys, row) => {
  const { writer, peer } = await openStockTable();
  const copies = [copyCells(writer, 'Moss', '25'), copyCells(writer, '25', 'East')];
  writer.commands.setTextSelection(textPosition(writer, 'Pine'));
  for (const data of copies.slice(0, pastes)) dispatchClipboardEvent(writer, 'paste', data);
  await userEvent.keyboard(`${keys}x`);
  expect(markdown.serialize(peer.getJSON())).toBe(STOCK.replace('Pine | 19', row));
});

test('a whole table selected from its end keeps that direction as a peer types', async () => {
  const { writer, peer } = await openStockTable();
  selectCells(writer, 'West', 'Item');
  peer.commands.insertContentAt(1, 'New ');

  await userEvent.keyboard('{Enter}x');
  expect(markdown.serialize(peer.getJSON())).toBe(`New ${STOCK.replace('Moss', 'Mossx')}`);
});

test.each(['West', 'East'])(
  'typing goes below the whole selected table as a peer adds a row below %s',
  async (zone) => {
    const { writer, peer } = await openStockTable();
    selectCells(writer, 'Item', 'West');
    peer.chain().setTextSelection(textPosition(peer, zone)).addRowAfter().run();

    await userEvent.keyboard('Sum');
    const withRow = STOCK.replace(`${zone} |\n`, `${zone} |\n|  |  |  |\n`);
    expect(markdown.serialize(peer.getJSON())).toBe(`${withRow}\nSum\n`);
  },
);

test('a paste spares a row another writer added between selected cells', async () => {
  const { writer, peer } = await openStockTable();
  const data = copyCells(writer, 'Item', 'Packs');
  selectCells(writer, 'Moss', '19');
  peer
    .chain()
    .setTextSelection(textPosition(peer, 'East'))
    .addRowAfter()
    .goToNextCell()
    .insertContent('Fern')
    .run();

  dispatchClipboardEvent(writer, 'paste', data);
  expect(markdown.serialize(peer.getJSON())).toContain(
    '| Item | Packs | East |\n| Fern |  |  |\n| Pine | 19 | West |\n',
  );
});

test.each([
  {
    from: 'Moss',
    to: '19',
    change: 'added',
    rows: 'xMoss | 25 | East |\n| Fern |  |  |\n| Pine | 19',
  },
  {
    from: '19',
    to: 'Moss',
    change: 'added',
    rows: 'xMoss | 25 | East |\n| Fern |  |  |\n| Pine | 19',
  },
  {
    from: 'Item',
    to: '19',
    change: 'removed',
    rows: 'xItem | Packs | Zone |\n| --- | --- | --- |\n| Pine | 19',
  },
])(
  'the next keys clear no cell marked from $from to $to once another writer has $change a row between them',
  async ({ from, to, change, rows }) => {
    const { writer, peer } = await openStockTable();
    selectCells(writer, from, to);
    const between = peer.chain().setTextSelection(textPosition(peer, 'East'));
    if (change === 'added') between.addRowAfter().goToNextCell().insertContent('Fern').run();
    else between.deleteRow().run();

    await userEvent.keyboard('{Backspace}x');
    expect(markdown.serialize(peer.getJSON())).toContain(`| ${rows} | West |\n`);
  },
);

test('cells marked across a short row stay marked when another writer edits the table', async () => {
  const { writer, peer } = await openStockTable(STOCK.replace('25 | East |', '25 |'));
  selectCells(writer, 'Moss', 'West');
  peer.commands.insertContentAt(textPosition(peer, 'Item'), 'New ');

  await userEvent.keyboard('{Backspace}');
  expect(markdown.serialize(peer.getJSON())).toBe(
    'Stock\n\n| New Item | Packs | Zone |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |\n',
  );
});

test('deleting the first selected row leaves no value highlighted in the next one', async () => {
  const { writer, peer } = await openStockTable();
  selectCells(writer, 'Moss', '19');
  peer.chain().setTextSelection(textPosition(peer, 'Moss')).deleteRow().run();

  await userEvent.keyboard('x');
  expect(markdown.serialize(peer.getJSON())).toContain('| Pine | 19x | West |');
});

test('pasting after a peer deletes the selected row leaves the next row intact', async () => {
  const { writer, peer } = await openStockTable();
  const data = copyCells(writer, 'Item', 'Packs');
  selectCells(writer, 'Moss', '25');
  peer.chain().setTextSelection(textPosition(peer, 'Moss')).deleteRow().run();

  dispatchClipboardEvent(writer, 'paste', data);
  const saved = markdown.serialize(peer.getJSON());
  expect(saved).toContain('| --- | --- | --- |\n| Pine | 19 | West |\n\n');
  expect(saved.split('\n\n').at(-1)).toContain('| Item | Packs |');
});

const WORDS = 'Alpha\n\nBravo\n\nDelta\n\nSouth\n';

test.each([
  { key: 'Home', extend: false, input: 'K', line: 'KDelta' },
  { key: 'Shift+Home', extend: true, input: '{Delete}', line: '' },
])(
  'a peer edit between $key and selectionchange preserves the next key’s target',
  async ({ extend, input, line }) => {
    const { writer, peer } = openForTwoWriters(WORDS);
    const start = textPosition(writer, 'Delta');
    const end = start + 'Delta'.length;
    writer.commands.setTextSelection(end);
    const anchor = writer.view.domAtPos(extend ? end : start);
    const head = writer.view.domAtPos(start);
    document.getSelection()?.setBaseAndExtent(anchor.node, anchor.offset, head.node, head.offset);
    expect(writer.state.selection.head).toBe(end);

    deleteBlock(peer, 0);
    expect(writer.state.selection.$head.parentOffset).toBe(0);
    expect(writer.state.selection.$anchor.parentOffset).toBe(extend ? 'Delta'.length : 0);
    await userEvent.keyboard(input);

    expect(blocks(writer)).toEqual(['Bravo', line, 'South']);
    expect(blocks(peer)).toEqual(blocks(writer));
  },
);

test('the redraw after a peer adds a paragraph keeps a newly selected line', async () => {
  const { writer, peer } = openForTwoWriters(WORDS);
  writer.commands.setTextSelection(textPosition(writer, 'Delta') + 'Delta'.length);
  peer.commands.insertContentAt(0, '<p>North</p>');
  const start = textPosition(writer, 'Delta');
  const { node, offset } = writer.view.domAtPos(start);
  document.getSelection()?.extend(node, offset);
  expect(document.getSelection()?.toString()).toBe('Delta');

  writer.view.dispatch(writer.state.tr.setMeta(chunkWrapperDecorationKey, { releaseFresh: true }));
  expect(document.getSelection()?.toString()).toBe('Delta');
  await userEvent.keyboard('{Delete}');
  expect(blocks(peer)).toEqual(['North', 'Alpha', 'Bravo', '', 'South']);
});

test('a peer edit does not pick up the temporary selection of a composition', () => {
  const { writer, peer } = openForTwoWriters(WORDS);
  const start = textPosition(writer, 'Delta');
  writer.commands.setTextSelection(start + 'Delta'.length);
  writer.view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  expect(writer.view.composing).toBe(true);
  const { node, offset } = writer.view.domAtPos(start);
  document.getSelection()?.extend(node, offset);
  expect(document.getSelection()?.toString()).toBe('Delta');

  deleteBlock(peer, 0);
  expect(blocks(writer)).toEqual(['Bravo', 'Delta', 'South']);
  expect(writer.state.selection.empty).toBe(true);
  expect(writer.state.selection.$head.parentOffset).toBe('Delta'.length);
});

test.each<{
  name: string;
  page: string;
  caretAfter: string;
  peerEdit: (peer: Editor) => void;
  leaves: string[];
}>([
  {
    name: 'someone else deletes the paragraph the caret is in: at the start of the next one',
    page: WORDS,
    caretAfter: 'Br',
    peerEdit: (peer) => deleteBlock(peer, 1),
    leaves: ['Alpha', 'KDelta', 'South'],
  },
  {
    name: 'someone else deletes the paragraph above: where the caret was',
    page: WORDS,
    caretAfter: 'De',
    peerEdit: (peer) => deleteBlock(peer, 1),
    leaves: ['Alpha', 'DeKlta', 'South'],
  },
  {
    name: 'someone else joins the paragraph to the one above: at the start of the next one',
    page: WORDS,
    caretAfter: 'Br',
    peerEdit: (peer) => {
      peer.commands.setTextSelection(textPosition(peer, 'Bravo'));
      expect(peer.commands.joinBackward()).toBe(true);
    },
    leaves: ['AlphaBravo', 'KDelta', 'South'],
  },
  {
    name: 'someone else deletes the only words, above a divider: above the divider',
    page: 'a\n\n---\n',
    caretAfter: 'a',
    peerEdit: (peer) => deleteBlock(peer, 0),
    leaves: ['K', 'thematicBreak'],
  },
  {
    name: 'someone else deletes the only words, below a divider: below the divider',
    page: '---\n\na\n',
    caretAfter: 'a',
    peerEdit: (peer) => deleteBlock(peer, 1),
    leaves: ['thematicBreak', 'K'],
  },
])('where the next letter goes when $name', async ({ page, caretAfter, peerEdit, leaves }) => {
  const { writer, peer } = openForTwoWriters(page);
  writer.commands.setTextSelection(textPosition(writer, caretAfter) + caretAfter.length);

  peerEdit(peer);
  await userEvent.keyboard('K');

  expect(blocks(writer)).toEqual(leaves);
  expect(blocks(peer)).toEqual(leaves);
});

test.each<[string, (peer: Editor) => unknown, string[]]>([
  ['Enter', () => userEvent.keyboard('{Enter}'), ['', 'KAlpha', 'Bravo', 'Delta', 'South']],
  [
    'someone else adds a paragraph above',
    (peer) => peer.commands.insertContentAt(0, '<p>North</p>'),
    ['North', 'KAlpha', 'Bravo', 'Delta', 'South'],
  ],
])('the next letter stays with the first word of the page after %s', async (_, edit, leaves) => {
  const { writer, peer } = openForTwoWriters(WORDS);
  expect(writer.state.selection.from).toBe(textPosition(writer, 'Alpha'));

  await edit(peer);
  await userEvent.keyboard('K');

  expect(blocks(writer)).toEqual(leaves);
  expect(blocks(peer)).toEqual(leaves);
});

function paste(editor: Editor, html: string): void {
  const data = new DataTransfer();
  data.setData('text/html', html);
  data.setData('text/plain', 'Cedar\n\nBirch');
  dispatchClipboardEvent(editor, 'paste', data);
}

test.each<{
  name: string;
  edit: (writer: Editor) => Promise<void> | void;
  added: string[];
  caretIn: string;
}>([
  { name: 'Enter', edit: () => userEvent.keyboard('{Enter}'), added: [''], caretIn: '' },
  {
    name: 'a new line of text',
    edit: () => userEvent.keyboard('{Enter}Z'),
    added: ['Z'],
    caretIn: 'Z',
  },
  {
    name: 'pasted paragraphs of which the last is open',
    edit: (writer) => paste(writer, '<p data-pm-slice="0 1 []">Cedar</p><p>Birch</p>'),
    added: ['Cedar', 'Birch'],
    caretIn: 'Birch',
  },
  {
    name: 'pasted whole paragraphs',
    edit: (writer) => paste(writer, '<p>Cedar</p><p>Birch</p>'),
    added: ['Cedar', 'Birch'],
    caretIn: 'Birch',
  },
])(
  'after Undo takes back $name, the next letter goes where the edit was made',
  async ({ edit, added, caretIn }) => {
    const { writer, peer } = openForTwoWriters(WORDS);
    joinQuickChangesIntoOneUndoStep(writer);
    writer.commands.setTextSelection(textPosition(writer, 'Alpha') + 'Alpha'.length);
    await edit(writer);
    expect(blocks(writer)).toEqual(['Alpha', ...added, 'Bravo', 'Delta', 'South']);
    expect(writer.state.selection.$head.parent.textContent).toBe(caretIn);

    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    expect(blocks(writer)).toEqual(['Alpha', 'Bravo', 'Delta', 'South']);
    await userEvent.keyboard('K');

    expect(blocks(writer)).toEqual(['AlphaK', 'Bravo', 'Delta', 'South']);
    expect(blocks(peer)).toEqual(['AlphaK', 'Bravo', 'Delta', 'South']);
  },
);

async function settledBlockBoxes(editor: Editor) {
  const elements = [...editor.view.dom.children];
  await expect.poll(() => elements.flatMap((element) => element.getAnimations()).length).toBe(0);
  return elements.map((element) => {
    const { top, height } = element.getBoundingClientRect();
    return { text: element.textContent, top, height };
  });
}

test('placing the caret in a block moves and resizes no block', async () => {
  const { writer } = openForTwoWriters(
    '# Index\n\n- first\n- usage\n\n## Below\n\n> A quoted line\n\nClosing\n',
  );
  await untilLaidOut(writer);
  const boxes = await settledBlockBoxes(writer);
  expect(boxes.map(({ text }) => text)).toEqual([
    'Index',
    'firstusage',
    'Below',
    'A quoted line',
    'Closing',
  ]);

  for (const text of ['usage', 'A quoted line', 'Closing', 'Index']) {
    await userEvent.click(screen.elementLocator(writer.view.dom).getByText(text, { exact: true }));
    expect(writer.state.selection.$head.parent.textContent).toBe(text);
    expect(await settledBlockBoxes(writer), `with the caret in "${text}"`).toEqual(boxes);
  }
});

test('Undo restores a heading prefix and keeps quick paragraphs and a peer edit', async () => {
  const { writer, peer } = openForTwoWriters('Index\n');
  joinQuickChangesIntoOneUndoStep(writer);
  writer.commands.setTextSelection(6);
  await userEvent.keyboard('{Enter}North{Enter}South{Enter}# ');
  expect(writer.isActive('heading', { level: 1 })).toBe(true);
  peer.commands.insertContentAt(6, '!');
  const formatted = writer.state.doc;

  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(blocks(writer)).toEqual(['Index!', 'North', 'South', '# ']);
  expect(blocks(peer)).toEqual(blocks(writer));

  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
  expect(writer.state.doc.eq(formatted)).toBe(true);

  await userEvent.keyboard('{ControlOrMeta>}zz{/ControlOrMeta}');
  expect(blocks(writer)).toEqual(['Index!']);
});

test('Redo restores the first edit on a new page for both writers', async () => {
  const { writer, peer } = openForTwoWriters('');
  joinQuickChangesIntoOneUndoStep(writer);
  await userEvent.keyboard('Pears ripen in August.');
  expect(blocks(peer)).toEqual(['Pears ripen in August.']);

  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(blocks(writer)).toEqual(['']);
  expect(blocks(peer)).toEqual(['']);

  await userEvent.keyboard('{ControlOrMeta>}{Shift>}Z{/Shift}{/ControlOrMeta}');
  expect(blocks(writer)).toEqual(['Pears ripen in August.']);
  expect(blocks(peer)).toEqual(blocks(writer));
});
