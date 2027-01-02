import { Compartment, EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { HTML_MAX_BYTES } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import { Editor } from '@tiptap/core';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { markdownSourceCollab } from '@/components/text-source-collab';
import {
  composerMentionExtensions,
  serializeComposerContent,
} from '../composer-mention/composer-mention';
import { joinQuickChangesIntoOneUndoStep, textPosition } from '../editor-rig.test-helper';
import { createNestedCMExtensions } from '../extensions/nested-cm-extensions';
import { markdownSourceModeSetup } from '../source-mode-setup';
import {
  dispatchClipboardEvent,
  mountClipboardEditor,
  markdown as pageMarkdown,
} from './clipboard-editor.test-helper';
import { OK_INTERNAL_CLIPBOARD_MIME, OK_INTERNAL_TEXT_MIME } from './comment-scrub';
import { createSourceClipboardExtension, pasteIntoMarkdownDraft } from './source-clipboard';

function openMarkdown(source: string, selection: { anchor: number; head?: number }) {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('source');
  ytext.insert(0, source);
  const undoManager = new Y.UndoManager(ytext, { captureTimeout: Number.POSITIVE_INFINITY });
  const view = new EditorView({
    doc: ytext.toString(),
    selection: EditorSelection.single(selection.anchor, selection.head ?? selection.anchor),
    extensions: [
      markdownSourceModeSetup,
      ...createNestedCMExtensions({
        themeCompartment: new Compartment(),
        wordWrapCompartment: new Compartment(),
        wordWrap: true,
        resolvedTheme: 'light',
      }),
      markdownSourceCollab(ytext, undoManager),
      createSourceClipboardExtension(),
    ],
    parent: document.body.appendChild(document.createElement('div')),
  });
  onTestFinished(() => {
    view.destroy();
    ydoc.destroy();
  });
  view.focus();
  return { view, ytext, undoManager };
}

function send(view: EditorView, kind: 'copy' | 'cut' | 'paste', clipboardData: DataTransfer): void {
  view.contentDOM.dispatchEvent(
    new ClipboardEvent(kind, { clipboardData, bubbles: true, cancelable: true }),
  );
}

function clipboardWith(data: Readonly<Record<string, string>>): DataTransfer {
  const clipboard = new DataTransfer();
  for (const [type, value] of Object.entries(data)) clipboard.setData(type, value);
  return clipboard;
}

const everything = (source: string) => ({ anchor: 0, head: source.length });

function typedBehindPaste(page: string, clipboard: DataTransfer): string {
  const [before = '', marked = '', after = ''] = page.split('‸');
  const { view, ytext } = openMarkdown(before + marked + after, {
    anchor: before.length,
    head: before.length + marked.length,
  });
  send(view, 'paste', clipboard);
  view.dispatch(view.state.replaceSelection('|'));
  return ytext.toString();
}

const RAIL = 'https://a.example/rail';

test.each([
  ['a word', 'Ask ‸Old‸ today', `Ask [Old](${RAIL})| today`],
  ['a word marked with its blank', 'Ask ‸Old ‸today', `Ask [Old](${RAIL})| today`],
  ['a bold word', 'Ask **‸Old‸** today', `Ask **[Old](${RAIL})|** today`],
  ['a command between backticks', 'Run ‸`make`‸ today', `Run [\`make\`](${RAIL})| today`],
  ['the word behind a link', '[Docs](/docs)‸Old‸', `[Docs](/docs)[Old](${RAIL})|`],
  [
    'a cell',
    '| a | b |\n| - | - |\n| ‸Old‸ | x |',
    `| a | b |\n| - | - |\n| [Old](${RAIL})| | x |`,
  ],
  ['a to-do with its box', '‸- [ ] Old‸\n- [x] Paid', `- [ ] [Old](${RAIL})|\n- [x] Paid`],
  ['a to-do and its line end', '‸- [ ] Old\n‸- [x] Paid', `- [ ] [Old](${RAIL})|\n- [x] Paid`],
  ['a heading and its line end', '‸## Old\n‸Next', `## [Old](${RAIL})|\nNext`],
  ['a heading with closing signs', '‸## Old ##\n‸Next', `## [Old](${RAIL})| ##\nNext`],
  ['an underlined heading', '‸Old\n---\n‸Next', `[Old](${RAIL})|\n---\nNext`],
  ['a word behind a key', 'Hit <kbd>K</kbd> or ‸Old‸', `Hit <kbd>K</kbd> or [Old](${RAIL})|`],
  ['a word behind a tag in code', 'Use `<kbd>` for ‸Old‸', `Use \`<kbd>\` for [Old](${RAIL})|`],
  ['a word behind an anchor', '<a id="top" /> ‸Old‸', `<a id="top" /> [Old](${RAIL})|`],
  [
    'a word of a callout behind a tag in code',
    '<Callout>\nHit `<kbd>` for ‸Old‸\n</Callout>',
    `<Callout>\nHit \`<kbd>\` for [Old](${RAIL})|\n</Callout>`,
  ],
  [
    'a word of a callout',
    '<Callout>\n‸Old‸ plan\n</Callout>',
    `<Callout>\n[Old](${RAIL})| plan\n</Callout>`,
  ],
])('an address pasted over %s links the words, and typing goes on behind them', (...row) => {
  const [_where, page, markdown] = row;
  expect(typedBehindPaste(page, clipboardWith({ 'text/plain': RAIL }))).toBe(markdown);
});

test.each([
  ['code between backticks', 'Run `‸old‸` today', `Run \`${RAIL}|\` today`],
  ['another address', 'See ‸https://b.example‸ today', `See ${RAIL}| today`],
  ['the address of a link', '[Docs](‸https://b.example‸)', `[Docs](${RAIL}|)`],
  ['a property', '---\nsource: ‸old‸\n---\n\nPlan', `---\nsource: ${RAIL}|\n---\n\nPlan`],
  [
    'a value in a tag',
    '<Card href="‸old‸">\nPlan\n</Card>',
    `<Card href="${RAIL}|">\nPlan\n</Card>`,
  ],
  ['half of a bold word', 'Ask ‸the **o‸ld** one', `Ask ${RAIL}|ld** one`],
  ['two items', '‸- One\n- Two\n‸- Three', `${RAIL}|\n- Three`],
  ['a closed heading and the line below', '‸## Old ##\nNext‸', `${RAIL}|`],
  ['a key', 'Hit <kbd>‸Old‸</kbd> now', `Hit <kbd>${RAIL}|</kbd> now`],
  [
    'the words of an HTML link',
    'See <a href="/docs">‸Old‸</a>',
    `See <a href="/docs">${RAIL}|</a>`,
  ],
  [
    'the words of an HTML link without quotes',
    'See <a href=/docs/>‸Old‸</a>',
    `See <a href=/docs/>${RAIL}|</a>`,
  ],
  [
    'another one in preformatted HTML',
    '<pre>\ncurl ‸https://b.example‸ -o x\n</pre>',
    `<pre>\ncurl ${RAIL}| -o x\n</pre>`,
  ],
])('an address pasted over %s takes its place', (_where, page, markdown) => {
  expect(typedBehindPaste(page, clipboardWith({ 'text/plain': RAIL }))).toBe(markdown);
});

test.each<[string, string, [number, number][], string]>([
  [
    'two words',
    'Old and new',
    [
      [0, 3],
      [8, 11],
    ],
    `[Old](${RAIL})| and [new](${RAIL})|`,
  ],
  [
    'two halves of a word',
    'byebye',
    [
      [0, 3],
      [3, 6],
    ],
    `[bye](${RAIL})|[bye](${RAIL})|`,
  ],
  [
    'a word and code',
    'Old or `old`',
    [
      [0, 3],
      [8, 11],
    ],
    `[Old](${RAIL})| or \`${RAIL}|\``,
  ],
  [
    'the end of a line and of a code block',
    'See old\nand more\n\n~~~\ncode old\n~~~',
    [
      [4, 8],
      [27, 31],
    ],
    `See [old](${RAIL})|\nand more\n\n~~~\ncode ${RAIL}|\n~~~`,
  ],
])('an address pasted over %s marked at once links each that can be a link', (...row) => {
  const [_what, page, marked, markdown] = row;
  const { view, ytext } = openMarkdown(page, { anchor: 0 });
  const ranges = marked.map(([from, to]) => EditorSelection.range(from, to));
  view.dispatch({ selection: EditorSelection.create(ranges) });

  send(view, 'paste', clipboardWith({ 'text/plain': RAIL }));
  view.dispatch(view.state.replaceSelection('|'));

  expect(ytext.toString()).toBe(markdown);
});

test.each([
  ['a sentence', 'Ask ‸Old‸ today', 'Ask [Old](https://a.example/?q=a|b)| today'],
  [
    'a cell',
    '| a | b |\n| - | - |\n| ‸Old‸ | x |',
    '| a | b |\n| - | - |\n| [Old](https://a.example/?q=a\\|b)| | x |',
  ],
])('an address with a bar in it stays whole in %s', (_where, page, markdown) => {
  const copied = clipboardWith({ 'text/plain': 'https://a.example/?q=a|b' });
  expect(typedBehindPaste(page, copied)).toBe(markdown);
});

test('an address copied together with a hidden note brings the note', () => {
  const markdown = `${RAIL} %%draft%%`;
  const copied = clipboardWith({ 'text/plain': RAIL, [OK_INTERNAL_CLIPBOARD_MIME]: markdown });
  expect(typedBehindPaste('Ask ‸Old‸ today', copied)).toBe(`Ask ${markdown}| today`);
});

test('an address pasted with Shift held takes the place of the words', async () => {
  const { view, ytext } = openMarkdown('Ask Old today', { anchor: 4, head: 7 });
  await userEvent.keyboard('{Shift>}');

  send(view, 'paste', clipboardWith({ 'text/plain': RAIL }));
  await userEvent.keyboard('{/Shift}');

  expect(ytext.toString()).toBe(`Ask ${RAIL} today`);
});

test('an address with words behind it is pasted as the text it is', () => {
  const copied = clipboardWith({ 'text/plain': `${RAIL} leaves at nine` });
  expect(typedBehindPaste('Ask ‸Old‸ today', copied)).toBe(`Ask ${RAIL} leaves at nine| today`);
});

test('an address with one bracket in it stays whole in the link', () => {
  const copied = clipboardWith({ 'text/plain': 'https://a.example/rail)x' });
  expect(typedBehindPaste('Ask ‸Old‸ today', copied)).toBe(
    'Ask [Old](https://a.example/rail\\)x)| today',
  );
});

test.each([
  ['a line and its end', '‸Old\n‸## Next', 'New|\n## Next'],
  ['two lines and their end', '‸- One\n- Two\n‸- Three', 'New|\n- Three'],
  ['the words of an item and its line end', '- ‸Old\n‸- Next', '- New|\n- Next'],
  ['the last line', 'One\n‸Two\n‸', 'One\nNew|\n'],
  ['an empty line and its end', 'One\n‸\n‸Two', 'One\nNew|\nTwo'],
  ['a line of code and its end', '```sh\n‸old\n‸make\n```', '```sh\nNew|\nmake\n```'],
])('text pasted over %s leaves the line below alone', (_where, page, markdown) => {
  expect(typedBehindPaste(page, clipboardWith({ 'text/plain': 'New' }))).toBe(markdown);
});

test.each([
  ['one line', '- New', '- New\n- Two\n- New\n- Four'],
  ['a line for each', '- A\n- B', '- A\n- Two\n- B\n- Four'],
  ['three lines', '- A\n- B\n- C', '- A\n- B\n- C\n- Two\n- A\n- B\n- C\n- Four'],
])('%s pasted over two marked lines leaves the end of each', (_what, plain, markdown) => {
  const { view, ytext } = openMarkdown('- One\n- Two\n- Three\n- Four', { anchor: 0 });
  const lines = [EditorSelection.range(0, 6), EditorSelection.range(12, 20)];
  view.dispatch({ selection: EditorSelection.create(lines) });

  send(view, 'paste', clipboardWith({ 'text/plain': plain }));

  expect(ytext.toString()).toBe(markdown);
});

test('a line end marked alone gives way to what is pasted', () => {
  expect(typedBehindPaste('One‸\n‸Two', clipboardWith({ 'text/plain': ', ' }))).toBe('One, |Two');
});

test.each([
  ['a heading', '# Room ‸-\n‸Details', '# Room and |Details'],
  ['a line of a paragraph', 'Ask ‸Old\n‸Ann', 'Ask and |Ann'],
  ['a line of code', '```sh\nmake ‸old\n‸ship\n```', '```sh\nmake and |ship\n```'],
  ['code above a sign', '```sh\nmake ‸old\n‸# keep\n```', '```sh\nmake and |# keep\n```'],
])('text pasted over the last words of %s and its line end joins the next line', (...row) => {
  const [_where, page, markdown] = row;
  expect(typedBehindPaste(page, clipboardWith({ 'text/plain': 'and ' }))).toBe(markdown);
});

test.each([
  ['a heading', 'Ask ‸Old\n‸## Room', 'Ask New|\n## Room'],
  ['an item', '- Ask ‸Old\n‸- Milk', '- Ask New|\n- Milk'],
  ['a table row', '| Ann | ‸Old |\n‸| Lee | West |', '| Ann | New|\n| Lee | West |'],
  ['a line of a quote', '> Ask ‸Old\n‸> Ann', '> Ask New|\n> Ann'],
  ['a heading in an item', '- Ask ‸Old\n‸  ## Room', '- Ask New|\n  ## Room'],
  ['a line end alone above a divider', 'Ask‸\n‸---', 'AskNew|\n---'],
  [
    'a row without outer bars',
    'a | b\n--- | ---\nAnn | ‸Old\n‸Lee | 2',
    'a | b\n--- | ---\nAnn | New|\nLee | 2',
  ],
  ['an item without words', '- Ask ‸Old\n‸-', '- Ask New|\n-'],
  ['a formula with a blank behind its signs', 'Ask ‸Old\n‸$$ \nx\n$$', 'Ask New|\n$$ \nx\n$$'],
  ['the end of a code block', '```sh\nmake ‸old\n‸```', '```sh\nmake New|\n```'],
  ['a line that begins with a note', 'Ask ‸Old\n‸%%draft%% Later', 'Ask New|\n%%draft%% Later'],
])('text pasted over the last words of a line and its end leaves %s below alone', (...row) => {
  const [_below, page, markdown] = row;
  expect(typedBehindPaste(page, clipboardWith({ 'text/plain': 'New' }))).toBe(markdown);
});

test('an address pasted first in code and then in a line leaves both line ends', () => {
  const page = 'See old\nand more\n\n~~~\ncode old\n~~~';
  const { view, ytext } = openMarkdown(page, { anchor: 0 });
  const [inLine, inCode] = [page.indexOf('old'), page.lastIndexOf('old')].map((at) =>
    EditorSelection.range(at, at + 'old\n'.length),
  );
  view.dispatch({ selection: EditorSelection.create([inLine, inCode], 1) });

  send(view, 'paste', clipboardWith({ 'text/plain': RAIL }));

  expect(ytext.toString()).toBe(page.replaceAll('old', RAIL));
});

test('text pasted over a marked line of a draft leaves the line below alone', () => {
  const copied = clipboardWith({ 'text/plain': 'New' });
  expect(pasteIntoDraft('‸- [ ] Old\n‸- [x] Paid', copied)).toBe('New\n- [x] Paid');
});

test.each([
  ['an item inside another', '- a\n  - ‸‸Next', '- a\n  - ```\n    make\n    ```\n\n|Next'],
  ['the tenth item', '10. ‸‸Next', '10. ```\n    make\n    ```\n\n|Next'],
])('words typed below code pasted in front of %s are no part of it', (_where, page, markdown) => {
  const code = clipboardWith({ 'text/html': '<pre><code>make</code></pre>' });
  expect(typedBehindPaste(page, code)).toBe(markdown);
});

test.each([
  ['an item', '‸- Old\n‸- Next', '- New\n', '- New\n|- Next'],
  [
    'a line of code',
    '```jsx\n‸<Old />\n‸<Next />\n```',
    '<New />\n',
    '```jsx\n<New />\n|<Next />\n```',
  ],
])('%s copied with its line end takes the place of a marked one', (_what, page, line, markdown) => {
  expect(typedBehindPaste(page, clipboardWith({ 'text/plain': line }))).toBe(markdown);
});

test('a line of code pasted twice stands on two lines', () => {
  const { view, ytext } = openMarkdown('```sh\nmake\n```', { anchor: 6 });
  const copied = { 'text/plain': 'ship\n' };
  send(view, 'paste', clipboardWith(copied));
  send(view, 'paste', clipboardWith(copied));
  expect(ytext.toString()).toBe('```sh\nship\nship\nmake\n```');
});

const SHEET = {
  'text/html': '<table><tr><th>Day</th></tr><tr><td>Mon</td></tr></table>',
  'text/plain': 'Day\nMon',
};

test.each([
  ['at the end of a page', 'Rates\n\n‸‸', 'Rates\n\n| Day |\n| --- |\n| Mon |\n\n|'],
  ['above a paragraph', '‸‸\n\nNext', '| Day |\n| --- |\n| Mon |\n\n|\n\nNext'],
  ['over a to-do', '‸- [ ] Old\n‸- [x] Paid', '| Day |\n| --- |\n| Mon |\n\n|\n- [x] Paid'],
  ['over a line of words', '‸Old\n‸Next', '| Day |\n| --- |\n| Mon |\n\n|\nNext'],
])('words typed below a table pasted %s are neither a row of it nor in the next line', (...row) => {
  const [_where, page, markdown] = row;
  expect(typedBehindPaste(page, clipboardWith(SHEET))).toBe(markdown);
});

test.each([
  ['plain', { 'text/plain': '25% off' }, '25% off'],
  ['formatted', { 'text/plain': '25% off', 'text/html': '<b>25%</b> off' }, '**25%** off'],
])('one Undo takes back one %s paste, and not what one typed before it', (...row) => {
  const [_kind, copied, pasted] = row;
  const { view, ytext, undoManager } = openMarkdown('', { anchor: 0 });
  view.dispatch({ ...view.state.replaceSelection('Check '), userEvent: 'input.type' });
  send(view, 'paste', clipboardWith(copied));
  send(view, 'paste', clipboardWith(copied));
  view.dispatch({ ...view.state.replaceSelection('!'), userEvent: 'input.type' });
  expect(ytext.toString()).toBe(`Check ${pasted}${pasted}!`);

  undoManager.undo();
  expect(ytext.toString()).toBe(`Check ${pasted}${pasted}`);
  undoManager.undo();
  expect(ytext.toString()).toBe(`Check ${pasted}`);
  undoManager.undo();
  expect(ytext.toString()).toBe('Check ');
});

test('words of a hidden component go into Markdown when they are dropped with Shift held', () => {
  const { view, ytext } = openMarkdown('Run .', { anchor: 0 });
  const point = view.coordsAtPos(4);
  if (!point) throw new Error('The end of the word is not visible');
  view.contentDOM.dispatchEvent(
    new DragEvent('drop', {
      dataTransfer: clipboardWith({ [OK_INTERNAL_TEXT_MIME]: 'first' }),
      shiftKey: true,
      bubbles: true,
      cancelable: true,
      clientX: point.left,
      clientY: (point.top + point.bottom) / 2,
    }),
  );
  expect(ytext.toString()).toBe('Run first.');
});

test.each([
  ['a sentence, spelled as Markdown', 'Run .', 'cp "\\$SRC" "\\$DST"', false],
  ['a sentence with Shift held, as it reads', 'Run .', 'cp "$SRC" "$DST"', true],
  ['code, as it reads', '```\nRun .\n```', 'cp "$SRC" "$DST"', false],
])('a command dragged from a page goes into %s', async (_where, source, dropped, shiftKey) => {
  const editor = await mountClipboardEditor('cp "\\$SRC" "\\$DST"');
  editor.view.focus();
  editor.commands.selectAll();
  const dataTransfer = new DataTransfer();
  editor.view.dom.dispatchEvent(
    new DragEvent('dragstart', { dataTransfer, bubbles: true, cancelable: true }),
  );
  expect(dataTransfer.getData('text/plain')).toBe('cp "$SRC" "$DST"');
  const { view, ytext } = openMarkdown(source, { anchor: 0 });
  const point = view.coordsAtPos(source.indexOf('.'));
  if (!point) throw new Error('The end of the word is not visible');
  view.contentDOM.dispatchEvent(
    new DragEvent('drop', {
      dataTransfer,
      shiftKey,
      bubbles: true,
      cancelable: true,
      clientX: point.left,
      clientY: (point.top + point.bottom) / 2,
    }),
  );
  expect(ytext.toString()).toBe(source.replace('.', () => `${dropped}.`));
  const { from, to } = view.state.selection.main;
  expect(view.state.sliceDoc(from, to)).toBe(dropped);
});

const NOTION_CALLOUT =
  '<p>&lt;aside&gt;<br>\n💡 Rest</p>\n<p>&lt;/aside&gt;</p>\n<!-- notionvc: 1 -->';

test.each([
  ['alone', ''],
  ['with empty HTML', '<span></span>'],
  ['with only blank lines in its HTML', '<div><br></div><div><br></div>'],
])('pasting a screenshot %s keeps the selected words in Markdown', (_what, html) => {
  const source = 'A flock of cranes';
  const { view, ytext } = openMarkdown(source, everything(source));
  const clipboard = new DataTransfer();
  if (html) clipboard.setData('text/html', html);
  clipboard.items.add(new File(['image'], 'marsh.png', { type: 'image/png' }));

  send(view, 'paste', clipboard);

  expect(ytext.toString()).toBe(source);
});

test.each([
  ['words', { 'text/plain': 'egrets' }, 'egrets'],
  ['words with empty HTML', { 'text/plain': 'egrets', 'text/html': '<span></span>' }, 'egrets'],
  ['an address', { 'text/uri-list': 'https://example.com/marsh' }, 'https://example.com/marsh'],
])('pasting %s beside a picture replaces the selected words in Markdown', (_what, data, pasted) => {
  const source = 'A flock of cranes';
  const { view, ytext } = openMarkdown(source, everything(source));
  const clipboard = clipboardWith(data);
  clipboard.items.add(new File(['image'], 'marsh.png', { type: 'image/png' }));

  send(view, 'paste', clipboard);

  expect(ytext.toString()).toBe(pasted);
});

test('copy and cut take every marked piece in page order, even with an empty main cursor', async () => {
  const { view, ytext } = openMarkdown('red / green / ', { anchor: 14 });
  view.dispatch(view.state.replaceSelection('blue'));
  view.dispatch({
    selection: EditorSelection.create(
      [EditorSelection.range(3, 0), EditorSelection.cursor(6), EditorSelection.range(14, 18)],
      1,
    ),
  });

  for (const kind of ['copy', 'cut'] as const) {
    const clipboard = new DataTransfer();
    send(view, kind, clipboard);
    expect.soft(clipboard.getData('text/plain')).toBe('red\nblue');
    const html = new DOMParser().parseFromString(clipboard.getData('text/html'), 'text/html');
    expect.soft(html.querySelector('pre > code')?.textContent).toBe('red\nblue');
    expect.soft(ytext.toString()).toBe(kind === 'copy' ? 'red / green / blue' : ' / green / ');
  }

  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(ytext.toString()).toBe('red / green / blue');
});

test('a copied name goes back once at each cursor in a code block', async () => {
  const source = '```js\nload(red);\nload(tan);\nload(ink);\n```\n';
  const { view, ytext } = openMarkdown(source, { anchor: source.indexOf('load') });
  await userEvent.keyboard('{ControlOrMeta>}ddd{/ControlOrMeta}');
  const clipboard = new DataTransfer();
  send(view, 'copy', clipboard);
  await userEvent.keyboard('re');

  send(view, 'paste', clipboard);

  expect(ytext.toString()).toBe(source.replaceAll('load', 'reload'));
});

test('different names cut from code go back in order at their cursors', () => {
  const source = '```\nred + blue\n```\n';
  const { view, ytext } = openMarkdown(source, { anchor: 4 });
  view.dispatch({
    selection: EditorSelection.create([EditorSelection.range(4, 7), EditorSelection.range(10, 14)]),
  });
  const clipboard = new DataTransfer();
  send(view, 'cut', clipboard);

  send(view, 'paste', clipboard);

  expect(ytext.toString()).toBe(source);
});

test.each([
  ['in front of the lines there', 0],
  ['over the lines marked there', 'TODO\n'.length],
])('a whole line copied in code goes to each of two cursors, %s', (_where, marked) => {
  const source = '```\nmake\nTODO\nrun\nTODO\n```\n';
  const { view, ytext } = openMarkdown(source, { anchor: 4, head: 9 });
  const clipboard = new DataTransfer();
  send(view, 'copy', clipboard);
  expect(clipboard.getData('text/plain')).toBe('make\n');
  const places = [source.indexOf('TODO'), source.lastIndexOf('TODO')];
  const cursors = places.map((at) => EditorSelection.range(at, at + marked));
  view.dispatch({ selection: EditorSelection.create(cursors) });

  send(view, 'paste', clipboard);

  expect(ytext.toString()).toBe(source.replaceAll('TODO\n', `make\n${'TODO\n'.slice(marked)}`));
});

test('whole lines marked apart are copied without an empty line between them', () => {
  const { view } = openMarkdown('- one\n- two\n- three\n', { anchor: 0 });
  view.dispatch({
    selection: EditorSelection.create([EditorSelection.range(0, 6), EditorSelection.range(12, 20)]),
  });
  const clipboard = new DataTransfer();

  send(view, 'copy', clipboard);

  expect(clipboard.getData('text/plain')).toBe('- one\n- three\n');
});

test('a cut with nothing selected leaves the line, and the next words follow a paste', () => {
  const { view, ytext } = openMarkdown('one two', { anchor: 4 });

  send(view, 'cut', new DataTransfer());
  expect(ytext.toString()).toBe('one two');

  send(view, 'paste', clipboardWith({ 'text/html': '<p>rich <b>html</b></p>' }));
  view.dispatch(view.state.replaceSelection('|'));
  expect(ytext.toString()).toBe('one rich **html**|\ntwo');
});

const mathOf = (tex: string, display = '') =>
  `<math${display}><semantics><mi>x</mi><annotation encoding="application/x-tex">${tex}</annotation></semantics></math>`;
const ofTex = (tex: string) => mathOf(tex, ' display="block"');
const END_OF_LINE = '<br class="Apple-interchange-newline">';

test.each(['', '## ', '  ## ', '>> ', '- [ ] ', '> - [x] ', '- > '])(
  'a triple-clicked paragraph stands above the first word or joins a sentence after "%s"',
  (prefix) => {
    function pasted(offset: number, followingList: string) {
      const { view, ytext } = openMarkdown(`${prefix}We saw  today.`, {
        anchor: prefix.length + offset,
      });
      send(
        view,
        'paste',
        clipboardWith({
          'text/html': `<p>red <a href="https://example.org/">roses</a></p>${followingList}${END_OF_LINE}`,
          'text/plain': 'red roses\n\n',
        }),
      );
      return ytext.toString();
    }

    const words = 'red [roses](https://example.org/)';
    expect(pasted(0, '')).toBe(`${prefix}${words}\n\nWe saw  today.`);
    expect(pasted(7, '<ul></ul>')).toBe(`${prefix}We saw ${words} today.`);
  },
);

const RED_ROSES = {
  'text/html': `<p>red <b>roses</b></p>${END_OF_LINE}`,
  'text/plain': 'red roses\n\n',
};

test.each([
  ['an empty page', '‸‸', 'red **roses**|'],
  ['an empty line at the end', 'One\n\n‸‸', 'One\n\nred **roses**|'],
  ['an empty line between two paragraphs', 'One\n\n‸‸\n\nTwo', 'One\n\nred **roses**|\n\nTwo'],
  ['an empty point', '- a\n- ‸‸\n- c', '- a\n- red **roses**|\n- c'],
  ['an empty point in a quote', '> - ‸‸\n> - c', '> - red **roses**|\n> - c'],
  ['front of a word behind a box outside a list', '[x] ‸‸Next', '[x] red **roses**|Next'],
  ['the first marked words', '‸We saw‸ today.', 'red **roses**| today.'],
  ['a marked line', 'One\n\n‸We saw‸\n\nTwo', 'One\n\nred **roses**|\n\nTwo'],
  ['marked paragraphs', '‸One\n\nTwo‸\n\nThree', 'red **roses**|\n\nThree'],
  ['a line marked together with its end', '‸We saw\n‸Next', 'red **roses**|\n\nNext'],
])('typing goes on behind a triple-clicked line in %s', (_where, page, markdown) => {
  const [before = '', marked = '', after = ''] = page.split('‸');
  const { view, ytext } = openMarkdown(before + marked + after, {
    anchor: before.length,
    head: before.length + marked.length,
  });

  send(view, 'paste', clipboardWith(RED_ROSES));
  view.dispatch(view.state.replaceSelection('|'));

  expect(ytext.toString()).toBe(markdown);
});

test.each([
  ['a line marked together with its end', '‸We saw\n‸Next', 'red **roses**\n\nNext'],
  ['a line marked in front of a blank one', '‸We saw\n‸\nNext', 'red **roses**\n\n\nNext'],
  ['the only blank line in front of words', 'One\n‸‸\nNext', 'One\nred **roses**\n\n\nNext'],
])('a triple-clicked line at %s leaves the next words apart', (_where, page, markdown) => {
  const [before = '', marked = '', after = ''] = page.split('‸');
  const { view, ytext } = openMarkdown(before + marked + after, {
    anchor: before.length,
    head: before.length + marked.length,
  });

  send(view, 'paste', clipboardWith(RED_ROSES));

  expect(ytext.toString()).toBe(markdown);
});

const DRAGGED_WORDS = {
  'text/html': '<span>nine </span><b>sharp</b>',
  'text/plain': 'nine sharp',
};

test.each([
  ['in a sentence', 'Meet at ‸‸ today.', 'Meet at nine **sharp**| today.'],
  ['at the end of a line', 'Meet at ‸‸\nNext', 'Meet at nine **sharp**|\nNext'],
  ['over a word of a heading', '## The ‸old‸ title', '## The nine **sharp**| title'],
  ['in front of the first word of a line', '‸‸ we meet', 'nine **sharp**| we meet'],
  ['in front of the first word of a point', '- ‸‸ we meet', '- nine **sharp**| we meet'],
  ['in front of the mark of a point', '‸‸- We meet', 'nine **sharp**|\n- We meet'],
  ['in front of a point inside another', '- a\n‸‸    - b', '- a\nnine **sharp**|\n    - b'],
  ['in front of a divider', '‸‸***\nNext', 'nine **sharp**|\n***\nNext'],
  ['in front of a quote without a blank', '‸‸>We meet', 'nine **sharp**|\n>We meet'],
  ['over a line and its end', '‸We saw\n‸Next', 'nine **sharp**|\nNext'],
  ['over the last word of a line and its end', 'Ask ‸Old\n‸Ann', 'Ask nine **sharp**|Ann'],
  ['over a line with a blank one below', '‸We saw\n‸\nNext', 'nine **sharp**|\n\nNext'],
  ['on the empty line in front of words', 'One\n‸‸\nNext', 'One\nnine **sharp**\n|\nNext'],
])('words dragged over on a web page and pasted %s', (_where, page, markdown) => {
  const [before = '', marked = '', after = ''] = page.split('‸');
  const { view, ytext } = openMarkdown(before + marked + after, {
    anchor: before.length,
    head: before.length + marked.length,
  });

  send(view, 'paste', clipboardWith(DRAGGED_WORDS));
  view.dispatch(view.state.replaceSelection('|'));

  expect(ytext.toString()).toBe(markdown);
});

test.each([
  ['<span>nine </span>', 'nine ', 'Meet at nine gate.'],
  ['<span> by</span><b> nine</b>', ' by nine', 'Meet at  by **nine**gate.'],
])('the blanks marked with words on a web page come along: %s', (html, plain, markdown) => {
  const { view, ytext } = openMarkdown('Meet at gate.', { anchor: 8 });

  send(view, 'paste', clipboardWith({ 'text/html': html, 'text/plain': plain }));

  expect(ytext.toString()).toBe(markdown);
});

test('a blank marked in front of an underlined word leaves it in the line', () => {
  const { view, ytext } = openMarkdown('finish', { anchor: 0 });

  send(
    view,
    'paste',
    clipboardWith({ 'text/html': '<span> </span><u>so</u>', 'text/plain': ' so' }),
  );

  expect(ytext.toString()).toBe('<u>so</u>finish');
});

test.each([
  ['two lines', '<span>nine\nsharp</span>', 'nine\nsharp'],
  ['a section', '<section>nine</section>', 'nine'],
])('%s copied on a web page keep the break behind them', (_what, html, plain) => {
  const { view, ytext } = openMarkdown('Meet at gate.', { anchor: 8 });

  send(view, 'paste', clipboardWith({ 'text/html': html, 'text/plain': plain }));

  expect(ytext.toString()).toMatch(/\ngate\.$/);
});

test.each([
  ['words dragged over', DRAGGED_WORDS, 'nine **sharp**'],
  ['a triple-clicked line', RED_ROSES, 'red **roses**'],
])('%s on a web page stay in the line at each of two cursors', (_what, copy, markdown) => {
  const { view, ytext } = openMarkdown('At  we meet, at  we go.', { anchor: 3 });
  const cursors = [3, 16].map((at) => EditorSelection.cursor(at));
  view.dispatch({ selection: EditorSelection.create(cursors) });

  send(view, 'paste', clipboardWith(copy));

  expect(ytext.toString()).toBe(`At ${markdown} we meet, at ${markdown} we go.`);
});

test.each([
  ['in front of words', '‸‸Next', 'red **roses**\n\nred **roses**|\n\nNext'],
  ['on an empty page', '‸‸', 'red **roses**\n\nred **roses**|'],
  ['between paragraphs', 'A\n\n‸‸\n\nB', 'A\n\nred **roses**\n\nred **roses**|\n\nB'],
  ['in an empty point', '- a\n- ‸‸\n- c', '- a\n- red **roses**\n\n  red **roses**|\n- c'],
  ['in an empty task', '- [ ] ‸‸', '- [ ] red **roses**\n\n  red **roses**|'],
  ['in a quote', '> ‸‸', '> red **roses**\n>\n> red **roses**|'],
  ['in a quote inside another', '>> ‸‸', '>> red **roses**\n>>\n>> red **roses**|'],
  ['in a quote without a blank', '>‸‸', '>red **roses**\n>\n>red **roses**|'],
  ['in a sentence', 'Ask ‸‸ now', 'Ask red **roses**red **roses**| now'],
  ['over the first words of a sentence', '‸We saw‸ today.', 'red **roses**red **roses**| today.'],
])('a line of a web page pasted right after another one %s', (_where, page, markdown) => {
  const [before = '', marked = '', after = ''] = page.split('‸');
  const { view, ytext } = openMarkdown(before + marked + after, {
    anchor: before.length,
    head: before.length + marked.length,
  });

  send(view, 'paste', clipboardWith(RED_ROSES));
  send(view, 'paste', clipboardWith(RED_ROSES));
  view.dispatch(view.state.replaceSelection('|'));

  expect(ytext.toString()).toBe(markdown);
});

test.each<[string, (view: EditorView, ytext: Y.Text) => void, string]>([
  [
    'goes on with words typed in between',
    (view) => view.dispatch(view.state.replaceSelection(' and ')),
    'red **roses** and red **roses**|\n\nNext',
  ],
  [
    'stands where the cursor has gone in between',
    (view) => view.dispatch({ selection: { anchor: view.state.doc.length } }),
    'red **roses**\n\nNextred **roses**|',
  ],
  [
    'stands below it when somebody else writes in between',
    (_view, ytext) => ytext.insert(ytext.length, ' week'),
    'red **roses**\n\nred **roses**|\n\nNext week',
  ],
  [
    'takes the place of the first when somebody else deletes it in between',
    (_view, ytext) => ytext.delete(0, 'red **roses**\n\n'.length),
    'red **roses**|\n\nNext',
  ],
])('the next line of a web page %s', (_what, between, markdown) => {
  const { view, ytext } = openMarkdown('Next', { anchor: 0 });
  send(view, 'paste', clipboardWith(RED_ROSES));
  between(view, ytext);

  send(view, 'paste', clipboardWith(RED_ROSES));
  view.dispatch(view.state.replaceSelection('|'));

  expect(ytext.toString()).toBe(markdown);
});

test('a command of a web page pasted right after a line of it stands below it', () => {
  const { view, ytext } = openMarkdown('', { anchor: 0 });
  send(view, 'paste', clipboardWith(RED_ROSES));

  send(
    view,
    'paste',
    clipboardWith({ 'text/html': '<pre><code>make all</code></pre>', 'text/plain': 'make all' }),
  );

  expect(ytext.toString()).toBe('red **roses**\n\n```\nmake all\n```\n');
});

test('a line of a web page pasted twice at two cursors stays in the sentence at each', () => {
  const { view, ytext } = openMarkdown('At  we meet, at  we go.', { anchor: 3 });
  const cursors = [3, 16].map((at) => EditorSelection.cursor(at));
  view.dispatch({ selection: EditorSelection.create(cursors) });

  send(view, 'paste', clipboardWith(RED_ROSES));
  send(view, 'paste', clipboardWith(RED_ROSES));

  const words = 'red **roses**red **roses**';
  expect(ytext.toString()).toBe(`At ${words} we meet, at ${words} we go.`);
});

test.each([
  ['words of a web page', DRAGGED_WORDS, 'nine **sharp**'],
  [
    'a word copied in the Markdown view',
    {
      'text/plain': ' so',
      'text/html': '<pre class="mdx-component"><code> so</code></pre>',
    },
    ' so',
  ],
])('%s pasted right after a line of a web page go on behind it', (_what, copied, words) => {
  const { view, ytext } = openMarkdown('Next', { anchor: 0 });
  send(view, 'paste', clipboardWith(RED_ROSES));

  send(view, 'paste', clipboardWith(copied));

  expect(ytext.toString()).toBe(`red **roses**${words}\n\nNext`);
});

test('one Undo takes back the second of two lines of a web page and typing goes on behind the first', () => {
  const { view, ytext, undoManager } = openMarkdown('Next', { anchor: 0 });
  send(view, 'paste', clipboardWith(RED_ROSES));
  send(view, 'paste', clipboardWith(RED_ROSES));

  undoManager.undo();
  view.dispatch(view.state.replaceSelection('|'));

  expect(ytext.toString()).toBe('red **roses**|\n\nNext');
});

function pasteIntoDraft(draft: string, clipboardData: DataTransfer, typed = ''): string {
  const [before = '', marked = '', after = ''] = draft.split('‸');
  const field = document.body.appendChild(document.createElement('textarea'));
  onTestFinished(() => field.remove());
  field.value = before + marked + after;
  field.focus();
  field.setSelectionRange(before.length, before.length + marked.length);
  pasteIntoMarkdownDraft(new ClipboardEvent('paste', { clipboardData, cancelable: true }), field);
  field.setRangeText(typed);
  return field.value;
}

test('words pasted between those of a draft keep the spaces around them', () => {
  const html = '<b>&nbsp;two coats&nbsp;</b>';
  const copied = clipboardWith({ 'text/plain': ' two coats ', 'text/html': html });

  expect(pasteIntoDraft('Take‸‸today', copied)).toBe('Take **two coats** today');
});

test('a triple-clicked line leaves the next words of a draft apart', () => {
  expect(pasteIntoDraft('‸We saw\n‸Next', clipboardWith(RED_ROSES))).toBe('red **roses**\n\nNext');
});

test('typing goes on behind words pasted over a marked line of a draft', () => {
  const draft = pasteIntoDraft('‸We saw\n‸Next', clipboardWith(DRAGGED_WORDS), '|');
  expect(draft).toBe('nine **sharp**|\nNext');
});

test('words dragged over on a web page stay in front of the first word of a draft', () => {
  expect(pasteIntoDraft('‸‸ we meet', clipboardWith(DRAGGED_WORDS))).toBe('nine **sharp** we meet');
});

test('a sheet pasted above the next words of a draft leaves a free line below its last row', () => {
  const sheet = clipboardWith({
    'text/html': '<table><tr><th>Size</th></tr><tr><td>Small</td></tr></table>',
    'text/plain': 'Size\nSmall',
  });
  expect(pasteIntoDraft('‸‸\nNext', sheet)).toBe('| Size  |\n| ----- |\n| Small |\n\n\nNext');
});

test('a line copied from an open page keeps its end in a draft', async () => {
  const page = await mountClipboardEditor('A **bold** plan\n');
  page.commands.focus();
  page.commands.selectAll();
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(page, 'copy', clipboard);

  expect(pasteIntoDraft('‸‸', clipboard)).toBe('A **bold** plan\n');
});

test('a triple-clicked line pasted at several cursors ends its line at each', () => {
  const { view, ytext } = openMarkdown('We saw \nNext', { anchor: 7 });
  const cursors = [EditorSelection.cursor(7), EditorSelection.cursor(8)];
  view.dispatch({ selection: EditorSelection.create(cursors) });

  send(view, 'paste', clipboardWith(RED_ROSES));

  expect(ytext.toString()).toBe('We saw red **roses**\n\n\nred **roses**\n\nNext');
});

test.each([
  [
    'a line that looks like Markdown',
    `<p>The <code>__init__</code> method</p>${END_OF_LINE}`,
    'The __init__ method\n\n',
    'We saw The `__init__` method| today.',
  ],
  [
    'a line that begins with a number',
    `<p>1. Roses</p>${END_OF_LINE}`,
    '1. Roses\n\n',
    'We saw 1. Roses| today.',
  ],
  [
    'a line as Safari hands it over from another site',
    '<p style="caret-color: rgb(0, 0, 0);">red roses</p><br class="Apple-interchange-newline" style="caret-color: rgb(0, 0, 0);"><br class="Apple-interchange-newline">',
    'red roses\n\n',
    'We saw red roses| today.',
  ],
  [
    'a displayed formula, which ends its own line,',
    `${ofTex('x')}${END_OF_LINE}`,
    'x\n\n',
    'We saw \n\n$$\nx\n$$\n\n| today.',
  ],
])('%s goes in behind words', (_what, html, plain, markdown) => {
  const { view, ytext } = openMarkdown('We saw  today.', { anchor: 7 });

  send(view, 'paste', clipboardWith({ 'text/html': html, 'text/plain': plain }));
  view.dispatch(view.state.replaceSelection('|'));

  expect(ytext.toString()).toBe(markdown);
});

test('the words typed behind a displayed formula at the end of a line stay out of it', () => {
  const { view, ytext } = openMarkdown('We saw ', { anchor: 7 });

  send(
    view,
    'paste',
    clipboardWith({ 'text/html': `${ofTex('x')}${END_OF_LINE}`, 'text/plain': 'x\n\n' }),
  );
  view.dispatch(view.state.replaceSelection('|'));

  expect(ytext.toString()).toBe('We saw \n\n$$\nx\n$$\n\n|');
});

test.each([
  [
    'a formula on a line of its own',
    '<math display="block"><mi>x</mi></math>',
    'Spot\n\n$$\nx\n$$\n\n finish',
  ],
  [
    'a formula that has two dollars in it',
    ofTex('\\text{$a$$b$}'),
    'Spot\n\n$$$\n\\text{$a$$b$}\n$$$\n\n finish',
  ],
  ['one line of code', '<pre><code>ship</code></pre>', 'Spotship finish'],
  [
    'a command with its line ending',
    '<pre><code>make all\n</code></pre><br class="Apple-interchange-newline">',
    'Spotmake all finish',
  ],
  [
    'a one-line command and the instruction that follows',
    '<pre><code>make all</code></pre><p>Then restart.</p>',
    'Spot\n\n```\nmake all\n```\n\nThen restart.\n finish',
  ],
  ['a heading with text', '<h2>Title</h2><p>text</p>', 'Spot\n\n## Title\n\ntext\n finish'],
  [
    'text with a list',
    '<p>text</p><ul><li>a</li><li>b</li></ul>',
    'Spottext\n\n- a\n- b\n\n finish',
  ],
  ['two paragraphs', '<p>one</p><p>two</p>', 'Spotone\n\ntwo\n finish'],
  [
    'two paragraphs, the first one beginning with a formula',
    `<p>${mathOf('a*b')} holds</p><p>two</p>`,
    'Spot$$a*b$$ holds\n\ntwo\n finish',
  ],
  ['one item of a list', '<ul><li>item</li></ul>', 'Spotitem\n finish'],
  ['a heading with a number', '<h2>1. Title</h2>', 'Spot1. Title\n finish'],
  ['a quote of one line', '<blockquote><p>so</p></blockquote>', 'Spot\n\n> so\n\n finish'],
])('%s pasted in the middle of a line stands as it reads', (_what, html, markdown) => {
  const { view, ytext } = openMarkdown('Spot finish', { anchor: 4 });

  send(view, 'paste', clipboardWith({ 'text/html': html }));

  expect(ytext.toString()).toBe(markdown);
});

test.each([
  ['one sentence', `<p>${mathOf('a*b')} holds</p>`, '$$y$$ $$a*b$$ holds\n'],
  ['two paragraphs', `<p>${mathOf('a*b')} holds</p><p>two</p>`, '$$y$$ $$a*b$$ holds\n\ntwo\n'],
])(
  '%s that begins with a formula keeps its distance from the formula before it',
  (_what, html, markdown) => {
    const { view, ytext } = openMarkdown('$$y$$', { anchor: 5 });

    send(view, 'paste', clipboardWith({ 'text/html': html }));

    expect(ytext.toString()).toBe(markdown);
  },
);

test.each([
  ['words', ' at nine ', '<span>&nbsp;at&nbsp;nine&nbsp;</span>', 'Meet at\u00a0nine  sharp'],
  ['bold words', ' at nine ', '<b>&nbsp;at nine&nbsp;</b>', 'Meet **at nine**  sharp'],
  [
    'bold words without their spaces in the HTML',
    ' at nine ',
    '<b>at nine</b>',
    'Meet **at nine**  sharp',
  ],
  ['words of a heading', ' at nine', '<h2>&nbsp;at nine</h2>', 'Meet at nine\n sharp'],
])('%s from a web page keep the space in front of them', (_what, plain, html, markdown) => {
  const { view, ytext } = openMarkdown('Meet sharp', { anchor: 4 });

  send(view, 'paste', clipboardWith({ 'text/plain': plain, 'text/html': html }));

  expect(ytext.toString()).toBe(markdown);
});

test.each([
  ['an empty line', '', '## Title\n'],
  ['an empty bullet', '- ', '- ## Title\n'],
])('a heading pasted at %s stays a heading', (_where, line, markdown) => {
  const { view, ytext } = openMarkdown(line, { anchor: line.length });

  send(view, 'paste', clipboardWith({ 'text/html': '<h2>Title</h2>' }));

  expect(ytext.toString()).toBe(markdown);
});

test.each([
  ['an item', '<ul><li>item</li></ul>', '- item\n\nfinish'],
  ['a quote', '<blockquote><p>so</p></blockquote>', '> so\n\nfinish'],
  ['an underlined word', '<u>so</u>', '<u>so</u>finish'],
  ['a formula with signs of Markdown', mathOf('a*b'), '$$a*b$$\nfinish'],
])('%s pasted in front of words does not take them in', (_what, html, markdown) => {
  const { view, ytext } = openMarkdown('finish', { anchor: 0 });

  send(view, 'paste', clipboardWith({ 'text/html': html }));

  expect(ytext.toString()).toBe(markdown);
});

test.each([
  ['bullet', '- ', '- $$\n  x\n  $$\n'],
  ['bullet, two dollars in it,', '- ', '- $$$\n  \\text{$a$$b$}\n  $$$\n', ofTex('\\text{$a$$b$}')],
  ['bullet inside another', '- a\n  - ', '- a\n  - $$\n    x\n    $$\n'],
  ['number', '1. ', '1. $$\n   x\n   $$\n'],
  ['quote', '> ', '> $$\n> x\n> $$\n'],
  ['task', '- [ ] ', '- [ ] \n\n$$\nx\n$$\n'],
  ['heading', '## ', '## \n\n$$\nx\n$$\n'],
])(
  'a formula pasted at an empty %s ends before the next words',
  (_where, line, pasted, html = ofTex('x')) => {
    const { view, ytext } = openMarkdown(`${line}\n\nNext`, { anchor: line.length });

    send(view, 'paste', clipboardWith({ 'text/html': html }));

    expect(ytext.toString()).toBe(`${pasted}\n\nNext`);
  },
);

test.each([
  ['<span style="white-space: pre-wrap">Walk\n\nTake a coat</span>', 'Walk<br /><br />Take a coat'],
  ['<p>Walk</p><p><b>Take a coat</b> | Rain</p>', 'Walk<br /><br />**Take a coat** \\| Rain'],
])('paragraphs pasted from %s stay inside one Markdown cell', (html, expected) => {
  const before = '| Day | Plan | Time |\n| - | - | - |\n| Monday | ';
  const after = ' | Noon |\n| Tuesday | Read | Late |\n';
  const { view, ytext } = openMarkdown(before + after, { anchor: before.length });
  const data = clipboardWith({ 'text/plain': 'Walk\n\nTake a coat', 'text/html': html });

  send(view, 'paste', data);

  expect(ytext.toString()).toBe(before + expected + after);
});

test.each([
  ['a formula', ofTex('x'), '$x$'],
  ['a formula with bars', ofTex('|x|'), '$\\|x\\|$'],
  ['a formula selected with the end of its line', `${ofTex('x')}${END_OF_LINE}`, '$x$'],
  ['a line that has a bar in it, with its end', `<p>a | b</p>${END_OF_LINE}`, 'a \\| b'],
  ['a line with a blank line behind it', `<p>a | b</p><p>&nbsp;</p>${END_OF_LINE}`, 'a \\| b'],
  ['a formula with a line separator', ofTex('x\u2028y'), '$x\u2028y$'],
  ['formatted words', '<p>rich <b>html</b></p>', 'rich **html**'],
  [
    'a command with bars',
    "<pre><code>grep 'a\\|b' log | wc</code></pre>",
    "grep 'a\\|b' log \\| wc",
  ],
])('%s pasted into a row of a table stays in its cell', (_what, html, pasted) => {
  const [before, after] = ['| a | b |\n| - | - |\n| draft', ' | kept |\n| c | d |\n'];
  const { view, ytext } = openMarkdown(before + after, { anchor: before.length });

  send(view, 'paste', clipboardWith({ 'text/html': html }));

  expect(ytext.toString()).toBe(before + pasted + after);
});

const ALIGNED = '| a | b |\n| - | - |\n';

const COMMAND = '```\nship\n```';

test.each([
  ['before a heading', '‸## Release', `${COMMAND}\n\n## Release`],
  ['before a bullet', '‸- Release', `${COMMAND}\n\n- Release`],
  ['before a numbered item', '‸1. Release', `${COMMAND}\n\n1. Release`],
  ['before a quote', '‸> Release', `${COMMAND}\n\n> Release`],
  ['before a table', `‸${ALIGNED}`, `${COMMAND}\n\n${ALIGNED}`],
  ['after a table', `${ALIGNED}| c | d |‸`, `${ALIGNED}| c | d |\n\n${COMMAND}\n`],
  ['at an empty bullet', '- ‸', '- ```\n  ship\n  ```\n'],
  ['behind inline code', '`make`‸', '`make`ship'],
  ['in an empty cell', `${ALIGNED}| ‸ |  |`, `${ALIGNED}| ship |  |`],
])('pasting a command %s keeps the surrounding Markdown', (_where, page, expected) => {
  const { view, ytext } = openMarkdown(page.replace('‸', ''), { anchor: page.indexOf('‸') });

  send(view, 'paste', clipboardWith({ 'text/html': '<pre><code>ship</code></pre>' }));

  expect(ytext.toString()).toBe(expected);
});

test('a command pasted over another one stays between its backticks', () => {
  const { view, ytext } = openMarkdown('Run `make` now.', { anchor: 5, head: 9 });

  send(view, 'paste', clipboardWith({ 'text/html': '<pre><code>ship</code></pre>' }));

  expect(ytext.toString()).toBe('Run `ship` now.');
});

test.each([
  ['in the header', '| a‸ | b |\n| - | - |\n| c | d |', '| a$x$ | b |\n| - | - |\n| c | d |'],
  [
    'at the start of a row without outer bars',
    'a | b\n--- | ---\n‸c | d',
    'a | b\n--- | ---\n$x$c | d',
  ],
  [
    'at the end of a row without outer bars',
    'a | b\n--- | ---\nc | d‸',
    'a | b\n--- | ---\nc | d$x$',
  ],
  ['in the next cell of a row being written', `${ALIGNED}| c | ‸`, `${ALIGNED}| c | $x$`],
  [
    'in a table in a quote',
    '> | a | b |\n> | - | - |\n> | c | d‸ |',
    '> | a | b |\n> | - | - |\n> | c | d$x$ |',
  ],
  ['in front of a number', `${ALIGNED}| c | ‸5 |`, `${ALIGNED}| c | $x$ 5 |`],
  [
    'in a row that has escaped bars',
    `${ALIGNED}| $\\|y\\|$ | ‸ |`,
    `${ALIGNED}| $\\|y\\|$ | $x$ |`,
  ],
  ['behind a backslash', `${ALIGNED}| c | C:\\‸ |`, `${ALIGNED}| c | C:\\ $x$ |`],
  ['between two formulas', `${ALIGNED}| c | $y$‸$z$ |`, `${ALIGNED}| c | $y$ $x$ $z$ |`],
])('a formula pasted %s of a table stays in its cell', (_where, page, markdown) => {
  const { view, ytext } = openMarkdown(page.replace('‸', ''), { anchor: page.indexOf('‸') });

  send(view, 'paste', clipboardWith({ 'text/html': ofTex('x') }));

  expect(ytext.toString()).toBe(markdown);
});

test.each([
  ['behind the last bar of a row', `${ALIGNED}| c | d |‸‸`, `${ALIGNED}| c | d |\n\n$$\nx\n$$\n`],
  [
    'in front of the first bar of a row',
    '‸‸| a | b |\n| - | - |',
    '$$\nx\n$$\n\n| a | b |\n| - | - |',
  ],
  [
    'over a cell and the words below the table',
    `${ALIGNED}| c | d‸ |\n\nWords‸ below`,
    `${ALIGNED}| c | d\n\n$$\nx\n$$\n\n below`,
  ],
])('a formula pasted %s gets lines of its own', (_where, page, markdown) => {
  const [before = '', selected = '', after = ''] = page.split('‸');
  const { view, ytext } = openMarkdown(before + selected + after, {
    anchor: before.length,
    head: before.length + selected.length,
  });

  send(view, 'paste', clipboardWith({ 'text/html': ofTex('x') }));

  expect(ytext.toString()).toBe(markdown);
});

test('a price pasted over another one stays right behind its backslash', () => {
  const { view, ytext } = openMarkdown('Price: \\$10', { anchor: 8, head: 11 });

  send(view, 'paste', clipboardWith({ 'text/html': '<p>$5</p>' }));

  expect(ytext.toString()).toBe('Price: \\$5\n');
});

const CODE_WITH_EMPTY_LINE = '```\nfirst\n\nlast\n```\n';
const TAB = '<Tab label="A">\nHi\n</Tab>\n';
const SHELL_VALUE = `\${name:-$USER}`;

function pasteWebWords(page: string, words: string, html = `<p>${words}</p>`): string {
  const [before = '', selected = '', after = ''] = page.split('‸');
  const { view, ytext } = openMarkdown(before + selected + after, {
    anchor: before.length,
    head: before.length + selected.length,
  });
  send(view, 'paste', clipboardWith({ 'text/plain': words, 'text/html': html }));
  return ytext.toString();
}

test.each([
  ['code', 'Run `echo ‸old‸` now.\n', '{name}'],
  ['code in a table', `${ALIGNED}| \`echo ‸‸\` | d |\n`, SHELL_VALUE],
  ['code that began in the line above', 'Run `echo\nto ‸‸` now.\n', '{name}'],
  ['a formula', 'The area $x^‸2‸$ grows.\n', '{n+1}'],
  ['a formula that they close', 'The area $x^‸2$‸ grows.\n', '{n+1}$'],
  ['a formula with an empty line in it', '$$\n\nx^‸2‸\n$$\n', '{n+1}'],
  ['a property', '---\ntitle: "Release ‸‸"\ntags: [a]\n---\n\nWords\n', SHELL_VALUE],
  ['a property below another price', '---\nlow: $$\nhigh: ‸‸\n---\n\nWords\n', '$$'],
  ['the title of a tab', '<Tabs>\n\n<Tab title="‸‸">\n\nHi\n\n</Tab>\n\n</Tabs>\n', '{name}'],
  ['a tag that the page shows as it is', '<Foo>\n\nHello ‸‸ there.\n\n</Foo>\n', '{name}'],
  ['the opening tag of a callout', '<Callout ‸‸>\nHi\n</Callout>\n', 'title={"Read me"}'],
  [
    'the tag of one tab of three',
    `<Tabs>\n${TAB}<Tab ‸‸>\nHi\n</Tab>\n${TAB}</Tabs>\n`,
    'icon={x}',
  ],
  ['a value that a tag still lacks', '<Callout title=‸‸>\nHi\n</Callout>\n', '{"Read me"}'],
  ['a tag that is still open', 'Hi\n\n<Callout\n  icon="a" ‸‸', 'title={"Read me"}'],
  ['an address', 'See https://a.example/‸‸ now.\n', '{name}'],
  ['an address that gets a shell value', 'See https://a.example/‸‸ now.\n', SHELL_VALUE],
  ['an address in angle brackets', 'See <https://a.example/‸‸> now.\n', '$$'],
  ['the target of a link in angle brackets', 'See [plan](<‸/old‸>) now.\n', '/{name}'],
  ['the words behind a backslash', 'Hello \\‸{old}‸ there.\n', '{name}'],
  ['the name of a link', 'See [plan][‸old‸].\n\n[{name}]: /plan\n', '{name}'],
  ['the name of a picture', 'See ![plan][‸old‸].\n\n[{name}]: /plan.png\n', '{name}'],
  [
    'the whole value of a callout with formulas in it',
    '<Callout title=‸"A"‸>\nCompare $x$ and $y$.\n</Callout>\n',
    '{"Read me"}',
  ],
  [
    'the whole value of one tab of two',
    `<Tabs>\n<Tab label=‸"A"‸>\nHi\n</Tab>\n${TAB}</Tabs>\n`,
    '{"Read me"}',
  ],
  ['a sentence', 'Hello ‸‸ there.\n', '{name}'],
  ['a sentence with a shell command', 'Run ‸‸ now.\n', 'cp {$HOME,$BACKUP}/.bashrc'],
  ['a sentence with a # in the braces', 'Hello ‸‸ there.\n', '{ #top }'],
  ['a sentence with a template', 'Hello ‸‸ there.\n', '{% if a==b %} or {% if c==d %}'],
  ['a cell of a table below code', `${CODE_WITH_EMPTY_LINE}${ALIGNED}| c | ‸‸ |\n`, '{name}'],
  ['the words of a callout', '<Callout>\nHello ‸‸ there.\n</Callout>\n', '{name}'],
  ['a private note', 'Hello <!-- see ‸‸ --> there.\n', '{name}'],
  ['a line behind an open brace', 'Set { ‸‸\n', '{name}'],
])('copied signs get no backslash in %s', (_where, page, words) => {
  const saved = pasteWebWords(page, words);

  expect(saved).toContain(words);
  expect(saved.split('\\')).toHaveLength(page.split('\\').length);
});

test.each([
  ['an empty line', 'Hi\n\n‸‸\n\nBye\n'],
  ['an empty line below code', `${CODE_WITH_EMPTY_LINE}\n‸‸\n`],
  ['an empty point of a list', '- Hi\n- ‸‸\n'],
  ['an empty line of a quote', '> ‸‸\n'],
  ['an empty line of a callout', '<Callout>\n‸‸\n</Callout>\n'],
  ['an empty line below an open tag', 'Hi <b\n\n‸‸\n'],
  ['an empty line below a broken callout', '<Callout title=\\{a}>\nHi\n</Callout>\n\n‸‸\n'],
  ['the place of a whole page with properties', '‸---\ntitle: a\n---\n\nWords\n‸'],
  ['the place of a page full of formulas', '‸$$a$$ and $$b$$\n\n{c}\n‸'],
])('copied signs that would be drawn get a backslash in %s', (_where, page) => {
  expect(pasteWebWords(page, '{name}')).toContain('\\{name}');
});

test.each([
  [
    'a comparison as the value of a tag',
    '<Callout title=‸"A"‸>\nHi\n</Callout>\n',
    '{"a &lt; b"}',
    '{"a < b"}',
  ],
  ['words in braces beside code', 'Hello ‸‸\n', '{a} and <code>{b}</code>', '{a} and `{b}`'],
  ['keys in braces', 'Press ‸‸ now.\n', '{<kbd>Ctrl</kbd><kbd>C</kbd>}', '\\{`Ctrl` `C`}'],
  ['a link in braces', 'See ‸‸ now.\n', '{<a href="/plan">Plan</a>}', '\\{[Plan](/plan)}'],
  ['a list in braces', 'Use ‸‸ now.\n', '{"a": [1, 2]}', '\\{"a": \\[1, 2]}'],
  [
    'an open brace before code',
    'Hello ‸‸\n',
    '{ and <code>} or **b**</code>',
    '\\{ and `} or **b**`',
  ],
  ['an open brace before code of the page', 'Hello ‸‸ and `} or **b**`\n', '{', 'Hello \\{'],
  [
    'dollar signs beside a link whose address holds a backslash',
    'Pay ‸‸ now.\n',
    '$$ or <b>so</b> <a href="https://a.example/?q=\\d">here</a> or $$',
    'Pay \\$\\$ or **so** [here]',
  ],
  [
    'a link in the value of a property',
    '---\ntitle: "‸‸"\n---\n\nHi\n',
    'User <a href="/users">{id}</a>',
    'title: "User [{id}](/users)',
  ],
])(
  'copied braces get a backslash where the page would read otherwise: %s',
  (_what, page, html, written) => {
    const { textContent } = new DOMParser().parseFromString(html, 'text/html').body;
    expect(pasteWebWords(page, textContent ?? '', `<span>${html}</span>`)).toContain(written);
  },
);

test.each([
  ['a highlight', 'Hello ==‸‸== there.\n', '==\\{name}=='],
  ['a web address in angle brackets', 'See <https://a.example/‸‸>\n', '/\\{name}>'],
])('a copied line in braces leaves what it is pasted into: %s', (_what, page, written) => {
  const html = '<span>{name}</span><br class="Apple-interchange-newline">';
  expect(pasteWebWords(page, '{name}', html)).toContain(written);
});

test('copied JSON leaves the line that it goes into as it is', () => {
  const saved = pasteWebWords('Hi\n\n%% Ask ‸Bo‸ now %%\n\nWords\n', '{"a": [1, 2]}');
  expect(saved).toBe('Hi\n\n%% Ask {"a": \\[1, 2]}\n now %%\n\nWords\n');
});

test('a copied shell value leaves the words behind it as they are', () => {
  const words = `\${version%%-rc}`;
  const page = 'Use ‸‸ here. %% Ask Bo %% Go on.\n';
  const saved = pasteWebWords(page, words, `<span>${words}</span>${END_OF_LINE}`);
  expect(saved).toBe(page.replace('‸‸', () => words));
});

test('a copied link that shows its address leaves the properties it goes into readable', () => {
  const url = 'https://a.example/?q=*urgent*';
  const page = '---\ntitle: "‸‸"\n---\n\nHi\n';
  const saved = pasteWebWords(page, `See ${url}`, `<p>See <a href="${url}">${url}</a></p>`);
  expect(saved).toContain(`title: "See <${url}>`);
});

test('a copied address over the words of a link leaves the link its own address', () => {
  const url = 'https://a.example/__init__.py';
  const html = `<p><a href="${url}">${url}</a> <code>x</code></p>`;
  const saved = pasteWebWords('See [‸the plan‸](/plan) now.\n', `${url} x`, html);
  expect(saved).toContain(`See [<${url}> \`x\``);
});

test('a copied price leaves the page below it as it is', () => {
  const below = '\n\n<Callout>\nRemember.\n</Callout>\n\n## Continue\n';
  const html = '<p>$$ for <b>two</b> <a href="https://a.example/">plans</a></p>';
  const saved = pasteWebWords(`If x<y, use\n‸‸${below}`, '$$ for two plans', html);
  expect(saved).toContain('\\$\\$ for');
  expect(saved.endsWith(below)).toBe(true);
});

test('a copied price makes no formula with the price in front of it', () => {
  const html = '<span>lunch $$ for two</span><br class="Apple-interchange-newline">';
  const saved = pasteWebWords('Dinner $$ or ‸‸ now.\n', 'lunch $$ for two', html);
  expect(saved).toContain('Dinner $$ or lunch \\$\\$ for two');
});

test('a copied line that begins with a price leaves the lines below it as they are', () => {
  const html = '<span>$$ for two</span><br class="Apple-interchange-newline">';
  const saved = pasteWebWords('Hi\n\n‸‸\n\nBye\n', '$$ for two', html);
  expect(saved).toContain('\\$\\$ for two');
});

test('a copied picture stays one in a sentence when its description and title hold a brace', () => {
  const html = '<p><img src="/pier.png" alt="{" title="} from https://a.example"></p>';
  const saved = pasteWebWords('Hello ‸‸ there.\n', 'Pier', html);
  expect(saved).toContain('![\\{](/pier.png "} from https://a.example")');
});

test('copied words that begin with dollar signs get their backslashes on an empty line', () => {
  const html = '<p>$$ <b>a</b> {name}</p><p>2 * 3 * 4</p>';
  const saved = pasteWebWords('Hello\n\n‸‸\n\nBye\n', '$$ a {name}\n\n2 * 3 * 4', html);
  expect(saved).toContain('\\$\\$ **a** \\{name}');
});

test.each([
  ['in their line', '$$ b $$ now</p>'],
  ['on lines of their own', '</p><p>$$</p><p>b</p><p>$$</p>'],
])('copied dollar signs behind the code that they end stay words %s', (_where, rest) => {
  const html = `<p>{a}\` <b>and</b> <a href="https://a.example/">more</a> ${rest}`;
  const saved = pasteWebWords('Run `echo ‸‸` now.\n', '{a}` and more $$ b $$', html);
  expect(saved.match(/\\\$\\\$/g)).toHaveLength(2);
});

function pasteAtTwoCursors(page: string, words: string): string {
  const [first = '', second = '', third = ''] = page.split('‸');
  const { view, ytext } = openMarkdown(first + second + third, { anchor: 0 });
  const cursors = [first.length, first.length + second.length].map((at) =>
    EditorSelection.cursor(at),
  );
  view.dispatch({ selection: EditorSelection.create(cursors) });
  send(view, 'paste', clipboardWith({ 'text/plain': words, 'text/html': `<p>${words}</p>` }));
  return ytext.toString();
}

test.each([
  ['two pieces of code', 'Run `a ‸` and `b ‸` now.\n', '{name}', '{name}'],
  ['two empty lines', '‸\n\nGood day\n\n‸\n', '\\{name}', '\\{name}'],
  ['code and a sentence', 'Run `a ‸` and say ‸ now.\n', '{name}', '{name}'],
  ['code and an empty line', 'Run `a ‸` now.\n\n‸\n', '{name}', '\\{name}'],
  ['a property and an empty line', '---\ntitle: a ‸\n---\n\n‸\n', '{name}', '\\{name}'],
  ['a formula and an empty line', '$$\nx^‸\n$$\n\n‸\n', '{name}', '\\{name}'],
  ['a title and an empty line', '<Callout title="‸">\nHi\n</Callout>\n\n‸\n', '{name}', '\\{name}'],
  [
    'the name of a link and an empty line',
    'See [Plan][‸].\n\n[{name}]: /plan\n\n‸\n',
    '{name}',
    '\\{name}',
  ],
  [
    'the place that gives a link its address and an empty line',
    'See [Plan][{name}].\n\n[‸]: /plan\n\n‸\n',
    '{name}',
    '\\{name}',
  ],
])(
  'signs pasted at two cursors get what each place needs: %s',
  (_where, page, atFirst, atSecond) => {
    const [first = '', second = ''] = page.split('‸');
    const saved = pasteAtTwoCursors(page, '{name}');
    expect(saved).toContain(first + atFirst);
    expect(saved).toContain(second + atSecond);
  },
);

test('open braces pasted at two cursors leave the bold words behind them bold', () => {
  const saved = pasteAtTwoCursors('Set ‸ and ‸ **b** } or } now.\n', '{ a');
  expect(saved.match(/\\\{ a/g)).toHaveLength(2);
});

test.each([
  ['a paragraph', '<p>so</p>', '\n\nso'],
  ['an empty line and a paragraph', '<br><p>so</p>', '\n\n\n\nso'],
])(
  'a formula with %s behind it keeps its own lines when it is pasted into a cell',
  (_what, behind, pasted) => {
    const before = `${ALIGNED}| c | draft`;
    const { view, ytext } = openMarkdown(`${before} |`, { anchor: before.length });

    send(view, 'paste', clipboardWith({ 'text/html': `${ofTex('|x|')}${behind}` }));

    expect(ytext.toString()).toBe(`${before}\n\n$$\n|x|\n$$${pasted}\n |`);
  },
);

const FENCE = '```\nhost\n```\n';

test.each([
  ['a callout from Notion', '<aside>\n💡 Rest\n\n</aside>', { 'text/html': NOTION_CALLOUT }],
  ['formatted words', 'rich html', { 'text/html': '<p>rich <b>html</b></p>' }],
  ['an address over selected words', 'https://example.com', {}],
  [
    'text cut in the visual editor, without its comment',
    'Ask Kim',
    { [OK_INTERNAL_CLIPBOARD_MIME]: 'Ask Kim %%note%%' },
  ],
])('%s goes into a code block as the text it is', (_name, plain, others) => {
  for (const [source, anchor] of [
    [FENCE, 4],
    ['Before.\n\n    host\n', 13],
  ] as const) {
    const { view, ytext } = openMarkdown(source, { anchor, head: anchor + 'host'.length });

    send(view, 'paste', clipboardWith({ 'text/plain': plain, ...others }));

    expect(ytext.toString()).toBe(source.replace('host', plain));
  }
});

test.each([
  ['a whole hidden note leaves', { [OK_INTERNAL_CLIPBOARD_MIME]: '%%hidden note%%' }, ''],
  [
    'an item of a hidden list adds only its words to',
    { [OK_INTERNAL_CLIPBOARD_MIME]: '- ask Ana\n', [OK_INTERNAL_TEXT_MIME]: 'ask Ana' },
    'ask Ana',
  ],
])('%s code in the Markdown', (_what, clipboard, words) => {
  const { view, ytext } = openMarkdown(FENCE, { anchor: 6 });

  send(view, 'paste', clipboardWith(clipboard));

  expect(ytext.toString()).toBe(FENCE.replace('host', `ho${words}st`));
});

test.each([
  ['a whole hidden note', '%%\n- ask Ana\n%%\n', '\n\n%%\n- ask Ana\n%%\n\n'],
  ['cells of a hidden table', '| a |\n| - |\n| b |\n', '\n\n| a |\n| - |\n| b |\n\n'],
  ['an item of a hidden list', '- [ask](https://a.example)\n', '[ask](https://a.example)\n'],
  ['a task of a hidden list', '1. [x] ask Ana\n', 'ask Ana\n'],
  ['words with a note among them', 'ask %%Ana%% today\n', 'ask %%Ana%% today\n'],
])('%s pasted into a line of the Markdown fits there', (_what, markdown, fitted) => {
  const { view, ytext } = openMarkdown('Spot finish', { anchor: 4 });

  send(view, 'paste', clipboardWith({ [OK_INTERNAL_CLIPBOARD_MIME]: markdown }));

  expect(ytext.toString()).toBe(`Spot${fitted} finish`);
});

test.each([
  [
    'in front of the words of a cell',
    '| Ana | ‸‸Friday |',
    'behind',
    '| Ana | Room<br />|Friday |',
  ],
  ['behind the words of a cell', '| Ana | Friday‸‸ |', 'before', '| Ana | Friday<br />Room| |'],
  ['into an empty cell', '| Ana | ‸‸ |', 'before behind', '| Ana | Room| |'],
])('a line copied with its line end leaves the row whole %s', (_where, row, ends, becomes) => {
  const table = '| Who | When |\n| --- | --- |\n';
  const copied = clipboardWith({
    'text/plain': 'Room',
    'text/html': `<p data-pm-slice="1 1 []" data-ok-copy="a" data-ok-line-ends="${ends}">Room</p>`,
    [OK_INTERNAL_CLIPBOARD_MIME]: 'Room',
  });
  expect(typedBehindPaste(table + row, copied)).toBe(table + becomes);
});

test.each([
  [
    'in front of the words of a cell',
    '| Who | When |\n| --- | --- |\n| Ana | ‸‸Friday |',
    '| Who | When |\n| --- | --- |\n| Ana | **Room**<br />|Friday |',
  ],
  ['into an empty item', '- a\n- ‸‸\n- c', '- a\n- **Room**\n|\n- c'],
  ['behind words', 'We need‸‸ soon', 'We need\n**Room**\n| soon'],
])('a formatted line copied with both its line ends goes %s', (_where, page, becomes) => {
  const html =
    '<p data-pm-slice="1 1 []" data-ok-copy="a" data-ok-line-ends="before behind"><b>Room</b></p>';
  const copied = clipboardWith({ 'text/plain': '\n**Room**\n', 'text/html': html });
  expect(typedBehindPaste(page, copied)).toBe(becomes);
});

test('a line copied with its line end fits a sentence and a table row at once', () => {
  const page = 'Ask soon\n\n| Who | When |\n| --- | --- |\n| Ana | Friday |';
  const { view, ytext } = openMarkdown(page, { anchor: 4 });
  const cursors = [4, page.indexOf('Friday')].map((at) => EditorSelection.cursor(at));
  view.dispatch({ selection: EditorSelection.create(cursors) });

  send(
    view,
    'paste',
    clipboardWith({
      'text/plain': 'Room\n',
      'text/html': '<p data-pm-slice="1 1 []" data-ok-copy="a" data-ok-line-ends="behind">Room</p>',
      [OK_INTERNAL_CLIPBOARD_MIME]: 'Room',
    }),
  );

  expect(ytext.toString()).toBe(
    page.replace('soon', 'Room\nsoon').replace('Friday', 'Room<br />Friday'),
  );
});

test.each([
  ['a piece of a hidden note goes in as its words', '**plan**', 'plan', 'Run `aplan`.'],
  ['a whole hidden note stays out', '%%plan%%', '', 'Run `a`.'],
])('between backticks in Markdown %s', (_what, written, words, source) => {
  const { view, ytext } = openMarkdown('Run `a`.', { anchor: 'Run `a'.length });
  const formats = { [OK_INTERNAL_CLIPBOARD_MIME]: written, 'text/plain': '' };

  send(
    view,
    'paste',
    clipboardWith(words ? { ...formats, [OK_INTERNAL_TEXT_MIME]: words } : formats),
  );

  expect(ytext.toString()).toBe(source);
});

test('words cut from the title of a hidden component go into the Markdown as they are', () => {
  const { view, ytext } = openMarkdown('Spot finish', { anchor: 4 });

  send(view, 'paste', clipboardWith({ [OK_INTERNAL_TEXT_MIME]: '- draft' }));

  expect(ytext.toString()).toBe('Spot- draft finish');
});

test.each(['copy', 'cut'] as const)(
  'a %s of Markdown carries its characters, and as HTML shows them as code',
  async (kind) => {
    const source = '# Head\n\n<b>raw</b> & `code`';
    const { view, ytext } = openMarkdown(`${source}\n\nrest`, everything(source));
    const clipboard = new DataTransfer();

    send(view, kind, clipboard);

    expect(clipboard.getData('text/plain')).toBe(source);
    const copied = new DOMParser().parseFromString(clipboard.getData('text/html'), 'text/html');
    expect(copied.body.children).toHaveLength(1);
    expect(copied.querySelector('pre > code')?.textContent).toBe(source);
    expect(copied.querySelector('h1, b')).toBeNull();
    expect(ytext.toString()).toBe(kind === 'cut' ? '\n\nrest' : `${source}\n\nrest`);
  },
);

const TYPESCRIPT = 'const x = 1;';

const CUT_IN_THE_VISUAL_EDITOR = {
  [OK_INTERNAL_CLIPBOARD_MIME]: 'Ask <@usr_1> %%note%%\n',
  'text/plain': 'Ask Ada\n',
  'text/html': '<p data-pm-slice="1 1 []">Ask Ada</p>',
};

const SLACK_MESSAGE = { 'text/markdown': '- Soil\n  - Compost', 'text/plain': 'Soil\nCompost' };

test.each([
  [
    'Markdown copied from this editor',
    {
      'text/plain': '# a\n[b](c)',
      'text/html': '<pre class="mdx-component"><code># a</code></pre>',
    },
    '# a\n[b](c)',
  ],
  [
    'text copied from this editor that has no Markdown in it',
    { 'text/plain': 'plain', 'text/html': '<pre class="mdx-component"><code>plain</code></pre>' },
    'plain',
  ],
  [
    'the same text after a browser wrote its HTML anew',
    {
      'text/plain': 'plain',
      'text/html':
        '<meta charset="utf-8"><pre style="caret-color: rgb(0, 0, 0);" class="mdx-component"><code>plain</code></pre>',
    },
    'plain',
  ],
  [
    'Markdown with a formatted copy beside it',
    { 'text/plain': '# a\n\n- b', 'text/html': '<h1>formatted</h1>' },
    '# a\n\n- b',
  ],
  [
    'a Thunderbird reply whose plain text indents the quotation like code',
    {
      'text/plain': '- パン\n- 牛乳\n\n太郎さんの返信:\n\n    卵はいりません。\n\n了解しました。',
      'text/html':
        '<p>- パン<br>- 牛乳</p><div class="moz-cite-prefix">太郎さんの返信:</div><blockquote type="cite"><p>卵はいりません。</p></blockquote><p>了解しました。</p>',
    },
    '\\- パン\\\n\\- 牛乳\n\n太郎さんの返信:\n\n> 卵はいりません。\n\n了解しました。\n',
  ],
  [
    'a web page whose text looks like Markdown, turned into Markdown',
    {
      'text/plain': 'See the guide.\n\n1. Water early\nBefore the sun is high.',
      'text/html':
        '<p>See the <a href="https://example.com/guide">guide</a>.</p><h2>1. Water early</h2><p>Before the sun is high.</p>',
    },
    'See the [guide](https://example.com/guide).\n\n## 1. Water early\n\nBefore the sun is high.\n',
  ],
  [
    'Markdown from Notion, although its HTML has a link the text lacks',
    {
      'text/plain': '- [ ]  Buy beans\n- Read Seed list',
      'text/html':
        '<ul>\n<li>\n<p>[ ]  Buy beans</p>\n</li>\n<li>\n<p>Read <a href="https://app.notion.com/p/1">Seed list</a></p>\n</li>\n</ul>\n<!-- notionvc: 1 -->',
    },
    '- [ ]  Buy beans\n- Read Seed list',
  ],
  [
    'Markdown from Notion that holds a tag without its beginning',
    {
      'text/plain': '- [ ]  Buy beans\n- Close with </Bar>',
      'text/html':
        '<ul>\n<li>\n<p>[ ]  Buy beans</p>\n</li>\n<li>\n<p>Close with &lt;/Bar&gt;</p>\n</li>\n</ul>\n<!-- notionvc: 1 -->',
    },
    '- [ ]  Buy beans\n- Close with </Bar>',
  ],
  [
    'a callout from Notion as one, from its Markdown',
    {
      'text/plain': '- one\n\n<aside>\n💡 Rest\n\n</aside>',
      'text/html': NOTION_CALLOUT,
    },
    '- one\n\n> [!note]\n> Rest',
  ],
  [
    'a callout from Notion as one, from its HTML',
    { 'text/plain': '<aside>\n💡 Rest\n\n</aside>', 'text/html': NOTION_CALLOUT },
    '> [!note]\n> Rest\n',
  ],
  [
    'the tag of a callout from another app as it is',
    {
      'text/plain': '# Plan\n\n<aside>\n💡 Rest\n\n</aside>',
      'text/html': '<h1>Plan</h1><p>&lt;aside&gt;<br>💡 Rest</p><p>&lt;/aside&gt;</p>',
    },
    '# Plan\n\n<aside>\n💡 Rest\n\n</aside>',
  ],
  [
    'a long list from Notion of nothing but to-dos',
    {
      'text/plain': '- [ ]  Water\n'.repeat(20),
      'text/html': `<ul>\n${'<li>\n<p>[ ]  Water</p>\n</li>\n'.repeat(20)}</ul>\n<!-- notionvc: 1 -->`,
    },
    '- [ ]  Water\n'.repeat(20),
  ],
  [
    'Markdown whose HTML only wraps it',
    {
      'text/plain': '# Garden\n\n- **Order** seeds',
      'text/html': '<pre><code># Garden\n\n- **Order** seeds</code></pre>',
    },
    '# Garden\n\n- **Order** seeds',
  ],
  [
    'code from VS Code',
    {
      'vscode-editor-data': '{"mode":"typescript"}',
      'text/plain': TYPESCRIPT,
      'text/html': `<div><span style="color:#fff">${TYPESCRIPT}</span></div>`,
    },
    TYPESCRIPT,
  ],
  [
    'text cut in the visual editor, with its comment and its mention',
    CUT_IN_THE_VISUAL_EDITOR,
    'Ask <@usr_1> %%note%%\n',
  ],
  [
    'a code block with Windows line endings',
    { 'text/html': '<pre><code>one&#13;&#10;two&#13;&#10;three</code></pre>' },
    '```\none\ntwo\nthree\n```\n',
  ],
  [
    'words copied from the visual editor',
    {
      'text/plain': 'plain words',
      'text/html': '<p data-pm-slice="0 0 []">plain <b>words</b></p>',
    },
    'plain words',
  ],
  [
    'web content, turned into Markdown',
    { 'text/plain': 'rich html', 'text/html': '<p>rich <b>html</b></p>' },
    'rich **html**\n',
  ],
  [
    'web content rather than the Markdown beside it',
    {
      'text/markdown': '# From Markdown',
      'text/plain': 'rich html',
      'text/html': '<p>rich <b>html</b></p>',
    },
    'rich **html**\n',
  ],
  [
    'a part of a web page copied on Windows, without the marks around it',
    {
      'text/plain': 'Water the beds',
      'text/html':
        '<html>\r\n<body>\r\n<!--StartFragment--><h2>Water the beds</h2><!--EndFragment-->\r\n</body>\r\n</html>',
    },
    '## Water the beds\n',
  ],
  [
    'text that Chrome also copies from a PDF under the name of HTML',
    {
      'text/plain': 'if a <b then\n rest.',
      'text/html':
        '<html><body>\r\n<!--StartFragment-->if a <b then\n rest.<!--EndFragment-->\r\n</body></html>',
    },
    'if a <b then\n rest.',
  ],
  [
    'a highlighted variable and its value from a web page',
    { 'text/plain': 'SIZE=10', 'text/html': '<p><mark>SIZE</mark>=10</p>' },
    '<mark>SIZE</mark>=10\n',
  ],
  [
    'code from a web page, as a code block',
    { 'text/plain': 'x', 'text/html': '<pre><code>x</code></pre>' },
    '```\nx\n```\n',
  ],
  [
    'a lone block from ChatGPT, as code in its language',
    {
      'text/plain': 'bash\n# Install dependencies\nnpm ci',
      'text/html':
        '<div><span>bash</span></div><pre><code data-code-language="bash"># Install dependencies\nnpm ci</code></pre>',
    },
    '```bash\n# Install dependencies\nnpm ci\n```\n',
  ],
])('pastes %s over the selection', (_what, data, pasted) => {
  const { view, ytext } = openMarkdown('[\nold\n]', { anchor: 2, head: 5 });

  send(view, 'paste', clipboardWith(data));

  expect(ytext.toString()).toBe(`[\n${pasted}\n]`);
  expect(view.state.doc.toString()).toBe(`[\n${pasted}\n]`);
  expect(view.state.selection.main.head).toBe(2 + pasted.length);
});

test.each([
  ['text cut in the visual editor', CUT_IN_THE_VISUAL_EDITOR, 'Ask <@usr_1> %%note%%\n'],
  ['formatted text', { 'text/html': '<p>Ask <b>Ada</b></p>' }, 'Ask **Ada**\n'],
  ['the Markdown of a copied Slack message', SLACK_MESSAGE, '- Soil\n  - Compost'],
])('pastes %s at every cursor, which then stands behind it', (_what, data, pasted) => {
  const { view, ytext } = openMarkdown('A: B: ', { anchor: 0 });
  const cursors = [EditorSelection.cursor(3), EditorSelection.cursor(6)];
  view.dispatch({ selection: EditorSelection.create(cursors) });

  send(view, 'paste', clipboardWith(data));

  expect(ytext.toString()).toBe(`A: ${pasted}B: ${pasted}`);
  expect(view.state.selection.ranges.map(({ head }) => head)).toEqual([
    `A: ${pasted}`.trimEnd().length,
    `A: ${pasted}B: ${pasted}`.length,
  ]);
});

test.each<[string, Readonly<Record<string, string>>, string, string]>([
  [
    'text that cannot be read as Markdown leaves the page its formatting',
    {
      'text/plain': '1. Close the tabs\n\nEnd with </Tabs>.',
      'text/html': '<h2>1. Close the tabs</h2><p>End with <code>&lt;/Tabs&gt;</code>.</p>',
    },
    '## 1. Close the tabs\n\nEnd with `</Tabs>`.\n',
    'mdManagerParse',
  ],
  [
    'HTML that cannot be converted leaves the text',
    {
      'text/plain': '# Garden\n\n- Order seeds',
      'text/html': '<h1>Garden</h1><h2>Beds</h2>'.padEnd(HTML_MAX_BYTES + 1),
    },
    '# Garden\n\n- Order seeds',
    'htmlToMdast',
  ],
])('%s, and the failure is reported once', (_what, data, pasted, stage) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const { view, ytext } = openMarkdown('', { anchor: 0 });

  send(view, 'paste', clipboardWith(data));

  expect(ytext.toString()).toBe(pasted);
  const failures = warn.mock.calls
    .map(([line]) => JSON.parse(String(line)))
    .filter(({ event }) => event === 'clipboard-html-conversion-failed');
  expect(failures).toMatchObject([{ view: 'source', stage }]);
});

test('a paste with Shift held keeps the text and ignores the Markdown and the formatted copy', async () => {
  const { view, ytext } = openMarkdown('', { anchor: 0 });
  await userEvent.keyboard('{Shift>}');

  send(
    view,
    'paste',
    clipboardWith({
      [OK_INTERNAL_CLIPBOARD_MIME]: '%%note%%rich',
      'text/plain': 'rich',
      'text/html': '<p><b>rich</b></p>',
    }),
  );
  await userEvent.keyboard('{/Shift}');

  expect(ytext.toString()).toBe('rich');
});

test('a paste with Shift held brings a piece of a hidden note, which offers no text to other apps', async () => {
  const { view, ytext } = openMarkdown('', { anchor: 0 });
  await userEvent.keyboard('{Shift>}');

  send(view, 'paste', clipboardWith({ [OK_INTERNAL_CLIPBOARD_MIME]: '- ask Ana\n' }));
  await userEvent.keyboard('{/Shift}');

  expect(ytext.toString()).toBe('- ask Ana\n');
});

test.each([
  {
    where: 'at a caret after a Unix line ending',
    source: 'a\nb',
    anchor: 2,
    before: 'a\n',
    inserted: 'red\n\nblue\n',
    after: 'b',
  },
  {
    where: 'at a caret after a Windows line ending',
    source: 'a\r\nb',
    anchor: 2,
    before: 'a\r\n',
    inserted: 'red\r\n\r\nblue\r\n',
    after: 'b',
  },
  {
    where: 'over a selection between a carriage return and a line feed',
    source: 'p\r\na\rQ\nb\r\n',
    anchor: 4,
    head: 5,
    before: 'p\r\na\r',
    inserted: 'red\r\n\r\nblue\r\n',
    after: '\nb\r\n',
  },
])(
  'a formatted paste $where keeps the line endings around it',
  ({ source, anchor, head, before, inserted, after }) => {
    const { view, ytext } = openMarkdown(source, { anchor, head });

    send(view, 'paste', clipboardWith({ 'text/html': '<p>red</p><p>blue</p>' }));

    const page = `${before}${inserted}${after}`;
    expect(ytext.toString()).toBe(page);
    expect(view.state.doc.toString()).toBe(page.replace(/\r\n?/g, '\n'));
  },
);

describe('text copied in the Markdown view', () => {
  const FENCE = '```py\n‸# Beds\n  - beans‸\n```\n';

  function copyFrom(marked: string, kind: 'copy' | 'cut' = 'copy'): DataTransfer {
    const pieces = marked.split('‸');
    const selected = pieces.filter((_, index) => index % 2 === 1);
    const starts = pieces.map((_, index) => pieces.slice(0, index).join('').length);
    const { view } = openMarkdown(pieces.join(''), { anchor: 0 });
    view.dispatch({
      selection: EditorSelection.create(
        selected.map((piece, index) => {
          const from = starts[index * 2 + 1] ?? 0;
          return EditorSelection.range(from, from + piece.length);
        }),
      ),
    });
    const clipboard = new DataTransfer();
    send(view, kind, clipboard);
    expect(clipboard.getData('text/plain')).toBe(selected.join('\n'));
    return clipboard;
  }

  test.each([
    ['a word', 'Water the ‸beans‸ early.', 'Pick @ now.', 'Pick beans now.'],
    ['code and formatted words', 'Call `‸run‸`, **then** ‸*rest*‸.', '@', 'run\n*rest*'],
    ['a word with its space', 'Water the‸ beans‸ early.', 'Pick@ now.', 'Pick beans now.'],
    ['a line', '‸Water the beans.\n‸\nRest.', '@', 'Water the beans.'],
    ['three words', 'Water ‸the beans early‸.', '- one\n- @', '- one\n- the beans early'],
    [
      'formatted words',
      'Water ‸**all** [beans](beans.md)‸.',
      '| a |\n| --- |\n| @ |',
      '| a |\n| --- |\n| **all** [beans](beans.md) |',
    ],
    [
      'lines of a list inside another',
      '- Beds\n‸    - beans\n    - peas\n‸',
      '@',
      '- beans\n- peas',
    ],
    [
      'a point of an inner list with its parent',
      '- Beds\n‸  - beans\n- Paths\n  - gravel‸',
      '@',
      '- beans\n- Paths\n  - gravel',
    ],
    [
      'a point of an inner list with a code block behind the list',
      '- Beds\n‸  - beans\n\n```py\nif dry:\n  water()\n```‸',
      '@',
      '- beans\n\n```py\nif dry:\n  water()\n```',
    ],
    [
      'a point with the one its parent stands beside',
      '- Beds\n  - early\n‸    - beans\n  - late\n    - peas‸',
      '@',
      '- beans\n- late\n  - peas',
    ],
    [
      'a point with the one its parent stands beside and the outer one behind',
      '- Beds\n  - early\n‸    - beans\n  - late\n    - peas\n- Paths‸',
      '@',
      '- beans\n- late\n  - peas\n- Paths',
    ],
    [
      'points that each stand further out',
      '- 1\n  - 2\n    - 3\n      - 4\n‸        - a\n      - b\n    - c\n  - d‸',
      '@',
      '- a\n- b\n- c\n- d',
    ],
    [
      'an inner point with a point of its own and the outer one behind',
      '- Beds\n‸  - early\n    - beans\n- Paths‸',
      '@',
      '- early\n  - beans\n- Paths',
    ],
    [
      'the end of a sentence with indented code behind it',
      'Call‸ this:\n\n    *args*‸\n',
      '@',
      'this:\n\n    *args*',
    ],
    ['a word behind a dash and its space', 'Water‸ - beans‸.', 'Pick@ now.', 'Pick beans now.'],
    ['a sentence with the two spaces before it', 'Dig.‸  Rest now.‸', 'Pick.@', 'Pick.  Rest now.'],
    ['a point of an inner list', '- Beds\n‸    - beans‸', 'Pick @ now.', 'Pick beans now.'],
    ['a point two spaces in', '- Beds\n‸  - beans‸', 'Pick @ now.', 'Pick beans now.'],
    ['a point set in by a tab', '- Beds\n‸\t- beans‸', 'Pick @ now.', 'Pick beans now.'],
    [
      'an indented paragraph of a point',
      '1.  Beds\n\n‸    Water *all* beans.\n‸',
      '@',
      'Water *all* beans.',
    ],
    [
      'an indented paragraph of a point into a sentence',
      '1.  Beds\n\n‸    Water *all* beans‸.\n',
      'Pick@ now.',
      'PickWater *all* beans now.',
    ],
    [
      'indented code with the text behind it',
      '‸    *args*\n\nCall it.‸',
      '@',
      '    *args*\n\nCall it.',
    ],
    ['a code block with its fence', '‸```py\nx = 1\n```‸', '@', '```py\nx = 1\n```'],
    [
      'a whole page without its properties',
      '‸---\ntitle: Garden\n---\n\n# Beds\n\nWater *all* beans.‸',
      '@',
      '# Beds\n\nWater *all* beans.',
    ],
    [
      'a selection from the top through part of the body',
      '‸---\ntitle: Garden\n---\n\nBeans.‸\n\nPeas.',
      '@',
      '---\n\ntitle: Garden\n---\n\nBeans.',
    ],
    ['the properties alone', '‸---\ntitle: Garden\n---‸', '@', '---\n\ntitle: Garden\n---'],
    [
      'a whole page that begins with words between two rules',
      '‸---\nDear editors,\nkeep these words.\n---\n\nThanks.‸',
      '@',
      '---\n\nDear editors,\nkeep these words.\n---\n\nThanks.',
    ],
    [
      'a whole page with an address below it, in a table cell, without its properties',
      '‸---\ntitle: Garden\n---\n\nSee [map].\n\n[map]: /map.md‸',
      '| a |\n| --- |\n| @ |',
      '| a |\n| --- |\n| See [map].<br />[map]: /map.md |',
    ],
    [
      'a passage from the middle of a tab to the text below all of them, in a callout',
      '<Tabs>\n  <Tab label="Oven">\n    Mix.\n\n    ‸Bake *it*. %%ask Ana%%\n  </Tab>\n\n  <Tab label="Pan">\n    Fry it.\n  </Tab>\n</Tabs>\n\nServe.‸',
      '<Callout>\n\nEat.\n\n@\n\n</Callout>',
      '<Callout>\n  Eat.\n\n  Bake *it*. %%ask Ana%%\n\n<Tabs>\n<Tab label="Pan">\n  Fry it.\n</Tab>\n</Tabs>\n\n  Serve.\n</Callout>',
    ],
    [
      'the end of a callout in a sentence',
      '<Callout>\n  Soak, ‸then *rinse*.\n</Callout>‸',
      'Eat @ now.',
      'Eat then *rinse*. now.',
    ],
    [
      'a whole line of a callout that starts with a number',
      '<Callout>\n‸  24. Dezember\n‸</Callout>',
      'Bis @ offen.',
      'Bis 24\\. Dezember offen.',
    ],
    [
      'a passage from a callout to a program below it that starts with a comment',
      '<Callout>\n  ‸Soak.\n</Callout>\n\nRun:\n\n    <!-- Set it -->\n    a()‸',
      '@',
      'Soak.\n\nRun:\n\n    <!-- Set it -->\n    a()',
    ],
    [
      'a passage whose link would take over the address of one in the page, as code',
      '<Callout>\n  ‸Soak.\n</Callout>\n\nSee [map].\n\n[map]: /new.md‸',
      '@\n\nKeep [the map][map].\n\n[map]: /old.md',
      '```\nSoak.\n</Callout>\n\nSee [map].\n\n[map]: /new.md\n```\n\nKeep [the map][map].\n\n[map]: /old.md',
    ],
    [
      'a passage that brings another address for a picture of the page, as code',
      '<Callout>\n  ‸Soak.\n</Callout>\n\n[map]: /new.png‸',
      '@\n\n![Map][map]\n\n[map]: /old.png',
      '```\nSoak.\n</Callout>\n\n[map]: /new.png\n```\n\n![Map][map]\n\n[map]: /old.png',
    ],
    [
      'a passage that brings a link with its address',
      '<Callout>\n  ‸See [it][map].\n</Callout>\n\n[map]: /new.md\n\nDone.‸',
      '@\n\nDry.\n\n[sun]: /old.md',
      'See [it][map].\n\n[map]: /new.md\n\nDone.\n\nDry.\n\n[sun]: /old.md',
    ],
    [
      'a passage that brings another note for a number of the page, as code',
      '<Callout>\n  ‸Soak[^1].\n</Callout>\n\n[^1]: Ask Ana.‸',
      '@\n\nDry[^1].\n\n[^1]: Ask Ben.',
      '```\nSoak[^1].\n</Callout>\n\n[^1]: Ask Ana.\n```\n\nDry[^1].\n\n[^1]: Ask Ben.',
    ],
    [
      'two lines of a callout with the space behind them',
      '<Callout>\n  ‸Soak\n  your ‸beans.\n</Callout>',
      'Please @peas.',
      'Please Soak\nyour peas.',
    ],
    [
      'two lines of a callout with a space in front of them',
      '<Callout>\n ‸ Soak\n  your beans‸.\n</Callout>',
      'Please@ now.',
      'Please Soak\nyour beans now.',
    ],
    [
      'a passage that ends in the title of the next tab, as code',
      '<Tabs>\n  <Tab label="Oven">\n    ‸Mix.\n  </Tab>\n\n  <Tab label="Node >= 1‸8">\n    Fry it.\n  </Tab>\n</Tabs>',
      '@',
      '```\nMix.\n  </Tab>\n\n  <Tab label="Node >= 1\n```',
    ],
    [
      'a passage from a callout to the text below it, in a comment, with its signs',
      '<Callout>\n  ‸Soak.\n</Callout>\n\nDone.‸',
      'Eat %%soon @ now%% here.',
      'Eat %%soon Soak. \\</Callout>  Done. now%% here.',
    ],
    [
      'a numbered line up to the closing tag of its step, inside a sentence, with its number',
      '<Steps>\n  <Step>\n    ‸3. Install *kit*\n  </Step>‸\n</Steps>',
      'See @ now.',
      'See 3\\. Install *kit* now.',
    ],
    [
      'a bare number up to the closing tag of its callout, into a point, as code',
      '<Callout>\n  ‸12.\n</Callout>‸',
      '- Dig.\n- @',
      '- Dig.\n- ```\n  12.\n  </Callout>\n  ```',
    ],
    [
      'a setting between two rules inside a page',
      'Beans.\n\n‸---\n\ntitle: Garden\n\n---\n\nPeas.‸',
      '@',
      '---\n\ntitle: Garden\n\n---\n\nPeas.',
    ],
  ])('%s arrives in a page as Markdown', async (_what, marked, page, pasted) => {
    expect(await pasteInto(page, copyFrom(marked))).toBe(`${pasted}\n`);
  });

  test('a passage from a callout keeps its formatting in a page where a comment was just typed', async () => {
    const editor = await mountClipboardEditor('Go # now.\n\n@');
    const typed = textPosition(editor, '#');
    editor.view.dispatch(editor.state.tr.insertText('%%ask Bo%%', typed, typed + 1));
    const from = textPosition(editor, '@');
    editor.commands.setTextSelection({ from, to: from + 1 });
    const passage = copyFrom('<Callout>\n  ‸Soak.\n</Callout>\n\nThen *rinse*.‸');
    dispatchClipboardEvent(editor, 'paste', passage);
    expect(pageMarkdown.serialize(editor.getJSON())).toMatch(/\n\nSoak\.\n\nThen \*rinse\*\.\n$/);
  });

  test('Undo of a letter typed behind a passage from a callout leaves the passage', async () => {
    const shared = new Y.Doc();
    onTestFinished(() => shared.destroy());
    const editor = await mountClipboardEditor('Eat @ now.', null, { shared });
    joinQuickChangesIntoOneUndoStep(editor);
    const from = textPosition(editor, '@');
    editor.commands.setTextSelection({ from, to: from + 1 });
    dispatchClipboardEvent(editor, 'paste', copyFrom('<Callout>\n  ‸Rinse.\n</Callout>‸'));
    editor.commands.insertContent('x');
    expect(editor.state.doc.textContent).toBe('Eat Rinse.x now.');
    editor.commands.undo();
    expect(editor.state.doc.textContent).toBe('Eat Rinse. now.');
  });

  test('a copied passage holds no word that was not marked, and its text stays as it was', () => {
    const copied = copyFrom(
      '---\ntitle: Garden\n---\n\n<Callout title="Mind %%ask Ana%%">\n  Wear gloves.\n\n  ‸Soak.\n</Callout>\n\nDone.‸ %%tell Ben%%',
    );
    expect(copied.getData('text/plain')).toBe('Soak.\n</Callout>\n\nDone.');
    const html = decodeURIComponent(copied.getData('text/html'));
    expect(html).toContain('Soak.\n\nDone.');
    expect(html).not.toMatch(/Mind|Ana|gloves|Ben|Garden/);
  });

  test('a passage with an address of another window stays out', async () => {
    const copied = copyFrom('<Callout>\n  ‸Soak.\n</Callout>\n\nDone.‸');
    const html = copied.getData('text/html').replace('Done.', '![Map](ok-local-asset%3A%2F%2Fmap)');
    const sent = clipboardWith({ 'text/plain': copied.getData('text/plain'), 'text/html': html });
    expect(await pasteInto('@', sent)).toBe('```\nSoak.\n</Callout>\n\nDone.\n```\n');
  });

  test('a copied passage whose text was changed on the way arrives as it reads then', async () => {
    const copied = copyFrom('<Callout>\n  ‸Soak.\n</Callout>\n\nDone.‸');
    const changed = clipboardWith({
      'text/plain': copied.getData('text/plain').replace('Soak', 'Heat'),
      'text/html': copied.getData('text/html').replace('<code>Soak', '<code>Heat'),
    });
    expect(await pasteInto('@', changed)).toBe('```\nHeat.\n</Callout>\n\nDone.\n```\n');
  });

  test('a whole page that was cut keeps its properties, which stand nowhere else', async () => {
    const cut = copyFrom('‸---\ntitle: Garden\n---\n\nBeans.‸', 'cut');
    expect(await pasteInto('@', cut)).toBe('---\n\ntitle: Garden\n---\n\nBeans.\n');
  });

  test.each([
    ['a name between backticks', 'Call `‸__init__‸` first.', 'See @ now.', 'See __init__ now.'],
    ['a line of a code block', '```py\n‸# Beds‸\n```', 'See @ now.', 'See # Beds now.'],
    ['a whole line of a code block', '```py\n‸# Beds\n‸```', 'See @ now.', 'See # Beds now.'],
    ['lines of a code block', FENCE, 'See @ now.', 'See # Beds\n  - beans now.'],
    ['a line of indented code', 'Beds:\n\n    ‸*args*‸\n', 'See @ now.', 'See *args* now.'],
    ['a numbered line of code', '```py\n‸2. __init__‸\n```', 'See @ now.', 'See 2. __init__ now.'],
    [
      'Markdown shown as code, from inside a code span on',
      '```md\nRead `‸one` and **two**‸.\n```',
      'See @ now.',
      'See one` and **two** now.',
    ],
  ])('%s keeps every character in a sentence', async (_what, marked, page, shown) => {
    const editor = await pageAfterPaste(page, copyFrom(marked));

    expect(editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n')).toBe(shown);
    expect(editor.state.doc.childCount).toBe(1);
  });

  test.each([
    ['See @ now.', '[[ -f beds ]]'],
    ['See @ now.', 'echo "$bed$row"'],
    ['See @ now.', '<!-- dig -->'],
    ['See @ now.', 'dig<br>water'],
    ['See @ now.', '`dig`'],
    ['See @ now.', '[dig](beds.md)'],
    ['See beds==1 or @ now.', 'rows==2'],
  ])(
    'in "%s", the line of code %s reads the same when the page is opened again',
    async (sentence, code) => {
      const saved = await pasteInto(sentence, copyFrom(`~~~\n‸${code}‸\n~~~`));

      const reopened = await mountClipboardEditor(saved);
      expect(reopened.state.doc.textContent).toBe(sentence.replace('@', () => code));
    },
  );

  test('lines of a code block are a code block of their own on an empty line', async () => {
    expect(await pasteInto('@', copyFrom(FENCE))).toBe('```\n# Beds\n  - beans\n```\n');
  });

  test('whole lines of indented code are a code block on an empty line', async () => {
    const copied = copyFrom('Beds:\n\n‸    - *beans*\n    # Peas\n‸\nRest.');

    expect(await pasteInto('@', copied)).toBe('```\n    - *beans*\n    # Peas\n```\n');
  });

  test.each(['-', '#', '1.', '>', '```'])('a lone %s stays to be seen', async (sign) => {
    const shownIn = async (page: string) => {
      const { doc } = (await pageAfterPaste(page, copyFrom(`Type ‸${sign}‸ first.`))).state;
      return doc.children.map(({ type, textContent }) => [type.name, textContent]);
    };

    expect(await shownIn('See @ now.')).toEqual([['paragraph', `See ${sign} now.`]]);
    expect(await shownIn('@')).toEqual([['paragraph', sign]]);
    expect(await shownIn('| a |\n| --- |\n| @ |')).toEqual([['table', `a${sign}`]]);
  });

  test.each([
    ['task', '- [x] &#x20;', { type: 'list', content: [{ attrs: { checked: true } }] }],
    ['open task', '- [ ] &#x20;', { type: 'list', content: [{ attrs: { checked: false } }] }],
    ['code block', '```\n```', { type: 'codeBlock' }],
    ['code block without its last line', '```js', { type: 'codeBlock', attrs: { language: 'js' } }],
  ])('an empty %s stays one', async (_what, block, shown) => {
    const editor = await pageAfterPaste('Beds\n\n@', copyFrom(`‸${block}‸`));

    expect(editor.getJSON().content?.at(-1)).toMatchObject(shown);
  });

  test.each([
    ['the definition of a link', '[ref]: beans.md', '[ref]: beans.md'],
    ['the definition of a footnote', '[^1]: Early.', '[^1]: Early.'],
    ['the first line of a code block', '~~~js', '\\~\\~\\~js'],
    ['a picture on its own line', '![Seal](seal.png)', '![Seal](seal.png)'],
    ['a formula on its own lines', '$$\nx^2\n$$', '$x^2$'],
    ['a done task', '- [x] Pack', '[x] Pack'],
    [
      'a list with tasks',
      '- [x] Pack\n  - [ ] Socks\n- Go',
      '<br />- [x] Pack<br />- [ ] Socks<br />- Go<br />',
    ],
    [
      'a text with two definitions',
      'Beans.\n\n[a]: beans.md\n[b]: peas.md',
      '<br />Beans.<br />[a]: beans.md<br />[b]: peas.md<br />',
    ],
    [
      'a definition in a list',
      '- Beans\n\n  [ref]: beans.md',
      '<br />- Beans<br />[ref]: beans.md<br />',
    ],
    ['an empty code block', '~~~js\n~~~', '<br />\\~\\~\\~js<br />\\~\\~\\~<br />'],
    [
      'a text with a picture and a PDF',
      'Soak.\n\n![Seal](seal.png)\n\n![[plan.pdf]]\n\nRinse.',
      '<br />Soak.<br />![Seal](seal.png)<br />![[plan.pdf]]<br />Rinse.<br />',
    ],
    [
      'a callout with a title',
      '<Callout type="tip" title="Mind">\n\n- Soak\n- Rinse\n\n</Callout>',
      '<br />**Mind**<br />- Soak<br />- Rinse<br />',
    ],
    [
      'two tabs',
      '<Tabs>\n\n<Tab label="Oven">\n\nBake it.\n\n</Tab>\n\n<Tab label="Pan">\n\nFry it.\n\n</Tab>\n\n</Tabs>',
      '<br />**Oven**<br />Bake it.<br />**Pan**<br />Fry it.<br />',
    ],
    ['a diagram', '```mermaid\ngraph TD\n  A --> B\n```', '<br />graph TD<br />  A --> B<br />'],
    ['a line in braces', 'Dear\n\n{name}', '<br />Dear<br />{name}<br />'],
    ['a formula with bars', '$$\n\\|x\\| \\le 1\n$$', '$$\\|x\\| \\le 1$$'],
    [
      'a footnote with a bar and a note over two lines',
      '[^1]: P(A \\| B) holds. <!-- ask Ana\nbefore Friday --> See below.',
      '[^1]: P(A \\| B) holds. <!-- ask Ana before Friday --> See below.',
    ],
    [
      'a component the app does not know, with notes and a table',
      '<Recipe title="a > b %%draft%%">\n\nSoak %%two days%%.\n\n| k |\n| - |\n| v |\n\n</Recipe>',
      '<br /><Recipe title="a > b "><br />Soak %%two days%%.<br />k<br />v<br />\\</Recipe><br />',
    ],
    [
      'a text with a tag that is closed wrongly and a note',
      'Soak.\n\n<Callout>\n\nfoo %%ask Ana%%\n\n</Calout>\n\nRinse.',
      '<br />Soak.<br /><Callout><br />foo %%ask Ana%%<br />\\</Calout><br />Rinse.<br />',
    ],
    [
      'a title with a note and a line break',
      '<Accordion title={"Before %%ask Bo%%\\n\\nAfter"}>\n\nSoak.\n\n</Accordion>',
      '<br />Before %%ask Bo%% After<br />Soak.<br />',
    ],
    [
      'a title with a tag that is never opened, without its note',
      '<Accordion title="Before </Foo> %%ask Bo%%">\n\nSoak.\n\n</Accordion>',
      '<br />Before \\</Foo><br />Soak.<br />',
    ],
    [
      'a note beside a picture and in a title',
      '%%ask Ana%%\n\n![Seal](seal.png)\n\n<Accordion title="More %%ask Bo%%">\n\nSoak.\n\n</Accordion>',
      '<br />%%ask Ana%%<br />![Seal](seal.png)<br />More %%ask Bo%%<br />Soak.<br />',
    ],
  ])('%s goes into a table cell', async (_what, copied, kept) => {
    const pasted = await pasteInto(
      '| a | b |\n| --- | --- |\n| Eat @ now | c |',
      copyFrom(`‸${copied}‸\n`),
    );

    expect(pasted).toBe(`| a | b |\n| --- | --- |\n| Eat ${kept} now | c |\n`);
  });

  test('the definition of a footnote keeps its label in a private note inside a cell', async () => {
    const pasted = await pasteInto(
      '| a |\n| --- |\n| Eat %%ask @ now%% |',
      copyFrom('‸[^1]: Early.‸\n'),
    );

    expect(pasted).toBe('| a |\n| --- |\n| Eat %%ask [^1]: Early. now%% |\n');
  });

  test('a code block with text goes into a table cell as its lines', async () => {
    const copied = copyFrom('‸~~~js\nx = 1\ny = 2\n~~~‸');
    const pasted = await pasteInto('| a |\n| --- |\n| Eat @ now |', copied);

    expect(pasted).toBe('| a |\n| --- |\n| Eat <br />x = 1<br />y = 2<br /> now |\n');
  });

  test('the definition of a link stays one between the paragraphs of a page', async () => {
    const editor = await pageAfterPaste('Eat.\n\n@', copyFrom('‸[ref]: beans.md‸\n'));

    expect(editor.state.doc.lastChild?.type.name).toBe('linkRefDef');
  });

  test('blank lines bring nothing into a sentence', async () => {
    expect(await pasteInto('Pick @now.', copyFrom('Beds‸\n\n‸Rest.'))).toBe('Pick now.\n');
  });

  test('an empty table stays a table', async () => {
    const table = '|  |  |\n| --- | --- |\n|  |  |';

    expect(await pasteInto('@', copyFrom(`‸${table}‸`))).toBe(`${table}\n`);
  });

  test('its box among other content of a page keeps the formatting around it', async () => {
    const page = clipboardWith({
      'text/plain': 'Water early.\n<Timer />',
      'text/html':
        '<p>Water <b>early</b>.</p><pre class="mdx-component"><code>&lt;Timer /&gt;</code></pre>',
    });

    expect(await pasteInto('@', page)).toBe('Water **early**.\n\n```\n<Timer />\n```\n');
  });

  test.each([
    [
      'a page with properties',
      '‸---\ntitle: Garden\n---\n\nBeans.‸',
      '---\ntitle: Garden\n---\n\nBeans.now',
    ],
    ['a word', 'Water the ‸beans ‸early.', 'beans now'],
    ['a whole line of a code block', '```js\n‸return beans;\n‸```', 'return beans;\nnow'],
    ['lines of a list', '‸- beans\n- __peas__‸\n', '- beans\n- __peas__now'],
    ['a list and the paragraph behind it', '‸- beans\n\nRest ‸\n', '- beans\n\nRest now'],
    ['code with blank lines', '```js\n‸a;\n\n\n  b;\n‸```', 'a;\n\n\n  b;\nnow'],
  ])('%s keeps its lines and signs in the Ask box', (_what, marked, draft) => {
    const ask = new Editor({ extensions: composerMentionExtensions(), content: 'now' });
    onTestFinished(() => ask.destroy());

    dispatchClipboardEvent(ask, 'paste', copyFrom(marked));

    expect(serializeComposerContent(ask).instruction).toBe(draft);
  });

  test.each([
    ['lines of a code block', FENCE, '# Beds\n  - beans'],
    ['a name between backticks', 'Call `‸__init__‸` first.', '__init__'],
  ])('%s come back into the Markdown view as they are', (_what, marked, pasted) => {
    const { view, ytext } = openMarkdown('one two', { anchor: 4 });

    send(view, 'paste', copyFrom(marked));

    expect(ytext.toString()).toBe(`one ${pasted}two`);
  });

  async function pageAfterPaste(page: string, clipboard: DataTransfer) {
    const editor = await mountClipboardEditor(page);
    const from = textPosition(editor, '@');
    editor.commands.setTextSelection({ from, to: from + 1 });
    editor.view.focus();
    dispatchClipboardEvent(editor, 'paste', clipboard);
    return editor;
  }

  async function pasteInto(page: string, clipboard: DataTransfer): Promise<string> {
    return pageMarkdown.serialize((await pageAfterPaste(page, clipboard)).getJSON());
  }
});

async function copiedForAnotherBrowser(page: string, marked: string): Promise<DataTransfer> {
  const sender = await mountClipboardEditor(page);
  sender.view.focus();
  const words = marked.trimStart();
  const from = textPosition(sender, words.trimEnd());
  sender.commands.setTextSelection({
    from: from - (marked.length - words.length),
    to: from + words.length,
  });
  const data = new DataTransfer();
  dispatchClipboardEvent(sender, 'copy', data);
  return clipboardWith({
    'text/plain': data.getData('text/plain'),
    'text/html': data.getData('text/html'),
  });
}

test.each([
  ['pnpm lint', 'pnpm lint'],
  ['git diff', 'git diff'],
  ['echo "a  b"', '`echo "a  b"`'],
  ['**bold**', '`**bold**`'],
  ['https://example.org/a', '`https://example.org/a`'],
])('a command carried between browsers stays code in both views: %s', async (command, plain) => {
  const transfer = await copiedForAnotherBrowser(`Use \`${command}\` here.`, command);
  expect(transfer.getData('text/plain')).toBe(plain);
  const { view, ytext } = openMarkdown('Run this.', { anchor: 4, head: 8 });
  send(view, 'paste', transfer);
  expect.soft(ytext.toString()).toBe(`Run \`${command}\`.`);
  const page = await mountClipboardEditor('Run this.');
  page.view.focus();
  page.commands.setTextSelection({ from: 5, to: 9 });
  dispatchClipboardEvent(page, 'paste', transfer);
  expect(pageMarkdown.serialize(page.getJSON())).toBe(`Run \`${command}\`.\n`);
});

test.each([
  [' git status', ' git status', 'Run now.', 3],
  [' git status ', ' git status', 'Run now.', 3],
  [' cp *.ts src/*.js', ' `cp *.ts src/*.js`', 'Run now.', 3],
] as const)(
  'the blank in front of "%s" goes along to another browser',
  async (marked, plain, target, at) => {
    const command = marked.trim();
    const transfer = await copiedForAnotherBrowser(`Use \`${command}\` here.`, marked);
    expect.soft(transfer.getData('text/plain')).toBe(plain);
    const { view, ytext } = openMarkdown(target, { anchor: at });
    send(view, 'paste', transfer);
    expect.soft(ytext.toString()).toBe(`Run \`${command}\` now.`);
    const page = await mountClipboardEditor(target);
    page.view.focus();
    page.commands.setTextSelection(at + 1);
    dispatchClipboardEvent(page, 'paste', transfer);
    expect(pageMarkdown.serialize(page.getJSON())).toBe(`Run \`${command}\` now.\n`);
  },
);

test.each([
  {
    marked: 'git checkout <branch> ',
    from: 'Use `git checkout <branch> --force` here.',
    into: 'Run old now.',
    expected: '`git checkout <branch> `',
  },
  {
    marked: 'git checkout <branch> ',
    from: 'Use `git checkout <branch> --force` here.',
    into: '```sh\nold\n```',
    expected: 'git checkout <branch> ',
  },
  {
    marked: ' git status',
    from: 'Use `git status` here.',
    into: '```sh\nold\n```',
    expected: ' git status',
  },
])(
  '"$marked", marked in "$from", arrives whole in $into',
  async ({ marked, from, into, expected }) => {
    const transfer = await copiedForAnotherBrowser(from, marked);
    const anchor = into.indexOf('old');
    const { view, ytext } = openMarkdown(into, { anchor, head: anchor + 'old'.length });
    send(view, 'paste', transfer);
    expect(ytext.toString()).toBe(into.replace('old', expected));
  },
);

test.each(['- Use `git status` here.', '> Use `git status` here.'])(
  'a command and the blank before it, copied in "%s", arrive in a line of a page in another browser',
  async (page) => {
    const transfer = await copiedForAnotherBrowser(page, ' git status');
    const target = await mountClipboardEditor('Run\n');
    target.view.focus();
    target.commands.setTextSelection({ from: 1, to: 4 });
    dispatchClipboardEvent(target, 'paste', transfer);
    expect(pageMarkdown.serialize(target.getJSON())).toBe('`git status`\n');
  },
);

test('a command pasted without formatting into the Markdown gets no backticks', async () => {
  const sender = await mountClipboardEditor('Run `git status` here.');
  sender.view.focus();
  sender.commands.setTextSelection({ from: 5, to: 15 });
  const data = new DataTransfer();
  dispatchClipboardEvent(sender, 'copy', data);
  const { view, ytext } = openMarkdown('', { anchor: 0 });
  await userEvent.keyboard('{Shift>}');
  send(view, 'paste', data);
  await userEvent.keyboard('{/Shift}');
  expect(ytext.toString()).toBe('git status');
});

const inCell = (command: string) => command.replace('|', '\\|');

test.each(
  ['cat file | sort', 'ls *.ts src/*.js | sort'].flatMap((command) => [
    ['| A | B |\n| --- | --- |\n| old | Next |', command, `\`${inCell(command)}\``],
    ['| A | B |\n| --- | --- |\n| `old` | Next |', command, inCell(command)],
    ['Run `old` here.', command, command],
    ['```sh\nold\n```', command, command],
    ['Run `cat file`old`make` here.', command, ` \`${command}\` `],
  ]),
)('in %s the copied command %s fits the Markdown around it', async (source, command, expected) => {
  const transfer = await copiedForAnotherBrowser(`Run \`${command}\` here.`, command);
  const anchor = source.indexOf('old');
  const { view, ytext } = openMarkdown(source, { anchor, head: anchor + 3 });
  send(view, 'paste', transfer);
  expect(ytext.toString()).toBe(source.replace('old', () => expected));
});

test.each([
  [
    'code and a sentence',
    'ls *.ts src/*.js',
    '```sh\nold\n```\n\nRun old here.',
    '```sh\n`ls *.ts src/*.js`\n```\n\nRun `ls *.ts src/*.js` here.',
  ],
  [
    'the code of a table and a script',
    'cat a | sort',
    '| A |\n| - |\n| `old` |\n\n```sh\nold\n```',
    '| A |\n| - |\n| `cat a \\| sort` |\n\n```sh\ncat a | sort\n```',
  ],
  [
    'a sentence and a table',
    'cat a | sort',
    'Run old here.\n\n| A | Who |\n| - | - |\n| old | Maya |',
    'Run `cat a | sort` here.\n\n| A | Who |\n| - | - |\n| `cat a \\| sort` | Maya |',
  ],
])('pasted at two cursors, in %s, a command fits each place', async (...row) => {
  const [_places, command, source, expected] = row;
  const transfer = await copiedForAnotherBrowser(`Run \`${command}\` here.`, command);
  const places = [...source.matchAll(/old/g)].map(({ index }) => index);
  const { view, ytext } = openMarkdown(source, { anchor: 0 });
  view.dispatch({
    selection: EditorSelection.create(places.map((at) => EditorSelection.range(at, at + 3))),
  });
  send(view, 'paste', transfer);
  expect(ytext.toString()).toBe(expected);
});

test.each([
  ['the last line of a code block', '```sh\nold\n```\n\nNext', '```sh\ngit status\n```\n\nNext'],
  ['a line above a heading', 'old\n## Next', '`git status`\n## Next'],
])('a command pasted over %s with its line end leaves the line below alone', async (...row) => {
  const [_line, source, expected] = row;
  const transfer = await copiedForAnotherBrowser('Run `git status` here.', 'git status');
  const anchor = source.indexOf('old');
  const { view, ytext } = openMarkdown(source, { anchor, head: anchor + 'old\n'.length });
  send(view, 'paste', transfer);
  expect(ytext.toString()).toBe(expected);
});

test('the cursor behind a paste belongs to the pasted words, not to what follows', async () => {
  const source = '```js\nprice = old + 5\n```';
  const anchor = source.indexOf('old');
  const { view } = openMarkdown(source, { anchor, head: anchor + 3 });
  send(view, 'paste', clipboardWith({ 'text/plain': '10' }));
  expect(view.state.sliceDoc(0, view.state.selection.main.head)).toBe('```js\nprice = 10');
  expect(view.state.selection.main.assoc).toBe(-1);
});

test.each([
  ['words of a line', 'old', 'cp *.ts src/*.js here\nnpm test\n```\n\nNext'],
  ['a line and its line end', 'old here\n', 'cp *.ts src/*.js\nnpm test\n```\n\nNext'],
  ['lines down to the next block', 'old here\nnpm test##', 'cp *.ts src/*.js\nNext\n```'],
])('a command pasted over %s in a code block of the page', async (_what, marked, expected) => {
  const command = 'cp *.ts src/*.js';
  const transfer = await copiedForAnotherBrowser(`Run \`${command}\` here.`, command);
  const page = await mountClipboardEditor('```sh\nold here\nnpm test\n```\n\nNext');
  page.view.focus();
  page.commands.setTextSelection({ from: 1, to: 1 + marked.length });
  dispatchClipboardEvent(page, 'paste', transfer);
  expect(pageMarkdown.serialize(page.getJSON())).toBe(`\`\`\`sh\n${expected}\n`);
});

test.each([
  ['a link', 'Read [book][1].\n\n[1]: /new "Title"', 'Read [book][3].\n\n[3]: /new "Title"'],
  ['a footnote', 'Next[^1].\n\n[^1]: New.', 'Next[^4].\n\n[^4]: New.'],
  [
    'the first of two footnotes side by side',
    'Next[^1][^4].\n\n[^1]: New.\n[^4]: Newer.',
    'Next[^6][^4].\n\n[^6]: New.\n[^4]: Newer.',
  ],
  [
    'a linked picture',
    '[![Lake][1]][2]\n\n[1]: /shore.svg\n\n[2]: /atlas',
    '[![Lake][3]][4]\n\n[3]: /shore.svg\n\n[4]: /atlas',
  ],
  [
    'a footnote of the same words with another address',
    'Next[^3].\n\n[^3]: See [map](/new.md).',
    'Next[^4].\n\n[^4]: See [map](/new.md).',
  ],
  [
    'a footnote of the same words that cites another source',
    'Next[^5].\n\n[^5]: See [the plan][1].\n\n[1]: /new',
    'Next[^4].\n\n[^4]: See [the plan][3].\n\n[3]: /new',
  ],
  ['a footnote that nothing in it cites', '[^1]: New.', '[^4]: New.'],
  [
    'a source that nothing in it cites',
    '[It].\n\n[It]: /it\n[1]: /new',
    '[It].\n\n[It]: /it\n[3]: /new',
  ],
  ['a source in brackets', '[It][1].\n\n[1]: </new>', '[It][3].\n\n[3]: </new>'],
  ['a file in a folder', 'Read [it][1].\n\n[1]: new/it.pdf', 'Read [it][3].\n\n[3]: new/it.pdf'],
  ['a page in a folder', 'Read [it][1].\n\n[1]: new/it', 'Read [it][3].\n\n[3]: new/it'],
  ['a file with a blank', '[It][1].\n\n[1]: <New it.pdf>', '[It][3].\n\n[3]: <New it.pdf>'],
  [
    'a link beside a tag with such a name in it',
    '[It][1] <img src="/plan[1].png" alt="Plan [1]">\n\n[1]: /new',
    '[It][3] <img src="/plan[1].png" alt="Plan [1]">\n\n[3]: /new',
  ],
  ['a page named by its month', 'In [02][1].\n\n[1]: 2026/02', 'In [02][3].\n\n[3]: 2026/02'],
  [
    'numbered pictures side by side',
    '![1][a]![2][map] and [it][map].\n\n[a]: /a.png\n\n[map]: /b.png',
    '![1][a]![2][map-2] and [it][map-2].\n\n[a]: /a.png\n\n[map-2]: /b.png',
  ],
  [
    'a source cited alone beside a root',
    'The cube root is $\\sqrt[2]{9}$ [2].\n\n[2]: /new',
    'The cube root is $\\sqrt[2]{9}$ [2][3].\n\n[3]: /new',
  ],
  [
    'a source beside an example of itself',
    'See [it][1].\n\n[1]: /new\n\n<pre><code>\n[It][1].\n\n[1]: /new\n</code></pre>',
    'See [it][3].\n\n[3]: /new\n\n<pre><code>\n[It][1].\n\n[1]: /new\n</code></pre>',
  ],
  [
    'a source beside its number in an address, and behind another link',
    'Call <https://example.com/?ids=[1]>, see [it][1][2][1].\n\n[1]: /new',
    'Call <https://example.com/?ids=[1]>, see [it][3][2][3].\n\n[3]: /new',
  ],
  [
    'a footnote that goes on in the next line of a quote',
    '> Next[^1].\n>\n> [^1]: Same.\n>     Or not.',
    '> Next[^4].\n>\n> [^4]: Same.\n>     Or not.',
  ],
  ['a name in words', 'See [map].\n\n[map]: /new', 'See [map][map-2].\n\n[map-2]: /new'],
  [
    'a number, beside a name with signs of its own',
    'In [it][1] and [that][c\\+\\+].\n\n[1]: /new\n[c\\+\\+]: /newer',
    'In [it][3] and [that][c\\+\\+].\n\n[3]: /new\n[c\\+\\+]: /newer',
  ],
  [
    'a source between two marks in code',
    '`<pre>` Read [it][1]. `</pre>`\n\n[1]: /new',
    '`<pre>` Read [it][3]. `</pre>`\n\n[3]: /new',
  ],
  [
    'a footnote below a mark that is set in',
    'Write:\n\n    <pre>\n\nNext[^1].\n\n[^1]: New.',
    'Write:\n\n    <pre>\n\nNext[^4].\n\n[^4]: New.',
  ],
  [
    'a source in slanted words and right behind Chinese ones',
    'As _[so][2]_, 参见[GitHub][2]、增长[2]。\n\n[2]: /new',
    'As _[so][3]_, 参见[GitHub][3]、增长[2][3]。\n\n[3]: /new',
  ],
  [
    'a section between two dividers',
    '---\n\nRead [book][1].\n\n---\n\n[1]: /new',
    '---\n\nRead [book][3].\n\n---\n\n[3]: /new',
  ],
  [
    'two sources cited in a row',
    'Later. [1][6]\n\n[1]: /new\n\n[6]: /newer',
    'Later. [1][6]\n\n[3]: /new\n\n[6]: /newer',
  ],
  [
    'two badges side by side',
    '[![One][1]][5][![Two][map]][1]\n\n[1]: /one\n\n[5]: /two.svg\n\n[map]: /three.svg',
    '[![One][3]][5][![Two][map-2]][3]\n\n[3]: /one\n\n[5]: /two.svg\n\n[map-2]: /three.svg',
  ],
  [
    'two sources in a quote',
    '> Read [one][1] and [two][5].\n>\n> [1]: /one\n> [5]: /two',
    '> Read [one][3] and [two][5].\n>\n> [3]: /one\n> [5]: /two',
  ],
])(
  'Markdown pasted with %s whose name the page uses gives it a free name',
  (_what, input, expected) => {
    const page = `${[
      'One[^1], three[^3], five[^5] and pending[^2].',
      '[^1]: Same.',
      '[^3]: See [map](/old.md).',
      '[^5]: See [the plan][1].',
      '[1]: /old',
      '[2]: /older',
      '[map]: /places',
      '[c\\+\\+]: /signs',
    ].join('\n\n')}\n\n`;
    const { view, ytext } = openMarkdown(page, { anchor: page.length });
    send(view, 'paste', clipboardWith({ 'text/plain': input }));
    expect(ytext.toString()).toBe(page + expected);
  },
);

test.each([
  ['says the same there', 'Read [book][1].\n\n[1]: /old'],
  ['is free there', 'Read  [book][new] * twice.\n\n[new]: /new'],
  ['leads there in another spelling', 'Read [book][1].\n\n[1]: </old>'],
  ['stands there without its words', '[^1]: Moved here.'],
])('Markdown pasted with a source whose name %s stays as it was copied', (_what, input) => {
  const page = 'Before[^1].\n\n[^1]:\n\n[1]: /old\n\n';
  const { view, ytext } = openMarkdown(page, { anchor: page.length });
  send(view, 'paste', clipboardWith({ 'text/plain': input }));
  expect(ytext.toString()).toBe(page + input);
});

test.each([
  ['on the page', 'Shut </Box> it.', 'Read [book][1].', 'Read [book][2].\n\n[2]: /new'],
  [
    'in the copied text',
    'Shut it.',
    'Read </Box> [book][1].',
    'Read </Box> [book][1].\n\n[1]: /new',
  ],
])(
  'Markdown with its own sources can be pasted with an unfinished tag %s',
  (_where, line, words, expected) => {
    const page = `${line}\n\n[1]: /old\n\n`;
    const { view, ytext } = openMarkdown(page, { anchor: page.length });
    send(view, 'paste', clipboardWith({ 'text/plain': `${words}\n\n[1]: /new` }));
    expect(ytext.toString()).toBe(page + expected);
  },
);

test.each([
  ['an address behind a mark in a sentence', 'See [the report]', '[1]: /new', ' for more.'],
  ['an address in a property over lines', '---\nnote: |\n  ', '[1]: /new', '\n---'],
  ['an address that goes on with the line above', 'Summary\n', '[1]: /new\n\n[It][1].', ''],
  ['an address in a comment in one line', '<!-- Todo ', '[1]: /new', ' -->'],
  ['an address in unformatted text', '<pre>\n', '[1]: /new', '\n</pre>'],
  ['an example in tags for code', '', '<pre><code>\n[It][1].\n\n[1]: /new\n</code></pre>', ''],
  ['an address for an example in code', '', 'Write `[It][1]`.\n\n[1]: /new', ''],
  ['an example that is set in', '', 'Write:\n\n    [It][1].\n\n    [1]: /new', ''],
  ['an address in a formula', '$$\nx\n\n', '[1]: /new', '\n$$'],
  ['a row of values', '', '[1]: 23\nout = row[0][1]', ''],
  ['a row of speeds', '', '[1]: 100km/h\ntop = speeds[1]', ''],
  ['an answer with its question', '', 'Question [1]\n\n[1]: yes/no', ''],
  ['a list of files with a cell', '', '[1]: src/app.ts\nlast = files[0][1]', ''],
  ['a list of files with an index', '', '[1]: src/app.ts\nlast = files[1]', ''],
  ['a value that is set', '', 'items[1] = 7\n\n[1]: https://example.com/new', ''],
  ['a list beside a link', '', 'ids = [1], see [it][1].\n\n[1]: /new', ''],
  ['a list of addresses', '', '[0]: /api/users\n[1]: /api/docs', ''],
  ['a line like a property', '', '---\n\nNote: It fell [1].\n\n---\n\n[It][1].\n\n[1]: /new', ''],
  ['a formula of two', '', '$x_{i} = \\sqrt[1]{8}$ and $E_{x}[1]$ [1].\n\n[1]: /new', ''],
  ['a list in quotes and braces', '', '{"ids": [1]}, see [it][1].\n\n[1]: /new', ''],
  ['signs of a script', '', 'a?.[0][1] + b![1], see [it][1].\n\n[1]: /new', ''],
  ['a list of values', '', 'rows [0][1] and [...rows][1]\n\n[0]: 15\n[1]: 23', ''],
  ['a mark right behind a word', '', 'It fell[1], [as told][1].\n\n[1]: https://example.com', ''],
  ['two marks right behind a word', '', 'It fell[1][6].\n\n[1]: /new\n[6]: /newer', ''],
  ['a link right behind a word', '', 'Read the[quick start][1].\n\n[1]: /new', ''],
  ['a cell beside a link', '', 'In a[i][j][1], f(x)[i][1] and b_[0][1], [it][1].\n\n[1]: /new', ''],
  ['a cell in Chinese letters', '', '数据[i][1]、数据[0][1]，见[表][1]。\n\n[1]: /new', ''],
  ['an example beside a link', '', 'See [it][1].\n\n[1]: /new\n\nSo:\n\n    [1]: /new', ''],
])(
  'Markdown pasted with %s, which may be no source, keeps its names',
  (_what, start, input, end) => {
    const rest = `${end}\n\n[1]: /old\n`;
    const { view, ytext } = openMarkdown(start + rest, { anchor: start.length });
    send(view, 'paste', clipboardWith({ 'text/plain': input }));
    expect(ytext.toString()).toBe(start + input + rest);
  },
);

test.each([
  [
    'a whole line',
    '|Spot\n|Next one.\n\n[1]: /old\n',
    '[It][1].\n\n[1]: /new',
    '[It][2].\n\n[2]: /new\nNext one.\n\n[1]: /old\n',
  ],
  [
    'the lines right above the list of the page',
    'See [that][1].\n|Spot\n\n|[1]: /old\n',
    '[It][1].\n\n[1]: /new\n',
    'See [that][1].\n[It][2].\n\n[2]: /new\n[1]: /old\n',
  ],
  [
    'the properties and the line below them',
    '|---\ntitle: Old\n---\n\nSpot|\n\n[map]: /old\n',
    '---\ntags: [atlas]\n---\n\n[It][map].\n\n[map]: /new',
    '---\ntags: [atlas]\n---\n\n[It][map-2].\n\n[map-2]: /new\n\n[map]: /old\n',
  ],
])(
  'Markdown with its own sources gets free names when it takes the place of %s',
  (_what, marked, input, expected) => {
    const [above, old] = marked.split('|');
    const head = above.length + old.length;
    const { view, ytext } = openMarkdown(marked.replaceAll('|', ''), {
      anchor: above.length,
      head,
    });
    send(view, 'paste', clipboardWith({ 'text/plain': input }));
    expect(ytext.toString()).toBe(expected);
  },
);

test('a free name is none that a formula or a link to a heading has', () => {
  const page = '$x[2]$, [[#Step-2]], [it][1].\n\n[1]: /old\n\n[#step]: /older\n\n';
  const { view, ytext } = openMarkdown(page, { anchor: page.length });
  const input = (one: string, step: string) =>
    `[It][${one}], [that][${step}].\n\n[${one}]: /new\n\n[${step}]: /newer`;
  send(view, 'paste', clipboardWith({ 'text/plain': input('1', '#step') }));
  expect(ytext.toString()).toBe(page + input('3', '#step-3'));
});

test('Markdown with its own sources leaves a link of the page that ends where it begins', () => {
  const page = 'See [map]\n\n[map]: /old\n';
  const { view, ytext } = openMarkdown(page, { anchor: page.indexOf('\n') });
  send(view, 'paste', clipboardWith({ 'text/plain': ' and [this][map].\n\n[map]: /new' }));
  const pasted = ' and [this][map-2].\n\n[map-2]: /new';
  expect(ytext.toString()).toBe(page.replace('\n', `${pasted}\n`));
});

test('Markdown with its own sources stays as it was copied in a code block', () => {
  const page = '[1]: /old\n\n```md\n\n```\n';
  const { view, ytext } = openMarkdown(page, { anchor: page.indexOf('\n\n```\n', 12) + 1 });
  const input = 'Read [book][1].\n\n[1]: /new';
  send(view, 'paste', clipboardWith({ 'text/plain': input }));
  expect(ytext.toString()).toBe(page.replace('```md\n', `\`\`\`md\n${input}`));
});
