import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { type AnyConfig, Editor, getExtensionField, getSchemaTypeByName } from '@tiptap/core';
import { Transform } from '@tiptap/pm/transform';
import {
  initProseMirrorDoc,
  updateYFragment,
  yXmlFragmentToProseMirrorRootNode,
} from '@tiptap/y-tiptap';
import { assert, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { applyDiskContentToDoc, FILE_WATCHER_ORIGIN } from './disk-content-intake.ts';
import { mdManager, schema } from './md-manager.ts';
import { getMetrics } from './metrics.ts';
import { isFragmentSettledForPublication, setupServerObservers } from './server-observers.ts';
import { stageFileContentInto } from './staged-file-content.ts';

function shortcut(editor: Editor, name: string, key: string) {
  const extension = editor.extensionManager.extensions.find((item) => item.name === name);
  assert.isDefined(extension);
  const bindings = getExtensionField<AnyConfig['addKeyboardShortcuts']>(
    extension,
    'addKeyboardShortcuts',
    {
      editor,
      name,
      options: extension.options,
      storage: extension.storage,
      type: getSchemaTypeByName(name, editor.schema),
    },
  );
  assert.isDefined(bindings);
  return bindings()[key]({ editor });
}

function openPage(
  source: string,
  captureTimeout = 0,
  fragmentSource = source,
  applyLossInjector?: (ytext: Y.Text) => void,
) {
  const server = new Y.Doc();
  onTestFinished(() => server.destroy());
  const ytext = server.getText('source');
  stageFileContentInto(server, fragmentSource);
  if (source !== fragmentSource) {
    ytext.delete(0, ytext.length);
    ytext.insert(0, source);
  }
  onTestFinished(
    setupServerObservers({
      doc: server,
      xmlFragment: server.getXmlFragment('default'),
      ytext,
      mdManager,
      schema,
      __testApplyLossInjector: applyLossInjector,
    }),
  );
  const writer = new Y.Doc();
  onTestFinished(() => writer.destroy());
  const fragment = writer.getXmlFragment('default');
  Y.applyUpdate(writer, Y.encodeStateAsUpdate(server));
  const { doc, meta } = initProseMirrorDoc(fragment, schema);
  expect(writer.getText('source').toString()).toBe(source);
  const editor = new Editor({ element: null, extensions: sharedExtensions, content: doc.toJSON() });
  onTestFinished(() => editor.destroy());
  const origin = { from: 'visual editor' };
  const history = new Y.UndoManager(fragment, {
    trackedOrigins: new Set([origin]),
    captureTimeout,
  });
  onTestFinished(() => history.destroy());
  function sync() {
    writer.transact(() => updateYFragment(writer, fragment, editor.state.doc, meta), origin);
    const update = Y.encodeStateAsUpdate(writer, Y.encodeStateVector(server));
    Y.applyUpdate(server, update, { source: 'connection' });
    expect(
      yXmlFragmentToProseMirrorRootNode(server.getXmlFragment('default'), editor.schema).eq(
        editor.state.doc,
      ),
    ).toBe(true);
    Y.applyUpdate(writer, Y.encodeStateAsUpdate(server, Y.encodeStateVector(writer)));
    expect(writer.getText('source').toString()).toBe(ytext.toString());
    return update;
  }
  function selectBlank() {
    editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + 1);
    expect(editor.state.selection.empty).toBe(true);
    expect(editor.state.selection.$from.depth).toBe(1);
    expect(editor.state.selection.$from.parent.type.name).toBe('paragraph');
    expect(editor.state.selection.$from.parent.content.size).toBe(0);
  }
  function step(change: () => unknown) {
    expect(change()).not.toBeNull();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(writer, Y.encodeStateVector(server)), {
      source: 'connection',
    });
    Y.applyUpdate(writer, Y.encodeStateAsUpdate(server, Y.encodeStateVector(writer)));
    return yXmlFragmentToProseMirrorRootNode(server.getXmlFragment('default'), schema);
  }
  function editSource(change: (source: Y.Text) => void) {
    step(() => writer.transact(() => change(writer.getText('source'))));
  }
  function editPage(change: (page: Transform) => void) {
    const current = initProseMirrorDoc(fragment, schema);
    const next = new Transform(current.doc);
    change(next);
    const saved = step(() =>
      writer.transact(() => updateYFragment(writer, fragment, next.doc, current.meta), origin),
    );
    expect(saved.eq(next.doc)).toBe(true);
  }
  function removeBlanks() {
    editPage((next) => {
      const blanks: number[] = [];
      next.doc.forEach((block, pos) => {
        if (block.type.name === 'paragraph' && block.content.size === 0) blanks.push(pos);
      });
      expect(blanks).toHaveLength(2);
      for (const pos of blanks.toReversed()) next.delete(pos, pos + 2);
    });
  }
  function refreshFromFile(content: string) {
    server.transact(() => applyDiskContentToDoc(server, content), FILE_WATCHER_ORIGIN);
    Y.applyUpdate(writer, Y.encodeStateAsUpdate(server, Y.encodeStateVector(writer)));
  }
  function touchFirstList() {
    const list = fragment.get(0);
    assert.instanceOf(list, Y.XmlElement);
    const marker = list.getAttribute('bulletMarker');
    assert.isDefined(marker);
    writer.transact(() => list.setAttribute('bulletMarker', marker), origin);
    Y.applyUpdate(server, Y.encodeStateAsUpdate(writer, Y.encodeStateVector(server)), {
      source: 'connection',
    });
    Y.applyUpdate(writer, Y.encodeStateAsUpdate(server, Y.encodeStateVector(writer)));
  }
  return {
    server,
    editor,
    ytext,
    sync,
    selectBlank,
    touchFirstList,
    editSource,
    editPage,
    removeBlanks,
    refreshFromFile,
    stopCapturing: () => history.stopCapturing(),
    undo: () => step(() => history.undo()),
    redo: () => step(() => history.redo()),
  };
}

