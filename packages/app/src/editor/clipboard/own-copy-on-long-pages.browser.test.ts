import {
  LIFECYCLE_ROOT,
  LINEAGE_DOC_ID_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  COMMENT_THREAD_MARK_NAME,
  setCommentThreadMark,
} from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import type { Node } from '@tiptap/pm/model';
import { NodeSelection, PluginKey } from '@tiptap/pm/state';
import {
  CellSelection,
  cellAround,
  mergeCells,
  setCellAttr,
  toggleHeaderCell,
} from '@tiptap/pm/tables';
import type { Editor } from '@tiptap/react';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { brainDirectoryScope } from '@/lib/brain-directory-scope';
import { documentIndexOf } from '../document-index';
import { joinQuickChangesIntoOneUndoStep, textPosition } from '../editor-rig.test-helper';
import { createTriggerMatcher } from '../extensions/suggestion-ime';
import { openTableEditor, twoFrames } from '../extensions/table-editor.test-helper';
import { layOutEveryBlock } from '../lay-out-every-block.test-helper';
import { __resetPageListCacheForTests, setPageListCache } from '../page-list-cache';
import { suggestionTrigger } from '../suggestion-menu/suggestion-trigger';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from './clipboard-editor.test-helper';
import { OK_COPY_NAME_MIME } from './comment-scrub';

const NOTES = Array.from({ length: 12 }, (_, i) => `Note ${i + 1} about the trip.`).join('\n\n');
const afterNotes = (page: string) => page.slice(page.indexOf(NOTES) + NOTES.length);

const LAST_NOTE = 'Note 12 about the trip.';
const afterLastNote = (page: string) => page.slice(page.indexOf(LAST_NOTE) + LAST_NOTE.length);

type Place = (editor: Editor) => void;
const everything: Place = (editor) => editor.commands.selectAll();
const from =
  (first: string, last: string): Place =>
  (editor) => {
    const to = textPosition(editor, last) + last.length;
    editor.commands.setTextSelection({ from: textPosition(editor, first), to });
  };
const before =
  (text: string): Place =>
  (editor) =>
    editor.commands.setTextSelection(textPosition(editor, text));
const cells =
  (first: string, last: string): Place =>
  (editor) => {
    const cellOf = (text: string) => {
      const $cell = cellAround(editor.state.doc.resolve(textPosition(editor, text)));
      if (!$cell) throw new Error(`"${text}" is not in a table cell`);
      return $cell.pos;
    };
    const selection = CellSelection.create(editor.state.doc, cellOf(first), cellOf(last));
    editor.view.dispatch(editor.state.tr.setSelection(selection));
  };

async function copy(
  source: string,
  select: Place,
  how: 'copy' | 'cut' = 'copy',
): Promise<DataTransfer> {
  return take(await mountClipboardEditor(source), select, how);
}

function take(editor: Editor, select: Place, how: 'copy' | 'cut'): DataTransfer {
  editor.view.focus();
  select(editor);
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, how, clipboard);
  return clipboard;
}

async function pasteInto(
  source: string,
  place: Place,
  clipboard: DataTransfer,
  documentPath?: string,
): Promise<Editor> {
  const editor = await mountClipboardEditor(source, documentPath);
  editor.view.focus();
  place(editor);
  dispatchClipboardEvent(editor, 'paste', clipboard);
  return editor;
}

function emptyParagraphs(editor: Editor): number {
  let count = 0;
  editor.state.doc.forEach((block) => {
    if (block.type.name === 'paragraph' && block.content.size === 0) count += 1;
  });
  return count;
}

const saved = (editor: Editor) => markdown.serialize(editor.getJSON());

test.each([
  ['a picture on its own line', '![map](./map.png "The way")'],
  [
    'a callout with its type and title',
    '<Callout type="warning" title="Ice">\n  Slow.\n</Callout>',
  ],
  ['a heading with a picture', '## Way ![map](./map.png) home'],
  ['a picture that is a link', 'See [![map](./map.png)](https://example.com) first.'],
  ['a picture in bold words', '**Take ![map](./map.png) along** on the day.'],
  ['a picture in italic words', '*Take ![map](./map.png) along* on the day.'],
  ['a picture in struck words', '~~Take ![map](./map.png) along~~ on the day.'],
  ['a picture in underlined words', '<u>Take ![map](./map.png) along</u> on the day.'],
  ['a video in bold words', '**Take <video src="./clip.mp4" /> along** on the day.'],
  ['an embedded picture in a sentence', 'See ![[map.png]] first.'],
  ['an embedded file in a sentence', 'See ![[plan.pdf]] first.'],
  ['a heading', '## Plan for summer'],
  ['a to-do that is done', '- [ ] open thing\n- [x] done thing'],
  ['the title of a code block', '```ts title="a.ts"\nlet a = 1;\n```'],
  ['a link', 'Read [the guide](https://example.com) first.'],
  ['a link to a file of the brain', 'Read [the guide](./guide.md) first.'],
  ['a bare web address', 'Read https://example.com first.'],
  ['a mail address', 'Write ann@example.com first.'],
  ['a character written as a code', 'Salt &amp; pepper.'],
  ['a formula in a sentence', 'Take $x^2$ first.'],
  ['the plain headings of a table', '| a | b |\n| - | - |\n| c | d |'],
])('a long page pasted into another page keeps %s', async (_what, source) => {
  const clipboard = await copy(`${NOTES}\n\n${source}\n`, everything);

  const page = await pasteInto('replace me', everything, clipboard);

  expect(afterNotes(saved(page))).toBe(`\n\n${source}\n`);
});

test.each([
  ['a picture by its label', 'See ![map][m] first.', 'See ![map](./map.png) first.'],
  [
    'a linked picture by its label',
    'See [![map][m]](https://example.com) first.',
    'See [![map](./map.png)](https://example.com) first.',
  ],
  ['a component in a sentence', 'Take <Widget size="2">two</Widget> first.', undefined],
  ['a footnote and its text', 'Take two[^1] first.\n\n[^1]: Or three.', undefined],
  ['a line break', 'Take two\\\nfirst.', undefined],
  ['a line wrapped by hand', 'Take **two\nor** three\nfirst.', undefined],
  ['a tag', 'Take #two first.', undefined],
])('words selected around %s arrive with it', async (_what, source, expected = source) => {
  const page = `${NOTES}\n\n${source}\n\nTail words.\n\n[m]: ./map.png`;

  const target = await pasteInto(
    'replace me',
    everything,
    await copy(page, from('Note 2 ', 'Tail')),
  );

  expect(afterLastNote(saved(target))).toBe(`\n\n${expected}\n\nTail\n`);
});

test('a picture beside its page in a folder keeps the address it was written with', async () => {
  const source = await mountClipboardEditor('');
  const folderPage = { sourcePath: 'trips/lake.md' };
  const words = `${NOTES}\n\nSee ![map](./map.png) and #trip first.\n`;
  source.commands.setContent(markdown.parse(words, folderPage));
  expect(JSON.stringify(source.getJSON())).toContain('trips/map.png');
  source.view.focus();
  from('Note 1 ', 'first.')(source);
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(source, 'copy', clipboard);

  const page = await pasteInto('replace me', everything, clipboard);

  expect(saved(page)).toBe(words);
});

test.each([
  ['the first word', 'Slow', '<Callout type="warning" title="Ice">\n  Slow\n</Callout>'],
  ['its last word', 'here.', '<Callout type="warning" title="Ice">\n  Slow down here.\n</Callout>'],
])(
  'a callout copied up to %s holds the copied words and no others',
  async (_what, last, expected) => {
    const callout = '<Callout type="warning" title="Ice">\n\nSlow down here.\n\n</Callout>';
    const clipboard = await copy(`${NOTES}\n\n${callout}\n`, from('Note 1 ', last));

    const page = await pasteInto('replace me', everything, clipboard);

    expect(saved(page)).toBe(`${NOTES}\n\n${expected}\n`);
  },
);

