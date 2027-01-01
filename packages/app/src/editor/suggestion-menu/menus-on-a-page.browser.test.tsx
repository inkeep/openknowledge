import type { HeadingEntry } from '@inkeep/openknowledge-core';
import { cleanup, fireEvent } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import type { BrainListing } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { replaceRawBody } from '../../../../server/src/bridge-intake.ts';
import { stubApiRoutes } from '../../../tests/foundation/api-routes.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { createEditorClipboard } from '../clipboard';
import { DOCUMENT_SCROLL_HOST_CLASS } from '../document-scrollports';
import { EditorContent } from '../EditorContent';
import { joinQuickChangesIntoOneUndoStep, textPosition } from '../editor-rig.test-helper';
import { layOutEveryBlock } from '../lay-out-every-block.test-helper';
import { savedMarkdown } from '../page-editor.test-helper';
import {
  appendToParagraph,
  applyRemoteChange,
  buildSeededPatternDProvider,
} from '../pattern-d-provider.test-helper';
import { placePeerCaret } from '../peer-caret.test-helper';
import { buildPatternDConstructorOptions } from '../TiptapEditor';

const { listHeadings, listEntries } = vi.hoisted(() => ({
  listHeadings: vi.fn<(target: string) => Promise<HeadingEntry[]>>(),
  listEntries: vi.fn<() => Promise<BrainListing>>(),
}));
vi.mock('@/lib/document-versions-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document-versions-client')>()),
  listWikiLinkTargetHeadings: listHeadings,
}));
vi.mock('@/lib/brain-listing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-listing')>()),
  listBrainEntries: listEntries,
}));

beforeEach(() => {
  setAdvertisedServerCapabilities({ linkGraph: false });
  listEntries.mockResolvedValue(
    listingOf(
      ['Alpha', 'Alto'].map((title) => ({
        kind: 'document',
        documentPath: `menu-${title.toLowerCase()}.md`,
        docExt: '.md',
        title,
      })),
    ),
  );
});

afterEach(() => {
  cleanup();
  __resetServerCapabilitiesStoreForTests();
  __resetDocumentListInflightForTests();
  listHeadings.mockReset();
  listEntries.mockReset();
  vi.unstubAllGlobals();
});

const popup = () => document.querySelector('[data-suggestion-popup]');
const options = () =>
  page
    .getByRole('option')
    .elements()
    .map((option) => option.textContent);
const twoFrames = () =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

async function openPage(markdown: string, caretAfter: string) {
  await page.viewport(1000, 800);
  const { ydoc, provider, cleanup } = buildSeededPatternDProvider('menus', (doc) =>
    replaceRawBody(doc, markdown),
  );
  const editor = new Editor(
    buildPatternDConstructorOptions({
      provider,
      clipboard: createEditorClipboard({}),
      ctorStart: 0,
    }),
  );
  editor.mount(document.createElement('div'));
  onTestFinished(() => {
    editor.destroy();
    cleanup();
  });
  renderWithI18n(
    <>
      <div
        className={DOCUMENT_SCROLL_HOST_CLASS}
        data-testid="editor-scroll-container"
        style={{ width: 900, height: 700, overflowY: 'auto' }}
      >
        <EditorContent editor={editor} style={{ maxWidth: 800 }} />
      </div>
      <p>Outside the page</p>
    </>,
  );
  const note = editor.view.dom;
  const pane = page.getByTestId('editor-scroll-container').element() as HTMLElement;
  const putCaretAfter = async (text: string) => {
    editor.commands.setTextSelection(textPosition(editor, text) + text.length);
    editor.view.focus();
    await expect.poll(() => editor.view.hasFocus()).toBe(true);
  };
  await putCaretAfter(caretAfter);
  return {
    editor,
    note,
    pane,
    putCaretAfter,
    somebodyElse: (change: (page: Y.XmlFragment) => void) =>
      applyRemoteChange(ydoc, (theirs) => change(theirs.getXmlFragment('default'))),
    async somebodyElsePutsTheirCaretAfter(text: string) {
      placePeerCaret({ editor, provider }, text);
      await expect
        .poll(() => document.querySelector('.collaboration-cursor__caret'))
        .not.toBeNull();
    },
  };
}