function typeAtTheEnd(page: Transform) {
  page.insert(page.doc.content.size - 1, schema.text('!'));
}

function replaceWord(page: Transform, word: string, by: string) {
  page.doc.descendants(({ text }, pos) => {
    if (text === word) page.replaceWith(pos, pos + word.length, by ? schema.text(by) : []);
  });
}

function deleteNote(page: Transform) {
  replaceWord(page, 'Note', '');
}

function deleteEmptyLine(page: Transform) {
  const { nodeSize } = page.doc.child(0);
  expect(page.doc.child(1).childCount).toBe(0);
  page.delete(nodeSize, nodeSize + 2);
}

test('Backspace between different bullet markers saves just the paragraph removal', () => {
  const { server, editor, ytext, sync, selectBlank } = openPage('- Fern\n\n\n* Gold\n');
  selectBlank();
  expect(shortcut(editor, 'listBoundaryMerge', 'Backspace')).toBe(true);
  expect(editor.state.doc.childCount).toBe(2);
  expect(editor.state.selection.$from.parent.textContent).toBe('Fern');
  const deletion = sync();
  expect.soft(ytext.toString()).toBe('- Fern\n\n* Gold\n');

  Y.applyUpdate(server, deletion, { source: 'connection' });
  expect.soft(ytext.toString()).toBe('- Fern\n\n* Gold\n');
  editor.view.dispatch(editor.state.tr.insertText('!'));
  sync();
  expect.soft(ytext.toString()).toBe('- Fern!\n\n* Gold\n');
});

const untouched = '\n\nKeep\\\nthis\n\n- One\n\n\n- Two\n\nEnd\n\n';

test('Backspace removes one of two blank paragraphs between lists', () => {
  const { editor, ytext, sync, selectBlank } = openPage(`* Red\n\n\n\n+ Blue${untouched}`);
  selectBlank();
  expect(shortcut(editor, 'listBoundaryMerge', 'Backspace')).toBe(true);
  expect(editor.state.doc.child(1).type.name).toBe('paragraph');
  expect(editor.state.doc.child(2).textContent).toBe('Blue');
  sync();
  expect(ytext.toString()).toBe(`* Red\n\n\n+ Blue${untouched}`);
});

test('Backspace between prose paragraphs saves the smaller gap', () => {
  const { editor, ytext, sync, selectBlank } = openPage('Above\n\n\nBelow\n');
  selectBlank();
  expect(shortcut(editor, 'keymap', 'Backspace')).toBe(true);
  expect(editor.state.doc.childCount).toBe(2);
  sync();
  expect(ytext.toString()).toBe('Above\n\nBelow\n');
});