test('a page copied up to a word of a callout still arrives in a table cell, which takes no callout', async () => {
  const clipboard = await copy(
    `${NOTES}\n\n<Callout type="warning" title="Ice">\n\nSlow down here.\n\n</Callout>\n`,
    from('Note 1 ', 'Slow'),
  );

  const page = await pasteInto('| h |\n| - |\n| target |', before('target'), clipboard);

  expect(saved(page)).toContain(NOTES.replaceAll('\n\n', '<br />'));
});

test('pictures pasted twice onto an empty page are all kept', async () => {
  const pictures = Array.from({ length: 6 }, (_, i) => `![map](./map-${i}.png)`).join('\n\n');
  const clipboard = await copy(pictures, everything);
  const page = await pasteInto('', everything, clipboard);

  dispatchClipboardEvent(page, 'paste', clipboard);

  expect(saved(page)).toBe(`${pictures}\n\n${pictures}\n`);
});

const LONG_TABLE = ['| a | b |', '| - | - |']
  .concat(Array.from({ length: 12 }, (_, i) => `| row ${i + 1} | ${i} |`))
  .join('\n');

test.each(['copy', 'cut'] as const)(
  'a paragraph wrapped by hand keeps its lines when it is moved: %s',
  async (how) => {
    const wrapped = 'The museum is open\nevery day until\neight.';
    const page = await mountClipboardEditor(`${wrapped}\n\nTickets are cheap.\n`);

    const clipboard = take(page, from('The museum', 'eight.'), how);
    from('Tickets', 'cheap.')(page);
    page.commands.setTextSelection(page.state.selection.to);
    page.commands.splitBlock();
    dispatchClipboardEvent(page, 'paste', clipboard);

    const left = how === 'copy' ? `${wrapped}\n\n` : '';
    expect(saved(page).trimStart()).toBe(`${left}Tickets are cheap.\n\n${wrapped}\n`);
  },
);

test('words pasted into a sentence keep their line break', async () => {
  const clipboard = await copy('alpha\\\nbeta', from('alpha', 'beta'));

  const page = await pasteInto('target,here', before('here'), clipboard);

  expect(saved(page)).toBe('target,alpha\\\nbetahere\n');
});

test('a long table pasted into a cell of another table fills its cells', async () => {
  const clipboard = await copy(LONG_TABLE, everything);

  const page = await pasteInto(
    '| h | i |\n| - | - |\n| target | x |\n\nAfter.',
    before('h'),
    clipboard,
  );

  expect(saved(page)).toBe(`${LONG_TABLE}\n\nAfter.\n`);
});

const LONG_CODE = `\`\`\`\n${'let a = 1;\n'.repeat(16)}\`\`\``;
const LONG_LIST = Array.from({ length: 16 }, (_, i) => `- item ${i + 1}`).join('\n');

describe('text without formatting lands as before', () => {
  test.each<[string, string, Place, string, Place, string]>([
    [
      'words from the middle of a paragraph, in a sentence',
      'alpha beta gamma',
      from('beta', 'beta'),
      'target here',
      before('here'),
      'target betahere\n',
    ],
    [
      'the end of one paragraph and the start of the next, joined to the sentence',
      'alpha beta\n\ngamma delta',
      from('beta', 'gamma'),
      'target here',
      before('here'),
      'target beta\n\ngammahere\n',
    ],
    [
      'the same in a list item, which stays one item',
      'alpha beta\n\ngamma delta',
      from('beta', 'gamma'),
      '- target here\n- next',
      before('here'),
      '- target beta\n\n  gammahere\n- next\n',
    ],
    [
      'a word of a list item, in a sentence',
      '- alpha beta\n- gamma',
      from('beta', 'beta'),
      'target here',
      before('here'),
      'target betahere\n',
    ],
    [
      'a word of a list item, on an empty page',
      '- alpha beta\n- gamma',
      from('beta', 'beta'),
      '',
      everything,
      '- beta\n',
    ],
    [
      'parts of two list items, without their markers',
      '- alpha one\n- beta two',
      from('one', 'beta'),
      '',
      everything,
      'one\n\nbeta\n',
    ],
    ['a long list', LONG_LIST, everything, '', everything, `${LONG_LIST}\n`],
    [
      'a long code block selected whole, above the sentence it is pasted before',
      LONG_CODE,
      (editor) => editor.commands.setNodeSelection(0),
      'target here',
      before('target'),
      `${LONG_CODE}\n\ntarget here\n`,
    ],
    [
      'a long code block selected whole, above the heading it is pasted before',
      LONG_CODE,
      (editor) => editor.commands.setNodeSelection(0),
      '## target here',
      before('target'),
      `${LONG_CODE}\n\n## target here\n`,
    ],
    [
      'a word of a table cell, in another cell',
      '| a b | c |\n| - | - |\n| d | e |',
      from('b', 'b'),
      '| h |\n| - |\n| target here |',
      before('here'),
      '| h |\n| - |\n| target bhere |\n',
    ],
  ])('%s', async (_what, source, select, target, place, expected) => {
    const page = await pasteInto(target, place, await copy(source, select));

    expect(saved(page)).toBe(expected);
    expect(emptyParagraphs(page)).toBe(0);
  });

  test('a long page pasted without formatting is the text a reader saw', async () => {
    const clipboard = await copy(
      `${NOTES}\n\nRead [the guide](https://example.com).\n`,
      everything,
    );
    const page = await mountClipboardEditor('replace me');
    page.view.focus();
    page.commands.selectAll();
    await userEvent.keyboard('{Shift>}');
    onTestFinished(async () => userEvent.keyboard('{/Shift}'));

    dispatchClipboardEvent(page, 'paste', clipboard);

    expect(page.getText()).toBe(`${NOTES}\n\nRead the guide.`);
  });
});

test.each<[string, string, string, string, Place]>([
  ['another page', NOTES, 'Note 2', 'replace me', everything],
  ['a cell of another table', LONG_TABLE, 'row 2', '| h |\n| - |\n| target |', before('h')],
  [
    'an empty list',
    `# Trip\n\n${NOTES}`,
    'Trip',
    '- ',
    (editor) => editor.commands.setTextSelection(3),
  ],
])(
  'a comment on copied words stays with their page when they are pasted into %s',
  async (_where, source, words, target, place) => {
    const clipboard = await copy(source, (editor) => {
      from(words, words)(editor);
      expect(setCommentThreadMark('thread-1')(editor.state, editor.view.dispatch)).toBe(true);
      expect(JSON.stringify(editor.getJSON())).toContain(COMMENT_THREAD_MARK_NAME);
      everything(editor);
    });

    const page = await pasteInto(target, place, clipboard);

    expect(saved(page)).toContain(source);
    expect(JSON.stringify(page.getJSON())).not.toContain(COMMENT_THREAD_MARK_NAME);
  },
);

test('a later copy from another editor is pasted, not the page copied before it', async () => {
  await copy(NOTES, everything);
  const clipboard = new DataTransfer();
  clipboard.setData('text/plain', 'Newer words');
  clipboard.setData('text/html', '<p data-pm-slice="1 1 []">Newer <strong>words</strong></p>');

  const page = await pasteInto('replace me', everything, clipboard);

  expect(saved(page)).toBe('Newer **words**\n');
});

test.each([
  ['corrected in another app', 'Take #trip three.'],
  ['of which another app gives only the first part', 'Take'],
])('a copy %s is pasted as it comes from there', async (_what, words) => {
  const copied = await copy('Take #trip two.', everything);
  const [name] = / data-ok-copy="[^"]+"/.exec(copied.getData('text/html')) ?? [];
  expect(name).toBeDefined();
  const clipboard = new DataTransfer();
  clipboard.setData('text/plain', words);
  clipboard.setData('text/html', `<p data-pm-slice="1 1 []"${name}>${words}</p>`);

  const page = await pasteInto('replace me', everything, clipboard);

  expect(page.getText()).toBe(words);
});