const THREE_LINES = 'Before line.\n\nTarget line.\n\nAfter line.\n';

function wordsOf(page: Y.XmlFragment, paragraph: number): Y.XmlText {
  const block = page.get(paragraph);
  const words = block instanceof Y.XmlElement ? block.get(0) : undefined;
  if (!(words instanceof Y.XmlText)) throw new Error(`no text in paragraph ${paragraph}`);
  return words;
}

test('somebody else typing around an open menu leaves it and its highlighted item alone, and Enter picks that item', async () => {
  const { editor, note, somebodyElse, somebodyElsePutsTheirCaretAfter } = await openPage(
    THREE_LINES,
    'Target line.',
  );
  await userEvent.keyboard(' [[[[menu-');
  await expect.poll(options).toHaveLength(3);
  await userEvent.keyboard('{ArrowDown}');
  const highlighted = page.getByRole('option', { selected: true });
  await expect.element(highlighted).toMatchTextContent('Alto');

  await somebodyElsePutsTheirCaretAfter('Before line.');
  await twoFrames();
  await expect.element(highlighted).toMatchTextContent('Alto');

  somebodyElse((theirs) => {
    appendToParagraph(theirs, 0, ' From a peer.');
    const line = new Y.XmlElement('paragraph');
    line.insert(0, [new Y.XmlText('Their new line.')]);
    theirs.insert(1, [line]);
  });
  somebodyElse((theirs) => wordsOf(theirs, 2).insert('Target'.length, 'ed'));
  await expect.poll(() => note.textContent).toContain('Targeted line. [[menu-');
  await twoFrames();

  await expect.element(highlighted).toMatchTextContent('Alto');
  await userEvent.keyboard('{Enter}');
  await expect
    .poll(() => savedMarkdown(editor))
    .toBe(
      'Before line. From a peer.\n\nTheir new line.\n\nTargeted line. [[menu-alto]]\n\nAfter line.\n',
    );
});

test('a menu dismissed with Escape stays closed while somebody else types and the word goes on', async () => {
  const { note, somebodyElse, somebodyElsePutsTheirCaretAfter } = await openPage(
    THREE_LINES,
    'Target line.',
  );
  await userEvent.keyboard(' [[[[menu-');
  await expect.poll(options).toHaveLength(3);
  await userEvent.keyboard('{Escape}');
  await expect.poll(popup).toBeNull();

  await somebodyElsePutsTheirCaretAfter('Before line.');
  await twoFrames();
  expect(popup()).toBeNull();

  somebodyElse((theirs) => appendToParagraph(theirs, 0, ' From a peer.'));
  await expect.poll(() => note.textContent).toContain('From a peer.');
  await userEvent.keyboard('a');
  await expect.poll(() => note.textContent).toContain('[[menu-a');
  await twoFrames();

  expect(popup()).toBeNull();
});