test('Backspace removes a paragraph lifted between matching bullet markers', () => {
  const { editor, ytext, sync } = openPage('- Red\n- Blue\n');
  editor.commands.setTextSelection(editor.state.selection.$from.end());
  expect(shortcut(editor, 'listItem', 'Enter')).toBe(true);
  expect(editor.state.doc.child(0).childCount).toBe(3);
  sync();
  expect(shortcut(editor, 'listItem', 'Enter') || shortcut(editor, 'keymap', 'Enter')).toBe(true);
  sync();
  expect(ytext.toString()).toBe('- Red\n\n\n- Blue\n');
  expect(editor.state.selection.$from.depth).toBe(1);
  expect(shortcut(editor, 'listBoundaryMerge', 'Backspace')).toBe(true);
  sync();
  expect(editor.state.doc.childCount).toBe(2);
  expect(ytext.toString()).toBe('- Red\n\n- Blue\n');
});

function openListInTwoParts(bullet: string) {
  const page = openPage(`${bullet} Red\n${bullet} Blue\n\nNote\n\n${bullet} Green\n\nEnd\n`);
  page.editPage(deleteNote);
  expect(page.ytext.toString()).toBe(`${bullet} Red\n${bullet} Blue\n\n\n${bullet} Green\n\nEnd\n`);
  return page;
}

test.each(
  ['-', '*'].flatMap((bullet) =>
    ['typed', 'saved to the file'].flatMap((how) =>
      [
        ['a blank line inside one part', '\n\n', '\n\n\n'],
        ['a smaller gap', '\n', '\n\n'],
        ['no gap', '\n', '\n'],
      ].map((spacing) => [bullet, how, ...spacing]),
    ),
  ),
)('between %s bullets, Markdown %s with %s keeps it after the next word on the page', (...row) => {
  const [bullet, how, _, inside, between] = row;
  const page = openListInTwoParts(bullet);
  const markdown = `${bullet} Red${inside}${bullet} Blue${between}${bullet} Green\n\nThe end\n`;
  if (how === 'typed') {
    page.editSource((text) => {
      text.delete(0, text.length);
      text.insert(0, markdown);
    });
  } else {
    page.refreshFromFile(markdown);
  }
  page.editPage(typeAtTheEnd);
  expect(page.ytext.toString()).toBe(markdown.replace('end', 'end!'));
});

test('a gap closed in Markdown is closed on the page at once, and a word typed there arrives', () => {
  const page = openListInTwoParts('-');
  page.editSource((text) => text.delete(text.toString().indexOf('\n\n- Green'), 2));

  const parts: string[] = [];
  page.server.getXmlFragment('default').forEach((block) => {
    if (block instanceof Y.XmlElement) parts.push(block.nodeName);
  });
  expect(parts).toEqual(['list', 'paragraph']);
  page.editSource((text) => text.insert(text.toString().indexOf('End'), 'The '));
  page.editPage((next) => replaceWord(next, 'Green', 'Dark green'));
  expect(page.ytext.toString()).toBe('- Red\n- Blue\n- Dark green\n\nThe End\n');
});

test('a list made right behind another one leaves the lines above as somebody spelled them', () => {
  const source = `Begin\n\n${'- About ~20 days\n'.repeat(40)}\nThen\n\n- Red\n`;
  const page = openPage(source);
  page.editPage((next) => {
    const { list, listItem, paragraph } = schema.nodes;
    const bullet = listItem.create(null, paragraph.create(null, schema.text('Blue')));
    next.insert(next.doc.content.size, list.create(null, bullet));
  });
  expect(page.ytext.toString()).toBe(`${source}\n- Blue\n`);
});

test('steps in a list item keep their uneven gaps from the Markdown after the next word on the page', () => {
  const page = openPage('- Colors\n  - Red\n  - Blue\n  - Pink\n\n  Note\n\n  - Green\n\nEnd\n');
  page.editPage(deleteNote);
  page.editSource((text) => text.insert(text.toString().indexOf('  - Blue'), '\n'));
  const markdown = page.ytext.toString();
  page.editPage(typeAtTheEnd);
  expect(page.ytext.toString()).toBe(markdown.replace('End', 'End!'));
});