test('the copied words dragged in from another window land where they are dropped', async () => {
  layOutEveryBlock();
  const dragged = await copy('alpha one #trip two beta', from('one', 'two'));
  const page = await mountClipboardEditor('first\n\nlast');
  page.commands.setTextSelection(1);
  const { left, top, bottom } = page.view.coordsAtPos(page.state.doc.content.size - 1);

  page.view.dom.dispatchEvent(
    new DragEvent('drop', {
      dataTransfer: dragged,
      clientX: left,
      clientY: (top + bottom) / 2,
      bubbles: true,
      cancelable: true,
    }),
  );

  expect(page.getText()).toBe('first\n\nlastone #trip two');
});

test('copied words that end like a command open no menu until the user types on', async () => {
  const clipboard = await copy('see #trip /quo there', from('see', '/quo'));
  const page = await mountClipboardEditor('');
  const pluginKey = new PluginKey<{ active: boolean }>('testMenu');
  const isOpen = () => pluginKey.getState(page.state)?.active;
  const plugins = suggestionTrigger({
    editor: page,
    pluginKey,
    match: createTriggerMatcher(['/']),
    allowedPrefixes: [' '],
  });
  for (const plugin of plugins) page.registerPlugin(plugin);
  page.view.focus();

  dispatchClipboardEvent(page, 'paste', clipboard);

  expect(saved(page)).toBe('see #trip /quo\n');
  expect(isOpen()).toBe(false);
  await userEvent.keyboard('t');
  await expect.poll(isOpen).toBe(true);
});

function listFieldPages() {
  const [notes, birds, summary] = ['Field/Notes.md', 'Field/Birds.md', 'Review/Summary.md'];
  const scope = brainDirectoryScope();
  const pages = new Set([notes, birds, summary].map(storedDocumentPath));
  setPageListCache({
    pages,
    folderPaths: new Set(['Field', 'Review']),
    pagesBySlug: new Map(),
    pagesByDocId: new Map([['notes', notes]]),
    documentIndex: documentIndexOf(pages, true),
    scope,
    confirmed: true,
  });
  onTestFinished(__resetPageListCacheForTests);
  return { notes, summary, scope };
}

test('a copied section keeps the link to its own heading, also in place of or above one with that heading', async () => {
  const { notes, summary } = listFieldPages();
  const shared = new Y.Doc();
  shared.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'notes');
  const source = 'See [birds](#birds) and [fish](#fish).\n\n## Birds\n\n## Fish\n';
  const page = await mountClipboardEditor(source, notes, { shared });

  const clipboard = take(page, from('See', 'Birds'), 'copy');

  expect(saved(await pasteInto('## Birds\n', everything, clipboard, summary))).toBe(
    'See [birds](#birds) and [fish](../Field/Notes.md#fish).\n\n## Birds\n',
  );
  const above = await pasteInto('Trip.\n\n## Birds\n', from('Trip.', 'Trip.'), clipboard, summary);
  expect(saved(above)).toBe(
    'See [birds](#birds) and [fish](../Field/Notes.md#fish).\n\n## Birds\n\n## Birds\n',
  );
});

async function mountFieldNotes(source: string) {
  const { notes, summary } = listFieldPages();
  const shared = new Y.Doc();
  shared.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, 'notes');
  return { page: await mountClipboardEditor(source, notes, { shared }), summary };
}

const PRIVATE_NOTE = '%%\nAsk about [birds](Birds.md) today.\n\nKept.\n%%\n';

test.each<[string, string, Place, 'copy' | 'cut', string]>([
  [
    'words copied out of a private note',
    PRIVATE_NOTE,
    from('about', 'today'),
    'copy',
    'about [birds](../Field/Birds.md) today\n',
  ],
  [
    'words cut out of a private note',
    PRIVATE_NOTE,
    from('about', 'today'),
    'cut',
    'about [birds](../Field/Birds.md) today\n',
  ],
  [
    'a private note copied whole out of its line',
    'Trip %%see [birds](Birds.md)%% now.\n',
    from('see', 'birds'),
    'copy',
    '%% see [birds](../Field/Birds.md) %%\n',
  ],
])(
  'a link in %s opens its page from another folder',
  async (_what, source, place, how, written) => {
    const { page, summary } = await mountFieldNotes(source);

    const clipboard = take(page, place, how);

    expect(clipboard.getData('text/plain') + clipboard.getData('text/html')).toBe('');
    expect([...clipboard.types].map((type) => clipboard.getData(type)).join()).not.toContain(
      'Field',
    );
    expect(saved(await pasteInto('replace me', everything, clipboard, summary))).toBe(written);
  },
);

test('a footnote copied into another folder keeps its link beside one of the same words', async () => {
  const words = '**See**[^1].\n\n[^1]: Look at [birds](Birds.md).\n';
  const { page, summary } = await mountFieldNotes(words);

  const clipboard = take(page, everything, 'copy');

  const into = await pasteInto(`${words}\nHere.\n`, from('Here.', 'Here.'), clipboard, summary);
  expect(saved(into)).toBe(`${words}\n**See**[^2].\n\n[^2]: Look at [birds](../Field/Birds.md).\n`);
});

test('a link in the same words copied out of a private note somewhere else stays as it was written', async () => {
  const { page, summary } = await mountFieldNotes(PRIVATE_NOTE);
  const here = take(page, from('about', 'today'), 'copy');
  const elsewhere = new DataTransfer();
  for (const type of here.types)
    elsewhere.setData(type, type === OK_COPY_NAME_MIME ? 'another copy' : here.getData(type));

  expect(saved(await pasteInto('replace me', everything, elsewhere, summary))).toBe(
    'about [birds](Birds.md) today\n',
  );
});