test('a hash inside an open wiki link leaves only the heading menu and Enter picks its heading', async () => {
  listHeadings.mockResolvedValue([{ level: 2, text: 'Tasks #release', slug: 'tasks-release' }]);
  const { editor, note } = await openPage(THREE_LINES, 'Target line.');
  await userEvent.keyboard(' [[[[menu-alpha#Tasks #rel');
  const heading = page.getByRole('option', { name: /Tasks #release/, selected: true });
  await expect.element(heading).toBeVisible();
  await expect.poll(() => note.getAttribute('aria-activedescendant')).toBe(heading.element().id);
  expect(document.querySelectorAll('[data-suggestion-popup]')).toHaveLength(1);

  await userEvent.keyboard('{Enter}');
  await expect
    .poll(() => savedMarkdown(editor))
    .toContain('Target line. [[menu-alpha#tasks-release]]');
});

test('typing on in a draft wiki link or a plain hash that the caret returns to opens only the menu for that place', async () => {
  listHeadings.mockResolvedValue([{ level: 2, text: 'Tasks #release', slug: 'tasks-release' }]);
  const { putCaretAfter } = await openPage(THREE_LINES, 'Before line.');
  const popups = () =>
    [...document.querySelectorAll<HTMLElement>('[data-suggestion-popup]')].map(
      (shown) => shown.dataset.suggestionPopup,
    );
  await userEvent.keyboard(' #plan');
  await expect.poll(popups).toEqual(['tag-suggestion']);
  await putCaretAfter('Target line.');
  await userEvent.keyboard(' [[[[menu-alpha#Tasks #rel');
  await expect.poll(popups).toEqual(['wiki-link-suggestion']);

  await putCaretAfter('#plan');
  await userEvent.keyboard('s');
  await expect.poll(popups).toEqual(['tag-suggestion']);
  await putCaretAfter('#rel');
  await userEvent.keyboard('e');
  await expect.poll(popups).toEqual(['wiki-link-suggestion']);
});

test('Escape closes heading suggestions without opening the tag menu', async () => {
  listHeadings.mockResolvedValue([{ level: 2, text: 'Tasks #release', slug: 'tasks-release' }]);
  await openPage(THREE_LINES, 'Target line.');
  await userEvent.keyboard(' [[[[menu-alpha#Tasks #rel');
  await expect.element(page.getByRole('listbox', { name: 'Heading suggestions' })).toBeVisible();

  await userEvent.keyboard('{Escape}');
  expect(popup()).toBeNull();
});

test('after Escape dismisses a wiki link, a hash opens the tag menu', async () => {
  const { note } = await openPage(THREE_LINES, 'Target line.');
  await userEvent.keyboard(' [[[[menu-');
  await expect.poll(options).toHaveLength(3);
  await userEvent.keyboard('{Escape}');
  await expect.poll(popup).toBeNull();

  await userEvent.keyboard(' #rel');
  await expect
    .element(page.getByRole('listbox', { name: 'Tag suggestions' }))
    .toMatchTextContent('rel');
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => note.querySelector('[data-tag="rel"]')).not.toBeNull();
});

test('Enter picks the page behind @ when somebody else has added words behind it', async () => {
  const { editor, somebodyElse } = await openPage('Ask\n', 'Ask');
  await userEvent.keyboard(' @alto');
  await expect.poll(options).not.toEqual([]);
  somebodyElse((page) => {
    const line = wordsOf(page, 0);
    line.insert(line.length, ' today');
  });
  await expect.poll(() => savedMarkdown(editor)).toBe('Ask @alto today\n');

  await userEvent.keyboard('{Enter}');

  await expect.poll(() => savedMarkdown(editor)).toBe('Ask [Alto](./menu-alto.md)  today\n');
});

test('undoing a pick on a shared page brings the typed text back and no menu', async () => {
  const { editor, note } = await openPage(THREE_LINES, 'Target line.');
  await userEvent.keyboard(' [[[[menu-');
  await expect.poll(options).toHaveLength(3);
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => savedMarkdown(editor)).toContain('Target line. [[menu-alpha]]');

  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  await expect.poll(() => note.textContent).toContain('Target line. [[menu-');
  await twoFrames();

  expect(popup()).toBeNull();
});

test.each([
  { typed: '[[[[roadmap', loads: 'the pages', saved: '[[roadmap]]' },
  { typed: '#roadmap', loads: 'the tags', saved: '#roadmap' },
])(
  'Enter after $typed links or tags it while $loads still load, and adds nothing else',
  async ({ typed, saved }) => {
    const never = Promise.withResolvers<never>();
    __resetServerCapabilitiesStoreForTests();
    listEntries.mockReturnValue(never.promise);
    stubApiRoutes({ '/v1/brains/local/tags': () => never.promise });
    const { editor } = await openPage('Start.\n', 'Start.');
    await userEvent.keyboard(`{Enter}${typed}`);
    await expect.element(page.getByRole('status')).toMatchTextContent('Loading');
    expect(options()).toEqual([]);

    await userEvent.keyboard('{Enter}');

    await expect.poll(() => savedMarkdown(editor)).toBe(`Start.\n\n${saved}\n`);
  },
);