test.each([
  ['a list in two groups', '* Milk\n* Bread\n\n* Soap\n* Towels\n'],
  ['a table with a short row', '| Item | Shop |\n| --- | --- |\n| Lamp |\n'],
])(
  'below a list with a gap, %s written in Markdown stays as written and an agent can go on',
  (...row) => {
    const [_, written] = row;
    const page = openListInTwoParts('-');
    page.editSource((text) => text.insert(text.length, `\n${written}`));
    const markdown = page.ytext.toString();
    expect(isFragmentSettledForPublication(page.server)).toBe(true);
    page.editPage((next) => replaceWord(next, 'End', 'The end'));
    expect(page.ytext.toString()).toBe(markdown.replace('End', 'The end'));
  },
);

test.each([
  [
    'a Windows file',
    'Begin\n\n- Red\n\n- Blue\n  goes on\n\nAbout ~20 colors\n'.replaceAll('\n', '\r\n'),
  ],
  [
    'a file with its own spelling in them',
    'Begin\n\n- Red\n\n- About ~5 blue\n\nAbout ~20 colors\n',
  ],
])('a word typed above two lists that touch leaves the rest of %s as written', (_, source) => {
  const page = openPage(source);
  page.editPage((next) => {
    const [begin, list] = next.doc.children;
    next.split(begin.nodeSize + 1 + list.child(0).nodeSize);
  });
  page.editPage((next) => replaceWord(next, 'Begin', 'The beginning'));
  expect(page.ytext.toString()).toBe(source.replace('Begin', 'The beginning'));
});

test('a gap closed on the page closes in Markdown that someone has changed', () => {
  const page = openListInTwoParts('-');
  page.editSource((text) => text.insert(text.length - 1, '!'));
  page.editPage(deleteEmptyLine);
  expect(page.ytext.toString()).toBe('- Red\n- Blue\n\n- Green\n\nEnd!\n');
});

test('Filling a blank paragraph preserves source-only spacing in a loose list', () => {
  const { editor, ytext, sync, selectBlank } = openPage(
    `- Red\n\n\n* Blue\n\nOther\n\n- Left\n- \n- Right${untouched}`,
  );
  selectBlank();
  editor.view.dispatch(editor.state.tr.insertText('Middle'));
  sync();
  expect(ytext.toString()).toBe(
    `- Red\n\nMiddle\n\n* Blue\n\nOther\n\n- Left\n- \n- Right${untouched}`,
  );
});

test.for([
  { bullets: 'different bullets', source: '- Fern\n\n\n* Gold\n', removed: '- Fern\n\n* Gold\n' },
  { bullets: 'prose', source: 'Above\n\n\nBelow\n', removed: 'Above\n\nBelow\n' },
])(
  'undoing a paragraph removal between $bullets restores its line ending',
  ({ source, removed }) => {
    const page = openPage(source);
    page.selectBlank();
    expect(
      shortcut(page.editor, 'listBoundaryMerge', 'Backspace') ||
        shortcut(page.editor, 'keymap', 'Backspace'),
    ).toBe(true);
    page.sync();
    expect(page.ytext.toString()).toBe(removed);

    const restored = page.undo();
    expect(restored.child(1).type.name).toBe('paragraph');
    expect(restored.child(1).content.size).toBe(0);
    expect(page.ytext.toString()).toBe(source);

    const again = page.redo();
    expect(again.childCount).toBe(2);
    expect(page.ytext.toString()).toBe(removed);
  },
);