describe('a copy made in another window', () => {
  const SOURCE = `${NOTES}\n\n![map](./map.png)\n`;

  interface CopiedMessage {
    readonly kind: string;
    readonly markdown: string | null;
    readonly name?: string;
    readonly slice?: unknown;
    readonly page?: { readonly scope: string; readonly id: string; readonly path: string };
    readonly copiedAt: number;
  }

  function openWindow(): BroadcastChannel {
    const channel = new BroadcastChannel('ok-visual-editor-copy');
    onTestFinished(() => channel.close());
    return channel;
  }

  async function copyAndHear(
    source = SOURCE,
    place = everything,
    page?: Editor,
  ): Promise<{ clipboard: DataTransfer; sent: CopiedMessage }> {
    const heard = Promise.withResolvers<CopiedMessage>();
    openWindow().onmessage = ({ data }: MessageEvent<CopiedMessage>) => {
      if (data.kind === 'copied') heard.resolve(data);
    };
    const clipboard = page ? take(page, place, 'copy') : await copy(source, place);
    return { clipboard, sent: await heard.promise };
  }

  async function tell(message: CopiedMessage): Promise<void> {
    const delivered = Promise.withResolvers<void>();
    openWindow().onmessage = () => delivered.resolve();
    openWindow().postMessage(message);
    await delivered.promise;
  }

  test('is pasted as it was copied there', async () => {
    const { clipboard, sent } = await copyAndHear();
    await tell({ kind: 'copied', markdown: null, copiedAt: sent.copiedAt + 1 });
    expect(saved(await pasteInto('replace me', everything, clipboard))).not.toContain('./map.png');

    await tell({ ...sent, copiedAt: sent.copiedAt + 2 });
    await tell({ kind: 'copied', markdown: 'An older copy', copiedAt: sent.copiedAt });

    expect(saved(await pasteInto('replace me', everything, clipboard))).toBe(SOURCE);
  });

  test('keeps the link in words out of a private note there', async () => {
    const { page, summary } = await mountFieldNotes(PRIVATE_NOTE);
    const { clipboard, sent } = await copyAndHear('', from('about', 'today'), page);
    const pasted = async () => saved(await pasteInto('replace me', everything, clipboard, summary));

    await tell({ kind: 'copied', markdown: null, copiedAt: sent.copiedAt + 1 });
    expect(await pasted()).toContain('(Birds.md)');
    await tell({ ...sent, copiedAt: sent.copiedAt + 2 });
    expect(await pasted()).toContain('(../Field/Birds.md)');
  });

  test('holds the links of table cells copied there', async () => {
    const row = '| Ana | <https://plan.example> |';
    const { clipboard, sent } = await copyAndHear(
      `| a | b |\n| - | - |\n${row}`,
      cells('Ana', 'https://plan'),
    );
    await tell({ kind: 'copied', markdown: null, copiedAt: sent.copiedAt + 1 });
    expect(saved(await pasteInto('| A |\n| - |\n| 1 |', before('1'), clipboard))).toContain(
      '| Ana | [https://plan.example](https://plan.example) |',
    );

    await tell({ ...sent, copiedAt: sent.copiedAt + 2 });

    expect(saved(await pasteInto('| A |\n| - |\n| 1 |', before('1'), clipboard))).toContain(row);
  });

  test('holds those links when a window of an older version answers as well', async () => {
    const row = '| Ana | <https://plan.example> |';
    const { clipboard, sent } = await copyAndHear(
      `| a | b |\n| - | - |\n${row}`,
      cells('Ana', 'https://plan'),
    );
    const { name: _unknownThere, ...withoutName } = { ...sent, copiedAt: sent.copiedAt + 1 };
    const pasted = async () =>
      saved(await pasteInto('| A |\n| - |\n| 1 |', before('1'), clipboard));

    await tell(withoutName);
    expect(await pasted()).toContain('| Ana | [https://plan.example](https://plan.example) |');
    await tell({ ...sent, copiedAt: withoutName.copiedAt });
    expect(await pasted()).toContain(row);
    await tell(withoutName);
    expect(await pasted()).toContain(row);
  });

  test('does not stand in for later cells with the same words that nobody told of', async () => {
    const copyLinkTo = (address: string) =>
      copyAndHear(`| a | b |\n| - | - |\n| Ana | [Open](${address}) |`, cells('Ana', 'Open'));
    const first = await copyLinkTo('first.md');
    const later = await copyLinkTo('https://example.com/456');
    await tell({ ...first.sent, copiedAt: later.sent.copiedAt + 1 });

    const pasted = async (clipboard: DataTransfer) =>
      saved(await pasteInto('| A |\n| - |\n| 1 |', before('1'), clipboard));

    expect(await pasted(first.clipboard)).toContain('| Ana | [Open](first.md) |');
    expect(await pasted(later.clipboard)).toContain('| Ana | [Open](https://example.com/456) |');
  });

  test('does not stand in for a later one with the same words and another address behind a label', async () => {
    const copyLinkTo = (address: string) =>
      copyAndHear(`Read [guide][docs] now.\n\n[docs]: ${address}\n`, from('Read', 'now.'));
    const first = await copyLinkTo('https://example.com/first');
    const later = await copyLinkTo('https://example.com/later');
    expect(later.sent.markdown).toBe(first.sent.markdown);
    await tell({ ...first.sent, copiedAt: later.sent.copiedAt + 1 });

    const page = (clipboard: DataTransfer) => pasteInto('', everything, clipboard);

    expect(saved(await page(first.clipboard))).toBe(
      'Read [guide](https://example.com/first) now.\n',
    );
    expect(saved(await page(later.clipboard))).toBe('Read [guide][docs] now.\n');
  });

  function withoutName(clipboard: DataTransfer): DataTransfer {
    const html = clipboard.getData('text/html');
    const nameless = new DataTransfer();
    nameless.setData('text/plain', clipboard.getData('text/plain'));
    nameless.setData('text/html', html.replace(/ data-ok-copy="[^"]+"/, ''));
    expect(nameless.getData('text/html')).not.toBe(html);
    return nameless;
  }

  test('is known by its words when the clipboard drops the name', async () => {
    const clipboard = await copy(
      'Read [guide][docs] now.\n\n[docs]: https://example.com/first\n',
      from('Read', 'now.'),
    );

    expect(saved(await pasteInto('', everything, withoutName(clipboard)))).toBe(
      'Read [guide](https://example.com/first) now.\n',
    );
  });

  test('takes its links along only while the clipboard holds the name of the copy', async () => {
    const { notes, summary, scope } = listFieldPages();
    const { clipboard, sent } = await copyAndHear('See [birds](Birds.md) now.');
    await tell({
      ...sent,
      page: { scope, id: 'notes', path: notes },
      copiedAt: sent.copiedAt + 1,
    });
    const pasted = async (copied: DataTransfer) =>
      saved(await pasteInto('', everything, copied, summary));

    expect(await pasted(clipboard)).toBe('See [birds](../Field/Birds.md) now.\n');
    expect(await pasted(withoutName(clipboard))).toBe('See [birds](Birds.md) now.\n');
  });

  test('keeps the picture of a page that is only a table when nothing is heard from there', async () => {
    const table = '| Way |\n| - |\n| See ![map](./map.png) first |\n';
    const { clipboard, sent } = await copyAndHear(table);
    await tell({ kind: 'copied', markdown: null, copiedAt: sent.copiedAt + 1 });

    expect(saved(await pasteInto('replace me', everything, clipboard))).toBe(table);
  });

  test('still arrives when that window runs a version with content this one does not know', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { clipboard, sent } = await copyAndHear();
    const slice = { content: [{ type: 'fromALaterVersion' }] };

    await tell({ ...sent, slice, copiedAt: sent.copiedAt + 1 });
    const page = await pasteInto('replace me', everything, clipboard);

    expect(saved(page)).toContain(NOTES);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('fromALaterVersion'));
  });
});