test('End after an existing @name leaves Enter free to start the next task', async () => {
  const { editor, putCaretAfter } = await openPage('- [ ] Review @alpha\n\nDraft\n', 'Draft');
  await userEvent.keyboard(' @al');
  await expect.poll(options).toHaveLength(2);

  await putCaretAfter('Review');
  await userEvent.keyboard('{End}');
  await twoFrames();
  expect(popup()).toBeNull();
  await userEvent.keyboard('{Enter}Follow up');

  await expect
    .poll(() => savedMarkdown(editor))
    .toBe('- [ ] Review @alpha\n- [ ] Follow up\n\nDraft @al\n');
});

test.each([
  { name: '/table', between: ' ' },
  { name: '@alpha', between: ' ' },
  { name: '[[alpha', between: ' ' },
  { name: '@alpha', between: '\n\n' },
])(
  'deleting "$between" between $name and the next word leaves Enter free to split the line',
  async ({ name, between }) => {
    const { editor, putCaretAfter } = await openPage(`New ${name}${between}today\n`, 'New');
    await putCaretAfter('today');
    await userEvent.keyboard(`${'{ArrowLeft}'.repeat('today'.length)}{Backspace}`);
    await expect.poll(() => savedMarkdown(editor)).toBe(`New ${name}today\n`);
    await twoFrames();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => savedMarkdown(editor)).toBe(`New ${name}\n\ntoday\n`);
  },
);

test.each([
  { name: '@alpha', behind: ' today' },
  { name: '/table', behind: ' today' },
  { name: '@alpha', behind: '\n\ntoday' },
  { name: '@alpha', behind: '\n\nor @alto' },
  { name: '@alpha', behind: '\\\ntoday' },
  { name: '[[alpha', behind: '\\\ntoday' },
  { name: '@alpha', behind: '.' },
])(
  'deleting "$behind", marked behind $name, leaves Enter free to start a line',
  async ({ name, behind }) => {
    const { editor, putCaretAfter } = await openPage(`New ${name}${behind}\n`, 'New');
    await putCaretAfter(name);
    const { doc, selection } = editor.state;
    editor.commands.setTextSelection({ from: selection.from, to: doc.content.size - 1 });
    await userEvent.keyboard('{Backspace}');
    await expect.poll(() => savedMarkdown(editor)).toBe(`New ${name}\n`);
    await twoFrames();
    await userEvent.keyboard('{Enter}Next');

    await expect.poll(() => savedMarkdown(editor)).toBe(`New ${name}\n\nNext\n`);
  },
);

test.each([
  { old: '@alpx', how: 'Backspace at its end', keys: '{Backspace}', offers: 'Alpha' },
  { old: '[[alpx', how: 'Backspace at its end', keys: '{Backspace}', offers: 'Alpha' },
  {
    old: '@alpx',
    how: 'Delete before it',
    moves: '{ArrowLeft}',
    keys: '{Delete}',
    offers: 'Alpha',
  },
  {
    old: '@alpxy',
    how: 'Backspace over both marked letters',
    marked: 'xy',
    keys: '{Backspace}',
    offers: 'Alpha',
  },
  {
    old: '/code bloc',
    how: 'Backspace over its marked second word',
    marked: ' bloc',
    keys: '{Backspace}',
    offers: 'Code Block',
  },
  {
    old: '\\#team/roadmap',
    how: 'Backspace over its marked second part',
    marked: '/roadmap',
    keys: '{Backspace}',
    offers: 'team',
  },
])(
  'letters taken out of an old $old offer $offers again: $how',
  async ({ old, moves = '', marked = '', keys, offers }) => {
    const { editor, putCaretAfter } = await openPage(`Ask ${old}\n\nDraft\n`, 'Draft');
    await putCaretAfter('Ask');
    await userEvent.keyboard(`{End}${moves}`);
    await twoFrames();
    const { to } = editor.state.selection;
    editor.commands.setTextSelection({ from: to - marked.length, to });
    await twoFrames();
    expect(popup()).toBeNull();

    await userEvent.keyboard(keys);

    await expect.element(page.getByRole('option', { selected: true })).toMatchTextContent(offers);
  },
);