test.for([
  {
    bullets: 'matching bullets',
    source: '- Red\n- Blue\n',
    lifted: '- Red\n\n\n- Blue\n',
    removed: '- Red\n\n- Blue\n',
  },
  {
    bullets: 'different bullets with CRLF',
    source: '- Red\r\n\r\n* Blue\r\n',
    lifted: '- Red\r\n\r\n\r\n* Blue\r\n',
    removed: '- Red\r\n\r\n* Blue\r\n',
  },
])(
  'undoing the removal of a lifted paragraph between $bullets restores its line ending',
  ({ source, lifted, removed }) => {
    const page = openPage(source);
    page.editor.commands.setTextSelection(page.editor.state.selection.$from.end());
    expect(shortcut(page.editor, 'listItem', 'Enter')).toBe(true);
    page.sync();
    expect(
      shortcut(page.editor, 'listItem', 'Enter') || shortcut(page.editor, 'keymap', 'Enter'),
    ).toBe(true);
    page.sync();
    expect(page.ytext.toString()).toBe(lifted);
    expect(shortcut(page.editor, 'listBoundaryMerge', 'Backspace')).toBe(true);
    page.sync();
    expect(page.ytext.toString()).toBe(removed);

    const restored = page.undo();
    expect(restored.child(1).type.name).toBe('paragraph');
    expect(page.ytext.toString()).toBe(lifted);
    page.redo();
    expect(page.ytext.toString()).toBe(removed);
  },
);

test.for([
  {
    bullets: 'matching bullets',
    source: '- Red\n- Blue\n',
    lifted: '- Red\n\n\n- Blue\n',
    removed: '- Red\n\n- Blue\n',
  },
  {
    bullets: 'different bullets with CRLF',
    source: '- Red\r\n\r\n* Blue\r\n',
    lifted: '- Red\r\n\r\n\r\n* Blue\r\n',
    removed: '- Red\r\n\r\n* Blue\r\n',
  },
])(
  'undoing a removal captured with a follow-up edit between $bullets restores its line ending',
  ({ source, lifted, removed }) => {
    const page = openPage(source, 60_000);
    page.editor.commands.setTextSelection(page.editor.state.selection.$from.end());
    expect(shortcut(page.editor, 'listItem', 'Enter')).toBe(true);
    page.sync();
    page.stopCapturing();
    expect(
      shortcut(page.editor, 'listItem', 'Enter') || shortcut(page.editor, 'keymap', 'Enter'),
    ).toBe(true);
    page.sync();
    page.stopCapturing();
    expect(page.ytext.toString()).toBe(lifted);
    expect(shortcut(page.editor, 'listBoundaryMerge', 'Backspace')).toBe(true);
    page.sync();
    page.touchFirstList();
    expect(page.ytext.toString()).toBe(removed);

    const restored = page.undo();
    expect(restored.child(1).type.name).toBe('paragraph');
    expect(page.ytext.toString()).toBe(lifted);
    page.redo();
    expect(page.ytext.toString()).toBe(removed);
  },
);

test.for([
  { kind: 'code', tail: '\n\n```js\nlet x = 1\n```' },
  { kind: 'image', tail: '\n\n![Fox](fox.png)' },
  { kind: 'callout', tail: '\n\n> [!NOTE]\n> Inspect' },
  { kind: 'math', tail: '\n\n$$\nx^2\n$$' },
  { kind: 'definition', tail: '\n\n[foo]: https://example.org' },
  { kind: 'details', tail: '\n\n<details>\n\nInside\n\n</details>' },
  { kind: 'divider', tail: '\n\n---' },
  { kind: 'fallback', tail: '\n\n<Panel>\n\nText\n\n</Other>' },
  {
    kind: 'unchanged loose list and hard break',
    tail: '\n\nKeep\\\nthis\n\n- Left\n\n\n- Right\n\nEnd\n',
  },
])('Backspace saves a blank paragraph removal on a page containing $kind', ({ tail }) => {
  const page = openPage('- Fern\n\n\n* Gold' + tail + '\n');
  page.selectBlank();
  expect(shortcut(page.editor, 'listBoundaryMerge', 'Backspace')).toBe(true);
  page.sync();
  expect(page.ytext.toString()).toBe('- Fern\n\n* Gold' + tail + '\n');
});

test.for(['---', '![Fox](fox.png)'])(
  'Backspace removes a blank paragraph directly before %s',
  (block) => {
    const page = openPage('Above\n\n\n' + block + '\n');
    page.selectBlank();
    expect(shortcut(page.editor, 'keymap', 'Backspace')).toBe(true);
    page.sync();
    expect(page.ytext.toString()).toBe('Above\n\n' + block + '\n');
  },
);