describe('a pasted page read again from its saved Markdown, as after an edit by an agent', () => {
  const after =
    (text: string): Place =>
    (editor) =>
      editor.commands.setTextSelection(textPosition(editor, text) + text.length);
  const blockOf =
    (text: string): Place =>
    (editor) => {
      const { doc, tr } = editor.state;
      const start = doc.resolve(textPosition(editor, text)).before();
      editor.view.dispatch(tr.setSelection(NodeSelection.create(doc, start)));
    };

  function somebodyElseOn(editor: Editor) {
    const doc: Y.Doc = ySyncPluginKey.getState(editor.state).doc;
    const peer = new Y.Doc();
    onTestFinished(() => peer.destroy());
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    return {
      page: peer.getXmlFragment('default'),
      send: () => Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer)),
    };
  }

  const copiedHeadings = () => copy('| East | West |\n| - | - |\n| x | y |', cells('East', 'West'));
  const target = '| A | B | C |\n| :--- | ---: | :---: |\n| one | two | three |';

  test.each<[string, string, string, Place]>([
    [
      'links, files and tags',
      '[guide](https://example.com/guide) | https://example.com | [plan](plan.md) | ![[plan.pdf]] | #trip',
      '| A |\n| - |\n| 1 |',
      before('1'),
    ],
    ['a formula', '$a+b$', '', everything],
    ['private notes', '%%for us%% x | <!-- for us --> y', '', everything],
  ])('copied cells keep %s', async (_what, values, source, place) => {
    const row = `| Ana | ${values} | end |`;
    const columns = row.split('|').length - 2;
    const table = `|${' h |'.repeat(columns)}\n|${' - |'.repeat(columns)}\n${row}`;

    for (const how of ['copy', 'cut'] as const) {
      const copiedFrom = await mountClipboardEditor(table);
      const page = await pasteInto(source, place, take(copiedFrom, cells('Ana', 'end'), how));
      expect(saved(page), how).toContain(row);
      expect(saved(copiedFrom), how).toContain(how === 'copy' ? row : row.replace(/[^|]+/g, '  '));
    }
  });

  const copyCellWith = (value: string) =>
    copy(`| A |\n| - |\n| ${value} |`, (editor) => {
      const { doc, tr } = editor.state;
      const cell = doc.child(0).child(0).nodeSize + 2;
      editor.view.dispatch(tr.setSelection(CellSelection.create(doc, cell)));
    });

  test.each([
    ['[[plan.md]]', 'plan.md', from('some', 'words')],
    ['[[plan\\|https://example.com]]', 'https://example.com', before('some')],
    ['![[plan.pdf]]', 'plan.pdf', from('some', 'words')],
    ['[https://example.com](plan.md)', 'https://example.com', before('some')],
  ])('a copied cell with only %s is pasted as that cell', async (value, shown, place) => {
    const clipboard = await copyCellWith(value);

    expect(clipboard.getData('text/plain')).toBe(shown);
    const page = await pasteInto('| B |\n| - |\n| some words |', place, clipboard);

    expect(saved(page)).toBe(`| B |\n| - |\n| ${value} |\n`);
  });

  test.each([
    ['[[budget]].pdf', from('some', 'words')],
    ['[[River]]@example.com', before('words')],
    ['[![map](map.png)](route.md)[[budget.pdf]]', from('some', 'words')],
    ['[![map](map.png)](route.md)[[guide\\|https://example.com]]', before('some')],
    ['[site.example](https://elsewhere.example)', from('some', 'words')],
    ['[https://example.com](https://example.com "Meeting notes")', from('some', 'words')],
    ['https://example.com %%draft%%', before('some')],
    ['![[map.png]] https://example.com', from('some', 'words')],
  ] as const)('a cell that looks like an address keeps %s', async (value, place) => {
    const clipboard = await copyCellWith(value);
    const page = await pasteInto('| B |\n| - |\n| some words |', place, clipboard);

    expect(saved(page)).toBe(`| B |\n| - |\n| ${value} |\n`);
  });

  test('an address copied with a private note keeps the note', async () => {
    const source = 'https://example.com %%draft%%';
    const clipboard = await copy(source, everything);
    const page = await pasteInto('some words', from('some', 'words'), clipboard);

    expect(saved(page)).toBe(`${source}\n`);
  });

  test.each([
    ['that reads like an address lands at the pointer', '[[budget]].pdf', '[[budget]].pdf'],
    [
      'with only an address links the selected words',
      'https://example.com',
      '[some words](https://example.com)',
    ],
  ])('a dropped cell %s', async (_what, value, expected) => {
    layOutEveryBlock();
    const dataTransfer = await copyCellWith(value);
    const page = await mountClipboardEditor('some words');
    from('some', 'words')(page);
    const { left, top, bottom } = page.view.coordsAtPos(textPosition(page, 'words'));

    page.view.dom.dispatchEvent(
      new DragEvent('drop', {
        dataTransfer,
        clientX: left,
        clientY: (top + bottom) / 2,
        bubbles: true,
        cancelable: true,
      }),
    );

    expect(saved(page)).toContain(expected);
  });

  test.each(['https://example.com', 'http://localhost:5173/plan'])(
    'a copied cell with only the address %s links the selected words',
    async (address) => {
      const clipboard = await copyCellWith(address);

      const page = await pasteInto('some words', from('words', 'words'), clipboard);

      expect(saved(page)).toBe(`some [words](${address})\n`);
    },
  );

  test.each<[string, string, string]>([
    ['a list item', '- see https://example.com now', 'https://example.com'],
    ['a task', '- [ ] see https://example.com now', 'https://example.com'],
    ['a quote', '> see https://example.com now', 'https://example.com'],
    ['a sentence with a mail address', 'Write ann@example.com first.', 'mailto:ann@example.com'],
  ])('an address copied out of %s links the selected words', async (_where, source, href) => {
    const address = href.replace('mailto:', '');
    const clipboard = await copy(source, from(address, address));
    const page = await pasteInto('some words', from('words', 'words'), clipboard);

    expect(saved(page)).toBe(`some [words](${href})\n`);
  });

  test('an address copied with the empty cell beside it brings both cells', async () => {
    const clipboard = await copy('| A | B |\n| - | - |\n| https://example.com | |', (editor) => {
      const { doc, tr } = editor.state;
      const first = doc.child(0).child(0).nodeSize + 2;
      const second = first + (doc.nodeAt(first)?.nodeSize ?? 0);
      editor.view.dispatch(tr.setSelection(CellSelection.create(doc, first, second)));
    });
    const page = await pasteInto('some words', from('words', 'words'), clipboard);

    expect(saved(page)).toContain('| https://example.com |  |');
  });

  test('text that spells the name of a copy keeps its picture', async () => {
    const spelled = 'Write data-ok-copy="sample" by ![map][way] here.';
    const clipboard = await copy(`${spelled}\n\n[way]: ./map.png\n`, from('Write', 'here.'));

    expect(clipboard.getData('text/html')).toContain('data-ok-copy="sample"');
    expect(saved(await pasteInto('', everything, clipboard))).toContain('![map](./map.png)');
  });

  test('other cells pasted next replace the pasted ones, on any keyboard and after a look at another window', async () => {
    const next = await copyCellWith('North');
    const page = await pasteInto(target, cells('one', 'two'), await copiedHeadings());
    const { dom } = page.view;

    dom.dispatchEvent(new FocusEvent('blur'));
    dom.dispatchEvent(new FocusEvent('focus'));
    const russian = { key: 'м', code: 'KeyV', ctrlKey: true, bubbles: true };
    dom.dispatchEvent(new KeyboardEvent('keydown', russian));
    dispatchClipboardEvent(page, 'paste', next);

    expect(saved(page)).toContain('| North | North | three |');
  });

  test('an address typed into a copied cell does not send the next paste elsewhere', async () => {
    const source = await mountClipboardEditor('| A | B |\n| - | - |\n| x | y |');
    const at = textPosition(source, 'x');
    source.view.dispatch(source.state.tr.insertText('https://example.com', at, at + 1));
    const pair = take(source, cells('https://example.com', 'y'), 'copy');
    const page = await pasteInto(target, cells('one', 'two'), pair);
    await twoFrames();

    dispatchClipboardEvent(page, 'paste', await copyCellWith('North'));

    expect(saved(page)).toContain('| North | North | three |');
  });

  test.each(['https://example.com', 'ann@example.com'])(
    'a cell with only the address %s goes into the cells pasted before',
    async (address) => {
      const page = await pasteInto(target, cells('one', 'two'), await copiedHeadings());

      dispatchClipboardEvent(page, 'paste', await copyCellWith(address));

      expect(saved(page)).toContain(`| ${address} | ${address} | three |`);
    },
  );

  test('cells pasted next go into the same cells also when the last one ends in code', async () => {
    const source = await mountClipboardEditor('| A | B |\n| - | - |\n| x | y |');
    source.commands.insertContentAt(textPosition(source, 'y') + 2, {
      type: 'codeBlock',
      content: [{ type: 'text', text: 'let z' }],
    });
    const page = await pasteInto(
      target,
      cells('one', 'two'),
      take(source, cells('x', 'y'), 'copy'),
    );
    expect(page.state.selection.$from.parent.type.name).toBe('codeBlock');

    dispatchClipboardEvent(page, 'paste', await copiedHeadings());

    expect(saved(page)).toContain('| East | West | three |');
  });

  test('words pasted next go on behind the last pasted value', async () => {
    const next = new DataTransfer();
    next.setData('text/plain', 'North');
    const page = await pasteInto(target, cells('one', 'two'), await copiedHeadings());

    dispatchClipboardEvent(page, 'paste', next);

    expect(saved(page)).toContain('| East | WestNorth | three |');
  });

  test('rows of text pasted next leave the values pasted beside a blank one', async () => {
    const withBlank = new DataTransfer();
    withBlank.setData('text/html', '<table><tr><td>North</td><td></td></tr></table>');
    const page = await pasteInto(target, cells('two', 'three'), withBlank);
    expect(saved(page)).toContain('| one | North |  |');

    const rows = new DataTransfer();
    rows.setData('text/plain', 'a\tb\nc\td');
    dispatchClipboardEvent(page, 'paste', rows);

    expect(saved(page)).toContain('| one | North | a\tb<br />c\td |');
  });

  test('two different cell pastes can be undone separately', async () => {
    const pair = await copiedHeadings();
    const next = await copyCellWith('North');
    const { editor } = await openTableEditor(target, { width: 700, height: 400 });
    joinQuickChangesIntoOneUndoStep(editor);
    editor.view.focus();
    before('one')(editor);
    dispatchClipboardEvent(editor, 'paste', pair);
    dispatchClipboardEvent(editor, 'paste', next);

    expect(saved(editor)).toContain('| North | North | three |');
    editor.commands.undo();
    expect(saved(editor)).toContain('| East | West | three |');
    editor.commands.undo();
    expect(saved(editor)).toContain('| one | two | three |');
  });

  test('a second paste follows the cells past a new row and stops if they disappear', async () => {
    const pair = await copiedHeadings();
    const next = await copyCellWith('North');
    const { editor } = await openTableEditor(target, { width: 700, height: 400 });
    editor.view.focus();
    cells('one', 'two')(editor);
    dispatchClipboardEvent(editor, 'paste', pair);

    const { page, send } = somebodyElseOn(editor);
    const table = page.get(0) as Y.XmlElement;
    const row = table.get(1) as Y.XmlElement;
    table.insert(1, [row.clone()]);
    for (const cell of row.toArray()) (cell as Y.XmlElement).setAttribute('written', 'again');
    send();
    dispatchClipboardEvent(editor, 'paste', next);
    expect(saved(editor)).toContain('| East | West | three |\n| North | North | three |');

    const first = (table.get(2) as Y.XmlElement).get(0) as Y.XmlElement;
    ((first.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'Far ');
    send();
    dispatchClipboardEvent(editor, 'paste', pair);
    expect(saved(editor)).toContain('| East | West | three |\n| Far North | North | three |');

    table.delete(2);
    send();
    dispatchClipboardEvent(editor, 'paste', next);
    expect(saved(editor)).toBe('| A | B | C |\n| :--- | ---: | :---: |\n| East | West | three |\n');
  });

  const wordsOf = (page: Y.XmlFragment) => {
    const row = (page.get(0) as Y.XmlElement).get(1) as Y.XmlElement;
    return ((row.get(0) as Y.XmlElement).get(0) as Y.XmlElement).get(0) as Y.XmlText;
  };
  const plainPair = async (first: string) => {
    const clipboard = new DataTransfer();
    clipboard.setData('text/plain', `${first}\tWest`);
    return clipboard;
  };
  const maps = '[map](https://a.example) [map](https://b.example) [map](https://a.example)';

  test.each<[string, () => Promise<DataTransfer>, (page: Y.XmlFragment) => void, string]>([
    [
      'where a link in one of them leads',
      () => copy(`| A | B |\n| - | - |\n| ${maps} | West |`, cells('map', 'West')),
      (page) => {
        const words = wordsOf(page);
        const { insert, attributes } = words.toDelta().at(-1);
        const link = { ...attributes.link, href: 'https://b.example' };
        words.format(words.length - insert.length, insert.length, { link });
      },
      '| [map](https://a.example) [map](https://b.example) [map](https://b.example) | West |',
    ],
    [
      'whether a note in one of them is hidden',
      () => plainPair('Ask %%Dana%% today'),
      (page) => {
        const words = wordsOf(page);
        const [{ insert }, note] = words.toDelta();
        const shown = Object.keys(note.attributes).map((mark) => [mark, null]);
        words.format(insert.length, note.insert.length, Object.fromEntries(shown));
      },
      '| Ask Dana today | West |',
    ],
    [
      'how the words in one of them look',
      () => plainPair('See ==the plan== today'),
      (page) => {
        const words = wordsOf(page);
        const [{ insert }, plan] = words.toDelta();
        const shown = Object.keys(plan.attributes).map((mark) => [mark, null]);
        words.format(insert.length, plan.insert.length, Object.fromEntries(shown));
      },
      '| See the plan today | West |',
    ],
    [
      'where a line in one of them breaks',
      () => plainPair('Sunrise'),
      (page) => {
        const words = wordsOf(page);
        words.delete('Sun'.length, 'rise'.length);
        const added = [new Y.XmlElement('hardBreak'), new Y.XmlText('rise')];
        (words.parent as Y.XmlElement).insert(1, added);
      },
      '| Sun<br />rise | West |',
    ],
    ['the whole table by deleting it', copiedHeadings, (page) => page.delete(0), 'Notes.\n'],
  ])(
    'pasting cells again stops when somebody else changes %s',
    async (_what, take, change, expected) => {
      const pair = await take();
      const { editor } = await openTableEditor(`${target}\n\nNotes.`, { width: 700, height: 400 });
      editor.view.focus();
      cells('one', 'two')(editor);
      dispatchClipboardEvent(editor, 'paste', pair);
      const pasted = saved(editor);

      const { page, send } = somebodyElseOn(editor);
      change(page);
      send();
      expect(saved(editor)).not.toBe(pasted);
      const htmlAlone = new DataTransfer();
      htmlAlone.setData('text/html', '<table><tr><td>North</td><td>South</td></tr></table>');
      const withCaption = new DataTransfer();
      withCaption.setData(
        'text/html',
        '<table><caption>Wind</caption><tr><td>North</td><td>South</td></tr></table>',
      );
      const fromTheWeb = [htmlAlone, withCaption];
      const cellsAgain = pair.types.includes('text/html') ? [pair, ...fromTheWeb] : fromTheWeb;
      for (const clipboard of cellsAgain) dispatchClipboardEvent(editor, 'paste', clipboard);

      expect(saved(editor)).toContain(expected);
      expect(saved(editor)).not.toContain('North');
    },
  );

  test('pasting cells again fills the same cells when only the spelling in them is new', async () => {
    const pair = await copy(
      '| A | B |\n| - | - |\n| [Issue #42](https://a.example)<br />side | West<br /> |',
      cells('Issue', 'West'),
    );
    const { editor } = await openTableEditor(target, { width: 700, height: 400 });
    editor.view.focus();
    cells('one', 'two')(editor);
    dispatchClipboardEvent(editor, 'paste', pair);

    const { page, send } = somebodyElseOn(editor);
    const lineBreak = page.querySelector('hardBreak') as Y.XmlElement;
    lineBreak.setAttribute('sourceRaw', '<br />');
    lineBreak.setAttribute('hardBreakStyle', 'html');
    wordsOf(page).format('Issue '.length, '#'.length, { escapeMark: {} });
    send();
    expect(saved(editor)).toContain('[Issue \\#42](https://a.example)<br />side');
    dispatchClipboardEvent(editor, 'paste', await copiedHeadings());

    expect(saved(editor)).toContain('| East | West | three |');
    expect(saved(editor)).not.toContain('side');
  });

  test('cells pasted at a hidden note in a cell go into the note as their words, and leave the cells', async () => {
    const cell = '| Price %%ask Ana%% | two |';
    const page = await pasteInto(
      `| A | B |\n| - | - |\n${cell}`,
      before('Ana'),
      await copiedHeadings(),
    );
    expect(saved(page)).toContain('| Price %%ask East WestAna%% | two |');
  });

  const lastTwoCells: Place = (editor) => {
    const found: number[] = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'tableCell') found.push(pos);
    });
    const [first, last] = found.slice(-2);
    const { doc, tr } = editor.state;
    editor.view.dispatch(tr.setSelection(CellSelection.create(doc, first, last)));
  };

  test.each([
    ['empty cells', '|  |  |'],
    ['cells with only a note', '| %%x%% | %%y%% |'],
  ])('%s pasted at a hidden note in a cell change nothing', async (_what, row) => {
    const source = '| A | B |\n| - | - |\n| Price %%ask Ana%% | two |\n';
    const clipboard = await copy(`| A | B |\n| - | - |\n${row}`, lastTwoCells);
    expect(saved(await pasteInto(source, before('Ana'), clipboard))).toBe(source);
  });

  test('typing after a cell paste continues after the last value', async () => {
    const page = await pasteInto(target, before('two'), await copiedHeadings());
    await userEvent.keyboard('q');
    expect(saved(page)).toContain('| one | East | Westq |');
  });

  test.each([
    ['in the text before a divider that ends the last pasted cell', false, 'oneq, thematicBreak'],
    [
      'after the divider in the last pasted cell when it holds only a divider',
      true,
      'thematicBreak, q',
    ],
  ])('typing goes on %s', async (_where, withoutText, expected) => {
    const values = await copy('| a |\n| - |\n| one |', (editor) => {
      cells('one', 'one')(editor);
      const { $anchorCell } = editor.state.selection as CellSelection;
      const start = textPosition(editor, 'one');
      const behindText = start + 'one'.length + 1;
      editor.commands.insertContentAt(behindText, { type: 'thematicBreak' });
      if (withoutText) editor.commands.deleteRange({ from: start - 1, to: behindText });
      const $cell = editor.state.doc.resolve($anchorCell.pos);
      editor.view.dispatch(editor.state.tr.setSelection(new CellSelection($cell)));
    });
    const page = await pasteInto('| A |\n| - |\n| 1 |', before('1'), values);
    await userEvent.keyboard('q');
    const [heading, row] = page.state.doc.child(0).children;
    expect(heading.textContent).toBe('A');
    const blocks = row.child(0).children.map(({ type, textContent }) => textContent || type.name);
    expect(blocks.join(', ')).toBe(expected);
  });

  const kinds = (page: Editor) =>
    page.state.doc.child(0).children.map((row) => row.children.map(({ type }) => type.name));
  const toggleHeading =
    (text: string): Place =>
    (editor) => {
      cells(text, text)(editor);
      toggleHeaderCell(editor.state, editor.view.dispatch);
    };

  test('pasted cells take the kind, alignment and width of the cells they land in', async () => {
    const look = (page: Editor) => [
      kinds(page),
      page.state.doc
        .child(0)
        .children.map((row) => row.children.map(({ attrs }) => [attrs.align, attrs.colwidth])),
    ];
    const headingAndCell = await copy('| East | West |\n| - | - |\n| x | y |', (editor) => {
      toggleHeading('West')(editor);
      cells('East', 'West')(editor);
    });
    let before: ReturnType<typeof look> = [];
    const page = await pasteInto(
      target,
      (editor) => {
        cells('A', 'one')(editor);
        setCellAttr('colwidth', [220])(editor.state, editor.view.dispatch);
        toggleHeading('one')(editor);
        before = look(editor);
        cells('A', 'three')(editor);
      },
      headingAndCell,
    );
    expect(saved(page)).toContain('| East | West | East |');
    expect(before[0]).toEqual([
      ['tableHeader', 'tableHeader', 'tableHeader'],
      ['tableHeader', 'tableCell', 'tableCell'],
    ]);
    expect(look(page)).toEqual(before);
  });

  test.each([
    [
      'below the last row',
      target,
      'three',
      '| A | B | C |  |\n| :--- | ---: | :---: | - |\n| one | two | 1 | 2 |\n|  |  | 3 | 4 |\n',
    ],
    [
      'below a lone heading',
      '| A | B |\n| :- | -: |',
      'B',
      '| A | 1 | 2 |\n| :- | -: | - |\n|  | 3 | 4 |\n',
    ],
  ])(
    'new cells %s take the alignment of their column and nothing else',
    async (_where, source, first, expected) => {
      const values = await copy('| h | i |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |', cells('1', '4'));
      const page = await pasteInto(source, before(first), values);
      expect(saved(page)).toBe(expected);
      const [, ...rows] = kinds(page);
      const pastedBelow = rows.flatMap((row) => row.slice(-2));
      expect(new Set(pastedBelow)).toEqual(new Set(['tableCell']));
    },
  );

  test('values copied beside merged cells stay in their columns', async () => {
    const source = '| h | i | j |\n| - | - | - |\n| up | | right |\n| a | b | c |\n| d | e | f |';
    const merged = await copy(source, (editor) => {
      cells('up', 'a')(editor);
      const { doc } = editor.state;
      const { $anchorCell } = editor.state.selection as CellSelection;
      const beside = doc.resolve($anchorCell.pos + ($anchorCell.nodeAfter?.nodeSize ?? 0));
      editor.view.dispatch(editor.state.tr.setSelection(new CellSelection($anchorCell, beside)));
      mergeCells(editor.state, editor.view.dispatch);
      cells('a', 'd')(editor);
      mergeCells(editor.state, editor.view.dispatch);
      cells('up', 'f')(editor);
    });
    const page = await pasteInto(
      '| A | B | C |\n| - | - | - |\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |\n| 7 | 8 | 9 |',
      before('1'),
      merged,
    );
    expect(saved(page)).toBe(
      '| A | B | C |\n| - | - | - |\n| up |  | right |\n| a<br />d | b | c |\n|  | e | f |\n',
    );
  });

  test.each<[string, string, Place, string]>([
    ['another table', target, before('two'), '| one | 1. Milk | Ann |\n|  | 2. Bread | Ben |'],
    ['an empty page', '', everything, '| 1. Milk | Ann |\n| - | - |\n| 2. Bread | Ben |'],
  ])('cells that read like a list stay cells in %s', async (_where, source, place, expected) => {
    const list = '| a | b |\n| - | - |\n| 1. Milk | Ann |\n| 2. Bread | Ben |';
    const page = await pasteInto(source, place, await copy(list, cells('1. Milk', 'Ben')));
    expect(saved(page)).toContain(expected);
  });

  test('a selected row repeats and clips copied values before typing continues', async () => {
    const page = await pasteInto(target, cells('one', 'three'), await copiedHeadings());
    await userEvent.keyboard('q');
    expect(saved(page)).toContain('| East | West | Eastq |');
  });

  const readAgain = (editor: Editor) =>
    editor.schema.nodeFromJSON(markdown.parseWithFallback(saved(editor)));

  function shownText(node: Node): string {
    if (node.type.name === 'hardBreak') return '\n';
    const address = node.marks.find(({ type }) => type.name === 'link')?.attrs.href;
    const isItalic = node.marks.some(({ type }) => type.name === 'emphasis');
    const text = isItalic ? `*${node.text}*` : (node.text ?? `{${node.type.name}}`);
    return address ? `[${text}](${address})` : text;
  }

  function shown(doc: Node): string[] {
    const blocks: string[] = [];
    doc.descendants((block, pos) => {
      if (!block.isTextblock) return;
      const $inside = doc.resolve(pos + 1);
      const names = Array.from({ length: $inside.depth }, (_, depth) => $inside.node(depth + 1));
      const path = names.map(({ type }) => type.name).join(' > ');
      blocks.push(`${path}: ${block.children.map(shownText).join('')}`);
    });
    return blocks;
  }

  const component = (name: string, title = '') =>
    `<${name}${title}>\n\n- item inside\n\n</${name}>`;

  test.each<[string, string, Place, string, Place, string]>([
    [
      'a callout with a list, in a list item',
      `${NOTES}\n\n${component('Callout', ' type="tip"')}\n\nTail.`,
      everything,
      '- first\n- second\n- third',
      after('second'),
      'list > listItem > jsxComponent > list > listItem > paragraph: item inside',
    ],
    [
      'an accordion with a list, in a list item',
      `${NOTES}\n\n${component('Accordion', ' title="Fold"')}\n\nTail.`,
      everything,
      '- first\n- second\n- third',
      after('second'),
      'list > listItem > jsxComponent > list > listItem > paragraph: item inside',
    ],
    [
      'a tab with a list, in a list item',
      `${NOTES}\n\n<Tabs>\n${component('Tab', ' title="One"')}\n</Tabs>\n\nTail.`,
      everything,
      '- first\n- second\n- third',
      after('second'),
      'list > listItem > jsxComponent > jsxComponent > list > listItem > paragraph: item inside',
    ],
    [
      'words across a wrapped line, in a heading',
      'alpha one\nbeta two',
      from('one', 'beta'),
      '# Plan for summer',
      before('for'),
      'heading: Plan one\nbetafor summer',
    ],
    [
      'two lines of code, in a heading',
      '```js\nlet a = 1;\nlet b = 2;\n```',
      from('let a', 'b = 2;'),
      '# Plan for summer',
      before('for'),
      'heading: Plan let a = 1;\nlet b = 2;for summer',
    ],
    [
      'code across a wrapped line, in a callout',
      'alpha #tag `one\nbeta` two',
      from('alpha', 'beta'),
      '<Callout type="tip">\n  target\n</Callout>',
      before('target'),
      'jsxComponent > paragraph: alpha {tag} one betatarget',
    ],
    [
      'code across a line wrapped with CRLF, in a callout',
      'alpha `one\r\nbeta` two',
      from('alpha', 'beta'),
      '<Callout type="tip">\n  target\n</Callout>',
      before('target'),
      'jsxComponent > paragraph: alpha one betatarget',
    ],
    [
      'indented code, in a list item',
      `${NOTES}\n\n    let a = 1;\n\nTail.`,
      everything,
      '- first\n- second',
      after('first'),
      'list > listItem > codeBlock: let a = 1;',
    ],
    [
      'an italic word written with underscores, against another word',
      `${NOTES}\n\nalpha _beta_ gamma`,
      from('Note 2 ', 'beta'),
      'target',
      before('target'),
      'paragraph: alpha *beta*target',
    ],
    [
      'the first part of a web address',
      `${NOTES}\n\nRead https://example.com/guide first.`,
      from('Note 2 ', 'https://example'),
      'start\n\n',
      everything,
      'paragraph: Read [https://example](https://example.com/guide)',
    ],
    [
      'part of the name of an embedded file',
      `${NOTES}\n\nSee ![[plan.pdf]] first.`,
      from('plan', 'plan'),
      'start',
      everything,
      'paragraph: [plan](plan.pdf)',
    ],
    [
      'the mark of a footnote whose text was not copied',
      `${NOTES}\n\nAlpha[^1] beta.\n\nMore.\n\n[^1]: The footnote.`,
      from('Note 2 ', 'beta'),
      'start',
      everything,
      'paragraph: Alpha[^1] beta',
    ],
  ])('shows %s, as it was pasted', async (_what, source, select, target, place, expected) => {
    const page = await pasteInto(target, place, await copy(source, select));

    expect(shown(page.state.doc)).toContain(expected);
    expect(shown(readAgain(page))).toEqual(shown(page.state.doc));
  });

  test('shows words across a wrapped line in a table cell without character codes', async () => {
    const clipboard = await copy('alpha one\nbeta two', from('one', 'beta'));

    const page = await pasteInto('| h |\n| - |\n| target |', after('target'), clipboard);

    expect(shown(readAgain(page))).toContain(
      'table > tableRow > tableCell > paragraph: targetone\nbeta',
    );
  });

  test.each([
    ['a picture', '![map](./map.png)'],
    ['a callout', '<Callout type="tip">\n\nSlow.\n\n</Callout>'],
    ['a formula', '$$\nx^2\n$$'],
  ])('holds the words copied around %s and pasted over selected cells', async (_what, block) => {
    const clipboard = await copy(`${NOTES}\n\n${block}\n\nTail words.`, from('Note 2 ', 'Tail'));

    const page = await pasteInto('| h | i |\n| - | - |\n| a | b |', cells('a', 'b'), clipboard);

    expect(readAgain(page).textContent).toContain('Note 3 about the trip.');
  });

  const GUIDE = 'https://example.com/guide';
  const OWN = 'https://example.com/own';
  const LINKED = `${NOTES}\n\nRead [the guide][1] first.\n\n[1]: ${GUIDE}\n\nTail words.`;
  const linked = () => copy(LINKED, from('Note 2 ', 'Tail'));
  const textOf = (editor: Editor) => shown(readAgain(editor)).join('\n');

  test('keeps the address of its own link when a pasted link has the same label', async () => {
    const page = await pasteInto(
      `Our [manual][1].\n\ntarget\n\n[1]: ${OWN}`,
      after('target'),
      await linked(),
    );

    expect(textOf(page)).toContain(`[manual](${OWN})`);
    expect(textOf(page)).toContain(`[the guide](${GUIDE})`);
  });

  test.each([
    ['whose own link has the same label', `[1]: ${OWN}\n\nOur [manual][1].\n\ntarget`],
    ['in a table cell', '| h |\n| - |\n| target |'],
  ])('keeps the address of a link pasted into a page %s', async (_what, target) => {
    const page = await pasteInto(target, after('target'), await linked());

    expect(textOf(page)).toContain(`[the guide](${GUIDE})`);
  });

  test('keeps the address of a link in a paragraph that was copied as a block', async () => {
    const clipboard = await copy(LINKED, blockOf('the guide'));

    const page = await pasteInto('start\n\ntarget', after('target'), clipboard);

    expect(textOf(page)).toContain(`[the guide](${GUIDE})`);
  });

  test('keeps the file of a picture written by label, also where the label names another', async () => {
    const source = `${NOTES}\n\nSee ![map][m] first.\n\n[m]: ./map.png "The way"\n\nTail words.`;
    const clipboard = await copy(source, from('Note 2 ', 'Tail'));

    const page = await pasteInto('[m]: ./own.png\n\ntarget', after('target'), clipboard);

    expect(saved(page)).toContain('See ![map](./map.png "The way") first.');
  });

  test('has no empty quote where only labels were quoted', async () => {
    const source = `${NOTES}\n\nRead [the guide][1] first.\n\n> [1]: ${GUIDE}`;

    const page = await pasteInto('replace me', everything, await copy(source, everything));

    expect(saved(page)).toBe(`${NOTES}\n\nRead [the guide](${GUIDE}) first.\n`);
  });

  test.each<[string, string, Place]>([
    ['a list of labels', `[1]: ${GUIDE}\n\n[2]: ${OWN}`, everything],
    ['one label', `[1]: ${GUIDE}`, (editor) => editor.commands.setNodeSelection(0)],
  ])('holds the addresses of %s that was copied on its own', async (_what, labels, select) => {
    const clipboard = await copy(labels, select);

    const page = await pasteInto('start\n\n', everything, clipboard);

    expect(saved(page)).toBe(`${labels}\n`);
  });
});