test.each(['First', 'Last'])(
  'removing the block %s opens no menu at an old name that holds the cursor',
  async (text) => {
    const { editor, note } = await openPage('First\n\nAsk @alpha\n\nLast\n', '@alpha');
    const from = textPosition(editor, text) - 1;

    editor.commands.deleteRange({ from, to: from + text.length + 2 });

    await expect.poll(() => note.textContent).not.toContain(text);
    await twoFrames();
    expect(popup()).toBeNull();
  },
);

test.each(['@alpha', '[[alpha'])(
  'moving the list item that ends in an old %s up leaves Enter free to start the next item',
  async (name) => {
    const { editor } = await openPage(`- A\n- B ${name}\n`, name);
    await userEvent.keyboard('{ControlOrMeta>}{Shift>}{ArrowUp}{/Shift}{/ControlOrMeta}');
    await expect.poll(() => savedMarkdown(editor)).toBe(`- B ${name}\n- A\n`);
    await twoFrames();
    await userEvent.keyboard('{Enter}Next');

    await expect.poll(() => savedMarkdown(editor)).toBe(`- B ${name}\n- Next\n- A\n`);
  },
);

test('deleting the last block, selected as a whole, leaves Enter free behind the old [[name above', async () => {
  const { editor } = await openPage('Ask [[alpha\n\nLast\n', 'Last');
  editor.commands.setNodeSelection(textPosition(editor, 'Last') - 1);
  await userEvent.keyboard('{Delete}');
  await expect.poll(() => savedMarkdown(editor)).toBe('Ask [[alpha\n');
  await twoFrames();
  await userEvent.keyboard('{Enter}Next');

  await expect.poll(() => savedMarkdown(editor)).toBe('Ask [[alpha\n\nNext\n');
});

test('a / typed over the whole selected page opens the commands', async () => {
  const { editor } = await openPage('First\n\nSecond\n', 'First');
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}/');

  await expect.poll(options).not.toEqual([]);
  expect(editor.getText()).toBe('/');
});

test.each([
  { where: 'above the table a page begins with', markdown: '| A |\n| --- |\n| b |\n', at: 0 },
  { where: 'below the divider a page ends with', markdown: 'A\n\n---\n', at: 4 },
])('a / typed $where, where there is no line yet, opens the commands', async ({ markdown, at }) => {
  const { editor } = await openPage(markdown, 'A');
  const gap = new GapCursor(editor.state.doc.resolve(at));
  editor.view.dispatch(editor.state.tr.setSelection(gap));
  await userEvent.keyboard('/');

  await expect.poll(options).not.toEqual([]);
});

test('a / typed over a selection from a list item into the paragraph below opens the commands', async () => {
  const { editor } = await openPage('- First item\n\nSecond line\n', 'First');
  editor.commands.setTextSelection({
    from: textPosition(editor, ' item') + 1,
    to: textPosition(editor, ' line'),
  });
  await userEvent.keyboard('/');

  await expect.poll(options).not.toEqual([]);
  expect(savedMarkdown(editor)).toBe('- First / line\n');
});