test('Backspace preserves a BOM and frontmatter', () => {
  const front = '\uFEFF---\ntitle: Notes\n---\n\n';
  const page = openPage(front + '- Fern\n\n\n* Gold\n');
  page.selectBlank();
  expect(shortcut(page.editor, 'listBoundaryMerge', 'Backspace')).toBe(true);
  page.sync();
  expect(page.ytext.toString()).toBe(front + '- Fern\n\n* Gold\n');
});

test('Redo saves both paragraph removals in one undo group', () => {
  const page = openPage('* Red\n\n\n\n+ Blue\n', 60_000);
  for (let i = 0; i < 2; i++) {
    page.selectBlank();
    expect(shortcut(page.editor, 'listBoundaryMerge', 'Backspace')).toBe(true);
    page.sync();
    expect.soft(page.ytext.toString()).toBe('* Red' + '\n'.repeat(3 - i) + '+ Blue\n');
  }
  expect(page.undo().childCount).toBe(4);
  expect.soft(page.ytext.toString()).toBe('* Red\n\n\n\n+ Blue\n');
  expect(page.redo().childCount).toBe(2);
  expect(page.ytext.toString()).toBe('* Red\n\n+ Blue\n');
});

test('Deleting a selection removes both blank paragraphs', () => {
  const page = openPage('* Red\n\n\n\n+ Blue\n');
  const end = page.editor.state.doc.child(0).nodeSize;
  expect(page.editor.state.doc.childCount).toBe(4);
  page.editor.view.dispatch(page.editor.state.tr.delete(end, end + 4));
  expect(page.editor.state.doc.childCount).toBe(2);
  page.sync();
  expect(page.ytext.toString()).toBe('* Red\n\n+ Blue\n');
});

test('A single transaction shortens two gaps around repeated words and preserves the middle gap', () => {
  const pair = 'Same\n\n\nAgain';
  const page = openPage([pair, pair, pair].join('\n\n') + '\n');
  const { doc, tr } = page.editor.state;
  const positions: number[] = [];
  doc.forEach((block, pos) => {
    if (block.type.name === 'paragraph' && block.content.size === 0) positions.push(pos);
  });
  expect(positions).toHaveLength(3);
  const [first, , last] = positions;
  page.editor.view.dispatch(tr.delete(last, last + 2).delete(first, first + 2));
  page.sync();
  const short = 'Same\n\nAgain';
  expect(page.ytext.toString()).toBe([short, pair, short].join('\n\n') + '\n');
  page.undo();
  expect(page.ytext.toString()).toBe([pair, pair, pair].join('\n\n') + '\n');
});

test('Backspace keeps every other line ending on a page that mixes them', () => {
  const tail = '\r\n\r\nKeep\n\n```js\r\na\r\n\r\n\r\nb\r\n```\n';
  const page = openPage('- Fern\n\n\n* Gold' + tail);
  page.selectBlank();
  expect(shortcut(page.editor, 'listBoundaryMerge', 'Backspace')).toBe(true);
  page.sync();
  expect(page.ytext.toString()).toBe('- Fern\n\n* Gold' + tail);
  page.undo();
  expect(page.ytext.toString()).toBe('- Fern\n\n\n* Gold' + tail);
});

test.for([
  { endings: 'CRLF LF', gap: '\r\n\n', longer: '\r\n\n\r\n' },
  { endings: 'LF CRLF', gap: '\n\r\n', longer: '\n\r\n\n' },
  { endings: 'CRLF space LF', gap: '\r\n \n', longer: '\r\n \n' },
])(
  'A blank paragraph added to a gap of $endings and removed again keeps the other line endings',
  ({ gap, longer }) => {
    const tail = '\r\n\nKeep\n\n- Red\n\r\n\n- Blue\n';
    const page = openPage(`One${gap}Two${tail}`);
    const end = page.editor.state.doc.child(0).nodeSize;
    page.editPage((next) => next.insert(end, schema.node('paragraph')));
    expect(page.ytext.toString()).toBe(`One${longer}Two${tail}`);
    page.editPage((next) => next.delete(end, end + 2));
    expect(page.ytext.toString()).toBe(`One${gap}Two${tail}`);
  },
);