describe('what stays behind when only a part is copied', () => {
  test('the words of a callout before the selection', async () => {
    const clipboard = await copy(
      `<Callout type="tip">\n\nSlow down here.\n\n</Callout>\n\n${NOTES}`,
      from('down', 'Note 12'),
    );

    const page = await pasteInto('replace me', everything, clipboard);

    expect(saved(page)).toContain('down here');
    expect(JSON.stringify(page.getJSON())).not.toContain('Slow');
  });

  test('the words after the selection of a callout inside another', async () => {
    const inner = '<Callout type="danger">\n\nInner one two.\n\n</Callout>';
    const clipboard = await copy(
      `${NOTES}\n\n<Callout type="tip">\n\nOuter words.\n\n${inner}\n\n</Callout>`,
      from('Note 1 ', 'one'),
    );

    const page = await pasteInto('replace me', everything, clipboard);

    expect(saved(page)).toContain('Inner one');
    expect(JSON.stringify(page.getJSON())).not.toContain('two');
  });

  test('the tabs after the selected words', async () => {
    const tab = (title: string, words: string) => `<Tab title="${title}">\n\n${words}\n\n</Tab>`;
    const clipboard = await copy(
      `${NOTES}\n\n<Tabs>\n${tab('First', 'Seen words.')}\n${tab('Second', 'Other words.')}\n</Tabs>`,
      from('Note 1 ', 'Seen'),
    );

    const page = await pasteInto('replace me', everything, clipboard);

    expect(saved(page)).toContain('Seen');
    expect(JSON.stringify(page.getJSON())).not.toMatch(/words|Second|Other/);
  });

  test('a comment on a picture and a formula', async () => {
    const clipboard = await copy(
      `${NOTES}\n\nsee ![p](./p.png) and $x$ in #trip here`,
      (editor) => {
        from('Note 1 ', 'here')(editor);
        expect(setCommentThreadMark('thread-1')(editor.state, editor.view.dispatch)).toBe(true);
        from('Note 1 ', 'here')(editor);
      },
    );

    const page = await pasteInto('replace me', everything, clipboard);

    expect(saved(page)).toContain('see ![p](./p.png) and $x$ in #trip here');
    expect(JSON.stringify(page.getJSON())).not.toContain(COMMENT_THREAD_MARK_NAME);
  });
});