test('Undo that leads back to an earlier @name leaves Enter free to split the line', async () => {
  const { editor } = await openPage('Ask @alto\n', 'Ask @alto');
  joinQuickChangesIntoOneUndoStep(editor);
  await userEvent.keyboard(' or @al');
  await expect.poll(options).toHaveLength(2);

  editor.commands.undo();
  await expect.poll(() => savedMarkdown(editor)).toBe('Ask @alto\n');
  await twoFrames();
  expect(popup()).toBeNull();
  await userEvent.keyboard('{Enter}Next');

  await expect.poll(() => savedMarkdown(editor)).toBe('Ask @alto\n\nNext\n');
});

test('moving within a typed name keeps suggestions, moving to another waits for typing', async () => {
  const { putCaretAfter } = await openPage('- First\n- Review @al\n\nDraft\n', 'Draft');
  await userEvent.keyboard(' @alp');
  await expect.poll(options).toHaveLength(1);
  await userEvent.keyboard('{ArrowLeft}');
  await expect.poll(options).toHaveLength(2);

  await putCaretAfter('Review @al');
  await twoFrames();
  expect(popup()).toBeNull();
  await userEvent.keyboard('{Tab}');
  await twoFrames();
  expect(popup()).toBeNull();
  await userEvent.keyboard('p');
  await expect.element(page.getByRole('option', { selected: true })).toMatchTextContent('Alpha');
});

test('Space makes the typed tag even when a longer tag is highlighted', async () => {
  __resetServerCapabilitiesStoreForTests();
  stubApiRoutes({
    '/v1/brains/local/tags': () =>
      Response.json({ items: [{ name: 'cedar', count: 3, isLeaf: true }], nextCursor: null }),
  });
  const { editor, note } = await openPage('Plant\n', 'Plant');
  await userEvent.keyboard(' #ced');
  await expect
    .element(page.getByRole('option', { selected: true }).getByText('cedar', { exact: true }))
    .toBeVisible();
  await userEvent.keyboard(' today');

  expect(savedMarkdown(editor)).toBe('Plant #ced today\n');
  expect(note.querySelectorAll('[data-tag="ced"]')).toHaveLength(1);
});

test.each([
  [
    'bold',
    'Plant',
    'Plant',
    ' {ControlOrMeta>}b{/ControlOrMeta}#garden',
    'Plant **\\#garden today**',
  ],
  [
    'italic',
    'Plant',
    'Plant',
    ' {ControlOrMeta>}i{/ControlOrMeta}#garden',
    'Plant *\\#garden today*',
  ],
  ['continued bold', '**Plant**', 'Plant', ' #garden', '**Plant \\#garden today**'],
  [
    'link',
    '[team tail](https://example.org)',
    'team',
    ' #garden',
    '[team \\#garden today tail](https://example.org)',
  ],
  ['escaped hash', 'Plant \\#garden', 'garden', '', 'Plant \\#garden today'],
])('Space keeps the text and its formatting in %s', async (_, markdown, caret, keys, saved) => {
  const { editor } = await openPage(`${markdown}\n`, caret);
  await userEvent.keyboard(`${keys} today`);
  expect(savedMarkdown(editor)).toBe(`${saved}\n`);
});

test('a Space that an input method uses to pick a word (key code 229) makes no tag', async () => {
  const { editor, note } = await openPage('Plant\n', 'Plant');
  await userEvent.keyboard(' #cedar');
  await expect.poll(popup).not.toBeNull();
  expect(fireEvent.keyDown(note, { key: ' ', keyCode: 229 })).toBe(true);
  expect(savedMarkdown(editor)).toBe('Plant \\#cedar\n');

  await userEvent.keyboard(' today');
  expect(savedMarkdown(editor)).toBe('Plant #cedar today\n');
});

test('Undo takes back the tag and its space together and leaves the typed letters', async () => {
  const { editor, note } = await openPage('Start.\n', 'Start.');
  await userEvent.keyboard('{Enter}#trees/oak ');
  await expect.poll(() => note.querySelectorAll('[data-tag="trees/oak"]').length).toBe(1);

  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(editor.state.doc.lastChild?.textContent).toBe('#trees/oak');
  await userEvent.keyboard(' today');
  expect(savedMarkdown(editor)).toBe('Start.\n\n\\#trees/oak today\n');
});