test('Removing one of several blank lines inside a code block reaches the source', () => {
  const page = openPage('Above\n\n```js\na\n\n\n\nb\n```\n\n- One\n\n\n- Two\n');
  const code = page.editor.state.doc.child(1);
  expect(code.textContent).toBe('a\n\n\n\nb');
  const start = page.editor.state.doc.child(0).nodeSize + 1;
  page.editor.view.dispatch(page.editor.state.tr.delete(start + 1, start + 2));
  page.sync();
  expect(page.ytext.toString()).toBe('Above\n\n```js\na\n\n\nb\n```\n\n- One\n\n\n- Two\n');
});

test('A raw gap shorter than the represented run cannot move a deletion to a similar pair', () => {
  const raw = 'One\n\nTwo\n\nMiddle\n\nOne\n\n\nTwo\n';
  const page = openPage(raw, 0, 'One\n\n\nTwo\n\nMiddle\n\nOne\n\n\nTwo\n');
  page.selectBlank();
  expect(shortcut(page.editor, 'keymap', 'Backspace')).toBe(true);
  page.sync();
  expect(page.ytext.toString()).toBe(raw);
});

test.for([
  {
    change: 'added',
    refreshed: 'Above\n\nBelow',
    edited: 'Above\n\n\nBelow',
    edit: (source: Y.Text) => source.insert('Above\n'.length, '\n'),
  },
  {
    change: 'deleted',
    refreshed: 'Above\n\n\nBelow',
    edited: 'Above\n\nBelow',
    edit: (source: Y.Text) => source.delete('Above\n'.length, 1),
  },
])(
  'A comment keeps a blank line $change in the source after a file refresh',
  ({ refreshed, edited, edit }) => {
    const looseList = '\n\n- One\n\n\n- Two\n';
    const page = openPage('Earlier\n');
    page.refreshFromFile(refreshed + looseList);
    page.editSource(edit);
    expect(page.ytext.toString()).toBe(edited + looseList);
    page.editPage((next) =>
      next.addMark(1, 1 + 'Above'.length, schema.mark('commentThread', { threadId: 'thread-1' })),
    );
    expect(page.ytext.toString()).toBe(edited + looseList);
  },
);

test('Removing two blank paragraphs at once leaves the gap that the source spells differently', () => {
  const page = openPage('One\n\n\nTwo\n\n\nThree\n');
  page.editSource((source) => source.insert('One\n\n\nTwo\n'.length, '\n'));
  page.removeBlanks();
  expect(page.ytext.toString()).toBe('One\n\nTwo\n\n\n\nThree\n');
});

test('Adding a blank paragraph where the source spells the gap differently leaves the source alone', () => {
  const page = openPage('One\n\n\nTwo\n\n- Red\n\n\n- Blue\n');
  page.editSource((source) => source.delete('One\n'.length, 1));
  page.editPage((next) => next.insert(next.doc.child(0).nodeSize, schema.node('paragraph')));
  expect(page.ytext.toString()).toBe('One\n\nTwo\n\n- Red\n\n\n- Blue\n');
});

test('Removing two distant blank paragraphs on a large page keeps the text between them in place', () => {
  const middle = Array.from({ length: 300 }, (_, i) => `${i} ${'word '.repeat(200)}end`);
  const body = middle.join('\n\n');
  const page = openPage(`Above\n\n\n${body}\n\n\nBelow\n`);
  const at = page.ytext.toString().indexOf(middle[150]);
  const anchor = Y.createRelativePositionFromTypeIndex(page.ytext, at);
  page.removeBlanks();
  expect(page.ytext.toString()).toBe(`Above\n\n${body}\n\nBelow\n`);
  expect(Y.createAbsolutePositionFromRelativePosition(anchor, page.server)?.index).toBe(at - 1);
});

test('A blank paragraph removal that drops other text is counted as a loss', () => {
  let armed = true;
  const page = openPage('Above\n\n\nBelow\n', 0, undefined, (ytext) => {
    if (armed) ytext.delete(0, 'Above'.length);
    armed = false;
  });
  const before = getMetrics().observerAApplyLoss;
  page.selectBlank();
  expect(shortcut(page.editor, 'keymap', 'Backspace')).toBe(true);
  page.sync();
  expect(armed).toBe(false);
  expect(getMetrics().observerAApplyLoss).toBe(before + 1);
});