test('Escape keeps a typed tag as text when a space follows, even after revisiting it', async () => {
  const { editor, putCaretAfter } = await openPage('Plant\n', 'Plant');
  await userEvent.keyboard(' #cedar');
  await expect.poll(popup).not.toBeNull();
  await userEvent.keyboard('{Escape} and #maple today');
  expect(savedMarkdown(editor)).toBe('Plant \\#cedar and #maple today\n');
  await putCaretAfter('Plant');
  await putCaretAfter('cedar');
  await userEvent.keyboard('s tree');
  expect(savedMarkdown(editor)).toBe('Plant \\#cedars tree and #maple today\n');
});

const MENUS = [
  { typed: '/quo', next: 't', more: 'e' },
  { typed: '@men', next: 'u', more: '-' },
  { typed: '#pla', next: 'n', more: 's' },
  { typed: '[[men', next: 'u', more: '-' },
];

test.each(MENUS)(
  'pasting $typed opens no menu, typing on opens it, a press elsewhere closes it, typing on brings it back with its items, and Escape closes it',
  async ({ typed, next, more }) => {
    const { note, putCaretAfter } = await openPage(THREE_LINES, 'Target line.');
    await userEvent.keyboard('{Enter}');
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', typed);
    note.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
    await expect.poll(() => note.textContent).toContain(typed);
    await twoFrames();
    expect(popup()).toBeNull();

    await userEvent.keyboard(next);
    await expect.poll(popup).not.toBeNull();
    await expect.poll(options).not.toEqual([]);

    await userEvent.click(page.getByText('Outside the page'));
    await expect.poll(popup).toBeNull();
    await putCaretAfter(typed + next);
    await twoFrames();
    expect(popup()).toBeNull();
    await userEvent.keyboard(more);
    await expect.poll(popup).not.toBeNull();
    await expect.poll(options).not.toEqual([]);
    await userEvent.keyboard('{Escape}');
    await expect.poll(popup).toBeNull();
  },
);

test('a list that arrives after a small loading box moves to the side with room, at each opening', async () => {
  layOutEveryBlock();
  const lines = Array.from({ length: 60 }, (_, index) => `Line ${index}.`).join('\n\n');
  const { editor, pane, putCaretAfter } = await openPage(lines, 'Line 30.');
  const caretTop = () => editor.view.coordsAtPos(editor.state.selection.from).top;
  const caretStaysAt = pane.getBoundingClientRect().bottom - 100;
  const box = () => popup()?.getBoundingClientRect() ?? new DOMRect();

  for (const line of ['Line 30.', 'Line 40.']) {
    const headings = Promise.withResolvers<HeadingEntry[]>();
    listHeadings.mockReturnValue(headings.promise);
    await putCaretAfter(line);
    pane.scrollTop += caretTop() - caretStaysAt;
    await userEvent.keyboard(' [[[[menu-parts#');
    await expect.element(page.getByRole('status')).toMatchTextContent('Loading headings');
    expect(box().top, line).toBeGreaterThan(caretTop());
    expect(Math.abs(caretTop() - caretStaysAt), line).toBeLessThan(2);

    headings.resolve(
      Array.from({ length: 12 }, (_, at) => ({ level: 2, text: `Part ${at}`, slug: `part-${at}` })),
    );
    await expect.poll(options).toHaveLength(8);

    await expect.poll(() => box().height, { message: line }).toBeGreaterThan(200);
    expect(box().bottom, line).toBeLessThanOrEqual(caretTop());
    expect(box().top, line).toBeGreaterThanOrEqual(pane.getBoundingClientRect().top);
    await userEvent.keyboard('{Escape}');
    await expect.poll(popup).toBeNull();
  }
});
