import {
  renderWikiLink,
  type WikiLinkAttrs,
} from '@inkeep/openknowledge-core/extensions/wiki-link';
import { extractHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { createElement } from 'react';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import type { listBrainEntries } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import type { listWikiLinkTargetHeadings } from '@/lib/document-versions-client';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from '../../src/editor/clipboard/clipboard-editor.test-helper';
import { createEditorClipboard } from '../../src/editor/clipboard/editor-clipboard';
import { EditorContent } from '../../src/editor/EditorContent';
import {
  insertLocal,
  joinQuickChangesIntoOneUndoStep,
  textPosition,
} from '../../src/editor/editor-rig.test-helper';
import { headingAnchorTargets } from '../../src/editor/extensions/heading-anchors';
import { sharedExtensions } from '../../src/editor/extensions/shared';

const listPages = vi.hoisted(() => vi.fn<typeof listBrainEntries>());
vi.mock('@/lib/brain-listing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-listing')>()),
  listBrainEntries: listPages,
}));
const listHeadings = vi.hoisted(() => vi.fn<typeof listWikiLinkTargetHeadings>());
vi.mock('@/lib/document-versions-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/document-versions-client')>()),
  listWikiLinkTargetHeadings: listHeadings,
}));

beforeEach(() => {
  __resetDocumentListInflightForTests();
  listHeadings.mockResolvedValue([]);
  listPages.mockResolvedValue(
    listingOf([
      {
        kind: 'document',
        documentPath: 'Planets',
        docExt: '.md',
        title: 'Planets',
        isSymlink: false,
        targetPath: null,
      },
    ]),
  );
});

type Shown =
  | string
  | { readonly text: string; readonly href: string; readonly linkStyle: 'gfm-autolink' | 'inline' }
  | { readonly formula: string; readonly sourceDelimiter: '$' | '$$' }
  | { readonly page: string };

const address = (text: string): Shown => ({ text, href: text, linkStyle: 'gfm-autolink' });
const link = (text: string, href: string): Shown => ({ text, href, linkStyle: 'inline' });
const pageLink = (source: string): Shown => ({ page: source });
const formula = (source: string, sourceDelimiter: '$' | '$$'): Shown => ({
  formula: source,
  sourceDelimiter,
});

function shown(editor: Editor): Shown[] {
  const pieces: Shown[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'mathInline') {
      pieces.push({ formula: node.attrs.formula, sourceDelimiter: node.attrs.sourceDelimiter });
    } else if (node.type.name === 'wikiLink') {
      const { target, alias, anchor } = node.attrs as WikiLinkAttrs;
      pieces.push({ page: renderWikiLink({ target, alias, anchor }) });
    } else if (node.isText) {
      const text = node.text ?? '';
      const mark = node.marks.find(({ type }) => type.name === 'link');
      pieces.push(mark ? { text, href: mark.attrs.href, linkStyle: mark.attrs.linkStyle } : text);
    } else if (node.isInline) pieces.push(`<${node.type.name}>`);
  });
  return pieces;
}

type Formatted = [text: string, formats: string[]];

function formatted(editor: Editor): Formatted[] {
  const pieces: Formatted[] = [];
  editor.state.doc.descendants((node) => {
    if (!node.isInline) return;
    const text = node.text ?? `<${node.type.name}>`;
    const formats = node.marks.map(({ type }) => type.name).filter((name) => name !== 'escapeMark');
    const last = pieces.at(-1);
    if (last && last[1].join() === formats.join()) last[0] += text;
    else pieces.push([text, formats]);
  });
  return pieces;
}

function putCaretAtEnd(editor: Editor): void {
  editor.view.focus();
  expect(editor.view.hasFocus()).toBe(true);
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
}

function openPage(source = ''): { editor: Editor; page: Y.Doc } {
  const page = new Y.Doc();
  const host = document.body.appendChild(document.createElement('div'));
  const clipboard = createEditorClipboard({});
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, Collaboration.configure({ document: page })],
    editorProps: clipboard.editorProps,
  });
  clipboard.attach(editor.view);
  onTestFinished(() => {
    editor.destroy();
    host.remove();
    page.destroy();
  });
  if (source !== '') editor.commands.setContent(markdown.parse(source));
  putCaretAtEnd(editor);
  return { editor, page };
}

async function type(text: string): Promise<void> {
  await userEvent.keyboard(text.replace(/[[{]/g, '$&$&'));
}

async function handOver(text: string): Promise<void> {
  await cdp().send('Input.insertText', { text });
}

const saved = (editor: Editor) => markdown.serialize(editor.getJSON());

const undo = () => userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
const redo = () => userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');

describe('typing into a page', () => {
  test.each<[string, string, Shown[]]>([
    ['a web address and a space', 'https://example.com ', [address('https://example.com'), ' ']],
    ['a file name and a space', 'AGENTS.md ', ['AGENTS.md ']],
    ['a Markdown link', '[docs](https://example.com)', [link('docs', 'https://example.com')]],
    ['a Markdown link to a page', '[guide](/docs/start)', [link('guide', '/docs/start')]],
    [
      'a Markdown link and the rest of the sentence',
      '[docs](https://example.com). Next',
      [link('docs', 'https://example.com'), '. Next'],
    ],
    [
      'two Markdown links in a row',
      '[a](https://a.example)[b](https://b.example)',
      [link('a', 'https://a.example'), link('b', 'https://b.example')],
    ],
    [
      'a Markdown link behind a backtick used as an apostrophe',
      'it`s [docs](https://example.com)',
      ['it`s ', link('docs', 'https://example.com')],
    ],
    ['a Markdown link to nowhere', '[x]()', ['[x]()']],
    ['a Markdown link to a script', '[x](javascript:alert)', ['[x](javascript:alert)']],
    [
      'a page link and the rest of the sentence',
      'See [[Plan]] ok',
      ['See ', pageLink('[[Plan]]'), ' ok'],
    ],
    ['a page link to a heading', '[[Plan#Goals]]', [pageLink('[[Plan#Goals]]')]],
    ['a page link with its own words', '[[Plan|the plan]]', [pageLink('[[Plan|the plan]]')]],
    ['two page links in a row', '[[Plan]][[Notes]]', [pageLink('[[Plan]]'), pageLink('[[Notes]]')]],
    ['a page link in brackets', '[[[Plan]]]', ['[', pageLink('[[Plan]]'), ']']],
    ['a page link to nowhere', '[[ ]]', ['[[ ]]']],
    ['a page embed', '![[Plan]]', ['![[Plan]]']],
    ['a page link with a backslash before it', String.raw`\[[Plan]]`, [String.raw`\[[Plan]]`]],
    [
      'a page link behind a backslash of its own',
      String.raw`\\[[Plan]]`,
      [String.raw`\\`, pageLink('[[Plan]]')],
    ],
    [
      'double brackets in the address of a link',
      '[Board](./[[Plan]].md) ok',
      [link('Board', './[[Plan]].md'), ' ok'],
    ],
    ['a formula in double dollars', '$$x+y$$', [formula('x+y', '$$')]],
    ['a formula in single dollars', 'sum: $a+b$', ['sum: ', formula('a+b', '$')]],
    ['two prices', 'between $5 and $10', ['between $5 and $10']],
    [
      'a sentence between two prices',
      'Paper costs $12. Each extra roll costs 18$ today',
      ['Paper costs $12. Each extra roll costs 18$ today'],
    ],
    ['an ion', '$2Na^+$', [formula('2Na^+', '$')]],
    ['words between double dollars', '$$12 each roll 18$$', [formula('12 each roll 18', '$$')]],
    ['a dollar right after a word', 'foo$x$', ['foo$x$']],
    ['dollars around spaced text', '$ x $', ['$ x $']],
  ])('%s: %s', async (_what, typed, shows) => {
    const { editor } = openPage();

    await type(typed);

    expect(shown(editor)).toEqual(shows);
  });

  test.each<[string, string, Formatted[]]>([
    ['a sum', 'It is 5 * 3 * 2 now', [['It is 5 * 3 * 2 now', []]]],
    ['a sum with a blank behind one star', 'It is 5 * 3*2 now', [['It is 5 * 3*2 now', []]]],
    ['a sum without blanks', 'It is 5*3*2 now', [['It is 5*3*2 now', []]]],
    ['names of files', '*.md and *.txt', [['*.md and *.txt', []]]],
    ['powers in Python', 'so 2 ** 3 ** 4', [['so 2 ** 3 ** 4', []]]],
    ['two names with an underscore', '_id and _rev', [['_id and _rev', []]]],
    ['a name behind an underscore', 'call _load_config first', [['call _load_config first', []]]],
    ['a name behind two', 'call __load__config first', [['call __load__config first', []]]],
    ['a name with a number', 'see _load_2 first', [['see _load_2 first', []]]],
    [
      'a slanted part in front of a word',
      '*pre*fix',
      [
        ['pre', ['emphasis']],
        ['fix', []],
      ],
    ],
    [
      'italics before a comma',
      '_soon_, then',
      [
        ['soon', ['emphasis']],
        [', then', []],
      ],
    ],
    ['two comparisons', 'x == 1 or y == 2', [['x == 1 or y == 2', []]]],
    ['two pairs of tildes', 'a ~~ b ~~ c', [['a ~~ b ~~ c', []]]],
    ['a range of prices', 'Tickets cost $5-$10', [['Tickets cost $5-$10', []]]],
    ['a range of prices with a dash', '$20–$30 per kit', [['$20–$30 per kit', []]]],
    ['prices with a stroke', '$15/$20 or $1.2M/$1.5M', [['$15/$20 or $1.2M/$1.5M', []]]],
    ['a price and its sum', '$5 x 3=$15', [['$5 x 3=$15', []]]],
    ['two prices and a comma', '$5/mo,$1,000/mo', [['$5/mo,$1,000/mo', []]]],
    ['amounts with a unit', '$30/100g,$50/200g', [['$30/100g,$50/200g', []]]],
    ['three prices', '$5-$10-$15', [['$5-$10-$15', []]]],
    ['prices for each month', '$5/mo–$1,000/mo', [['$5/mo–$1,000/mo', []]]],
    [
      'every sign around words',
      '*a* **b** ~~c~~ ==d e== f',
      [
        ['a', ['emphasis']],
        [' ', []],
        ['b', ['strong']],
        [' ', []],
        ['c', ['strike']],
        [' ', []],
        ['d e', ['highlight']],
        [' f', []],
      ],
    ],
  ])('%s: %s', async (_what, typed, shows) => {
    const { editor } = openPage();

    await type(typed);

    expect(formatted(editor)).toEqual(shows);
    expect(formatted(openPage(saved(editor)).editor)).toEqual(shows);
  });

  test('a web address and Enter: the address becomes a link', async () => {
    const { editor } = openPage();

    await userEvent.keyboard('https://example.com{Enter}');

    expect(shown(editor)).toEqual([address('https://example.com')]);
  });

  test('a web address is a link by the time the page is read', async () => {
    const { editor } = openPage();

    await type('see https://example.com now');

    expect(markdown.serialize(editor.getJSON())).toBe('see https://example.com now\n');
    expect(shown(editor)).toEqual(['see ', address('https://example.com'), ' now']);
  });

  test('a web address after a page link: only the address becomes a link', async () => {
    const { editor } = openPage('[[Some Page]]');

    await type(' https://example.com ');

    expect(shown(editor)).toEqual([
      pageLink('[[Some Page]]'),
      ' ',
      address('https://example.com'),
      ' ',
    ]);
  });
});

describe('typing between backticks', () => {
  test.each([
    ['two stars', '`ls *.log *.gz` now'],
    ['two variables', '`$HOST:$PORT` now'],
    ['double equals signs', '`a == b == c` now'],
    ['a link', '`[x](y)` now'],
    ['a link behind a star', '`*[x](y)` now'],
    ['two stars behind Chinese words', '使用`ls *.log *.gz`命令'],
  ])('keeps %s: %s', async (_what, typed) => {
    const { editor } = openPage();

    await type(typed);

    expect(saved(editor)).toBe(`${typed}\n`);
  });

  test.each([
    ['behind the closing backtick', '`a*b` and *c*', '`a*b` and *c*\n'],
    ['behind a backtick used as an apostrophe', 'it`s *late*', 'it`s *late*\n'],
  ])('and formats again %s: %s', async (_where, typed, file) => {
    const { editor } = openPage();

    await type(typed);

    expect(saved(editor)).toBe(file);
  });
});

describe('typing, saving, opening and the list of headings agree on what is a formula', () => {
  const holdsFormula = ({ editor }: { editor: Editor }) =>
    shown(editor).some((piece) => typeof piece !== 'string');

  test.each([
    ['an amount', '12 + 18', true],
    ['words in a row', '12 each roll 18', false],
    ['an escaped full stop between words', '12 each\\. Roll 18', false],
    ['a comma between words', '12 each, roll 18', false],
    ['a thin space between letters', '2 dx\\, dy', true],
    ['words in a command', '3 \\text{ apples and pears}', true],
    ['words in its second argument', '1 + \\frac{one part} {all the parts}', true],
    ['words after its argument in brackets', '2 \\sqrt[3]{ab cd}', true],
    ['words in brackets', '12 [each roll] 18', false],
  ])('%s: %s', async (_what, span, isFormula) => {
    const typed = openPage();
    await type(`$${span}$`);
    const heading = `# Rolls $${span}$ now`;
    const [listed] = extractHeadings(heading);
    const [shownId] = headingAnchorTargets(openPage(heading).editor.state.doc);

    expect({
      typed: holdsFormula(typed),
      typedAndOpened: holdsFormula(openPage(saved(typed.editor))),
      savedInSingleDollars:
        markdown.serialize({
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'mathInline', attrs: { formula: span, sourceDelimiter: '$' } }],
            },
          ],
        }) === `$${span}$\n`,
      opened: holdsFormula(openPage(`$${span}$\n`)),
      leftOutOfTheHeadingList: listed.slug === 'rolls-now',
    }).toEqual({
      typed: isFormula,
      typedAndOpened: isFormula,
      savedInSingleDollars: isFormula,
      opened: isFormula,
      leftOutOfTheHeadingList: isFormula,
    });
    expect(listed.slug).toBe(shownId.id);
  });
});

describe('a Markdown link becomes one only at its own closing parenthesis', () => {
  test.each<[string, string, string, string, string]>([
    [
      'balanced parentheses',
      '[Board](./Studio%20(Blue)',
      '/Board.md)',
      './Studio%20(Blue)/Board.md',
      '[Board](./Studio%20(Blue)/Board.md)',
    ],
    [
      'nested parentheses',
      '[Board](./Shelf%20(Part%20(A))',
      '/Board.md)',
      './Shelf%20(Part%20(A))/Board.md',
      '[Board](./Shelf%20(Part%20(A))/Board.md)',
    ],
    [
      'an escaped parenthesis',
      String.raw`[Board](./Odd%20\)`,
      '/Board.md)',
      './Odd%20)/Board.md',
      String.raw`[Board](./Odd%20\)/Board.md)`,
    ],
    [
      'an unpaired parenthesis in angle brackets',
      '[Board](<./Odd%20)',
      '/Board.md>)',
      './Odd%20)/Board.md',
      String.raw`[Board](./Odd%20\)/Board.md)`,
    ],
    [
      'spaces in angle brackets',
      '[Board](<./Studio (Blue)',
      '/Board.md>)',
      './Studio (Blue)/Board.md',
      '[Board](<./Studio (Blue)/Board.md>)',
    ],
    [
      'an escaped angle bracket',
      String.raw`[Board](<./Odd Name\>)`,
      '/Board.md>)',
      './Odd Name>)/Board.md',
      String.raw`[Board](<./Odd Name\>)/Board.md>)`,
    ],
    [
      'a leading angle bracket and a space',
      String.raw`[Board](<\<Draft\>`,
      '/Board Notes.md>)',
      '<Draft>/Board Notes.md',
      String.raw`[Board](<\<Draft\>/Board Notes.md>)`,
    ],
    [
      'a leading angle bracket and an unpaired parenthesis',
      String.raw`[Board](<\<Draft\>`,
      '/Board(Notes.md>)',
      '<Draft>/Board(Notes.md',
      String.raw`[Board](<\<Draft\>/Board(Notes.md>)`,
    ],
    [
      'the shape of another link',
      '[Board](./[Draft](v1)',
      '/Board.md)',
      './[Draft](v1)/Board.md',
      '[Board](./[Draft](v1)/Board.md)',
    ],
    [
      'the shape of another link in angle brackets',
      '[Board](<./[Draft](v1)',
      ' Notes/Board.md>)',
      './[Draft](v1) Notes/Board.md',
      '[Board](<./[Draft](v1) Notes/Board.md>)',
    ],
  ])('an address with %s: %s then %s', async (_what, inner, rest, href, saved) => {
    const { editor } = openPage();

    await type(inner);
    expect(shown(editor)).toEqual([inner]);
    await type(rest);

    expect(shown(editor)).toEqual([link('Board', href)]);
    expect(markdown.serialize(editor.getJSON())).toBe(`${saved}\n`);
  });

  const board = link('Board', './Board.md');
  test.each<[string, string, Shown[]]>([
    [
      'an unfinished address in angle brackets',
      '[Draft](<unfinished [Board](<./Board.md>)',
      ['[Draft](<unfinished ', board],
    ],
    [
      'escaped brackets',
      String.raw`\[draft\] [Board](./Board.md)`,
      [String.raw`\[draft\] `, board],
    ],
    ['one escaped bracket', String.raw`[a \] [Board](./Board.md)`, [String.raw`[a \] `, board]],
    [
      'an unfinished link in inline code',
      '`[Draft](<unfinished` see [Board](./Board.md)',
      ['[Draft](<unfinished', ' see ', board],
    ],
    [
      'an unfinished address and inline code',
      '[Draft](<unfinished `sample` [Board](./Board>)',
      ['[Draft](<unfinished ', 'sample', ' ', link('Board', './Board>')],
    ],
  ])('after %s, only the link is replaced', async (_what, typed, shows) => {
    const { editor } = openPage();

    await type(typed);

    expect(shown(editor)).toEqual(shows);
  });

  test('after an unfinished address on the line above, only the link is replaced', async () => {
    const { editor } = openPage();

    await type('[Draft](<unfinished');
    await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
    await type('[Board](./Board.md)');

    expect(shown(editor)).toEqual(['[Draft](<unfinished', '<hardBreak>', board]);
  });

  test('a closing parenthesis typed over a selected character finishes the link', async () => {
    const { editor } = openPage();

    await type('[Board](./Board.mdX');
    await userEvent.keyboard('{Shift>}{ArrowLeft}{/Shift}');
    await type(')');

    expect(shown(editor)).toEqual([board]);
  });

  test('a text replacement of the system that expands into a link becomes one', async () => {
    const { editor } = openPage();
    await type('see ref');

    const text = editor.view.dom.lastElementChild?.lastChild;
    if (!(text instanceof Text)) throw new Error('The typed paragraph has no text');
    text.replaceData(text.length - 'ref'.length, 'ref'.length, '[Board](./Board.md)');

    await expect.poll(() => shown(editor)).toEqual(['see ', board]);
  });
});

test('an underscore put into a name leaves the name as it is', async () => {
  const { editor } = openPage('call loadconfig first');
  editor.commands.setTextSelection(textPosition(editor, 'load'));

  await type('_');
  editor.commands.setTextSelection(textPosition(editor, 'config'));
  await type('_');

  expect(formatted(editor)).toEqual([['call _load_config first', []]]);
});

test('italics stay when an input method writes on behind them', async () => {
  const { editor } = openPage();
  await type('_soon_');

  await cdp().send('Input.imeSetComposition', { text: 'n', selectionStart: 1, selectionEnd: 1 });
  await handOver('你');

  expect(formatted(editor)).toEqual([
    ['soon', ['emphasis']],
    ['你', []],
  ]);
});

test('bold switched on behind italics stays, and so do the italics', async () => {
  const { editor } = openPage();
  await type('_soon_');

  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');
  await type('er');

  expect(formatted(editor)).toEqual([
    ['soon', ['emphasis']],
    ['er', ['strong']],
  ]);
});

describe('a link finished by an input method', () => {
  const compose = (text: string) =>
    cdp().send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  const commit = (text: string) => cdp().send('Input.insertText', { text });
  const nextTask = () => new Promise((resolve) => setTimeout(resolve));
  const typed = '[Board](./Shelf(v1).md)';

  async function undoTypedLink(text: string): Promise<Editor> {
    const { editor } = openPage();
    await type(text);
    expect(shown(editor)).toContainEqual(link('Board', './Shelf(v1).md'));
    await undo();
    expect(shown(editor)).toEqual([text]);
    putCaretAtEnd(editor);
    return editor;
  }

  async function selectBack(characters: number): Promise<void> {
    await userEvent.keyboard(`{Shift>}${'{ArrowLeft}'.repeat(characters)}{/Shift}`);
  }

  test.each<[string, string, string[], string, Shown]>([
    [
      'its closing parenthesis alone',
      '[Board](./Shelf(v1).md',
      [')'],
      ')',
      link('Board', './Shelf(v1).md'),
    ],
    [
      'a candidate revised before it is chosen',
      '[Board](./',
      ['a)', 'b)'],
      'b)',
      link('Board', './b'),
    ],
    [
      'a candidate shown with one character more',
      '[Board](./',
      ['a)x'],
      'a)',
      link('Board', './a'),
    ],
    ['the closing brackets of a page link', '[[Plan', [']]'], ']]', pageLink('[[Plan]]')],
  ])('%s: the text becomes a link', async (_what, before, candidates, chosen, becomes) => {
    const editor = await mountClipboardEditor('');
    putCaretAtEnd(editor);
    await type(before);

    for (const candidate of candidates) {
      await compose(candidate);
      expect(shown(editor)).toEqual([before + candidate]);
    }
    await commit(chosen);

    await expect.poll(() => shown(editor)).toEqual([becomes]);
  });

  test('an edit by someone else above the open composition leaves the text as typed', async () => {
    const { editor, page } = openPage('Opening words.\n\nseed');
    editor.commands.setTextSelection({
      from: editor.state.doc.content.size - 1 - 'seed'.length,
      to: editor.state.doc.content.size - 1,
    });
    await type('[Board](./Shelf(v1).md');
    await compose(')');
    expect(editor.view.composing).toBe(true);
    const theirs = new Y.Doc();
    onTestFinished(() => theirs.destroy());
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(page));
    const paragraph = theirs.getXmlFragment('default').get(0);
    const words = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
    if (!(words instanceof Y.XmlText)) throw new Error('The page has no first paragraph');
    words.delete(0, words.length);
    Y.applyUpdate(page, Y.encodeStateAsUpdate(theirs), 'their edit');
    expect(editor.view.dom.firstElementChild?.textContent).toBe('');

    await commit(')');
    await nextTask();

    expect(shown(editor)).toEqual([typed]);
  });

  test('a canceled composition after an undone link keeps it as typed', async () => {
    const editor = await undoTypedLink(typed);

    await compose('日本');
    expect(shown(editor)).toEqual([`${typed}日本`]);
    await compose('');
    await nextTask();

    expect(shown(editor)).toEqual([typed]);
  });

  test.each<[string, string[]]>([
    ['at once', ['日本', '.md)']],
    ['after a wider candidate', ['.MD)', '日本', '.md)']],
  ])(
    'reopening the end of an undone link and canceling %s keeps it as typed',
    async (_when, candidates) => {
      const editor = await undoTypedLink(typed);
      await selectBack('.md)'.length);

      for (const candidate of candidates) {
        await compose(candidate);
        expect(shown(editor)).toEqual([`[Board](./Shelf(v1)${candidate}`]);
      }
      await commit('.md)');
      await nextTask();

      expect(shown(editor)).toEqual([typed]);
    },
  );

  test('changing only the words before an undone link keeps it as typed', async () => {
    const editor = await undoTypedLink(`日本 ${typed}`);
    await selectBack(`日本 ${typed}`.length);

    await compose(`にほん ${typed}`);
    await commit(`にほん ${typed}`);
    await nextTask();

    expect(shown(editor)).toEqual([`にほん ${typed}`]);
  });

  test('changing the end of an undone link makes a link to the new address', async () => {
    const editor = await undoTypedLink(typed);
    await selectBack('.md)'.length);

    await compose('.txt)');
    await commit('.txt)');

    await expect.poll(() => shown(editor)).toEqual([link('Board', './Shelf(v1).txt')]);
  });
});

test('a page link typed to its end wins over the page highlighted in the menu', async () => {
  const editor = await mountClipboardEditor('');
  putCaretAtEnd(editor);

  await type('See [[Plan');
  await expect.element(page.getByRole('option', { selected: true })).toMatchTextContent('Planets');
  await type(']] ok');

  expect(shown(editor)).toEqual(['See ', pageLink('[[Plan]]'), ' ok']);
});

test('a page link typed with spaces inside its brackets is saved as typed', async () => {
  const { editor } = openPage();

  await type('[[ Plan | the plan ]]');

  expect(shown(editor)).toEqual([pageLink('[[Plan|the plan]]')]);
  expect(saved(editor)).toBe('[[ Plan | the plan ]]\n');
});

test('a page link typed with an empty heading is saved as the file would be', async () => {
  const { editor } = openPage();

  await type('[[Plan# |the plan]]');

  expect(shown(editor)).toEqual([pageLink('[[Plan|the plan]]')]);
  expect(saved(editor)).toBe(markdown.serialize(markdown.parse('[[Plan# |the plan]]')));
});

test('a page link typed in bold text stays bold', async () => {
  const { editor } = openPage();

  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');
  await type('see [[Plan]] now');

  expect(saved(editor)).toBe('**see [[Plan]] now**\n');
});

describe('text that a program hands over in one piece', () => {
  const NEXT = 'Second short line stays.\n';

  test.each(['`xy`', '**xy**', '__xy__', '*xy*', '_xy_', '~~xy~~', '==xy==', '**東京**'])(
    'ending in %s is formatted, leaves the next paragraph alone and goes with one Undo',
    async (formatted) => {
      const source = `First short line.\n\n${NEXT}`;
      const { editor } = openPage(source);
      editor.commands.setTextSelection(textPosition(editor, 'line.') + 'line.'.length);

      await handOver(` abc defg hij ${formatted}`);

      expect(saved(editor)).toBe(`First short line. abc defg hij ${formatted}\n\n${NEXT}`);
      expect(editor.state.doc.firstChild?.textContent).toBe(
        `First short line. abc defg hij ${formatted.replace(/[`*_~=]/g, '')}`,
      );

      await undo();
      expect(saved(editor)).toBe(source);
    },
  );

  test.each([
    ['a paragraph', 'Here | and words behind it\n'],
    ['a list item', '- Here | and words behind it\n- Next item\n'],
    ['a table cell', '| Name | Note |\n| --- | --- |\n| Here | and words | Last |\n'],
    ['a heading', '## Here | and words behind it\n'],
  ])(
    'stands before the words behind the caret in %s, and Backspace gives back what arrived',
    async (_where, template) => {
      const { editor } = openPage(template.replace('Here | ', 'Here '));
      editor.commands.setTextSelection(textPosition(editor, 'Here') + 'Here'.length);

      await handOver(' abc defg `xy`');

      expect(saved(editor)).toBe(template.replace('Here | ', 'Here abc defg `xy` '));

      await userEvent.keyboard('{Backspace}');
      expect(editor.state.doc.textContent).toContain('Here abc defg `xy` and words');
    },
  );

  test('replaces the selected words', async () => {
    const { editor } = openPage(`First old words here.\n\n${NEXT}`);
    const start = textPosition(editor, 'old words');
    editor.commands.setTextSelection({ from: start, to: start + 'old words'.length });

    await handOver('brand new **xy**');

    expect(saved(editor)).toBe(`First brand new **xy** here.\n\n${NEXT}`);
  });
});

test.each([
  ['in one piece', handOver],
  ['key by key', type],
])('an image that arrives %s leaves no character behind', async (_how, enter) => {
  const { editor } = openPage('Look here\n\nSecond short line stays.');
  editor.commands.setTextSelection(textPosition(editor, 'here'));

  await enter('at ![a](https://e.com/i.png)');

  expect(saved(editor)).toBe('Look at ![a](https://e.com/i.png)here\n\nSecond short line stays.\n');
});

describe('what stays as it was typed', () => {
  test('an image, once Backspace takes the picture back', async () => {
    const { editor } = openPage();
    await type('![a](https://e.com/i.png)');
    expect(shown(editor)).toEqual(['<image>']);

    await userEvent.keyboard('{Backspace}');

    expect(shown(editor)).toEqual(['![a](https://e.com/i.png)']);
  });

  test('everything in a code block', async () => {
    const editor = await mountClipboardEditor('```\nx\n```');
    putCaretAtEnd(editor);
    expect(editor.state.selection.$from.parent.type.name).toBe('codeBlock');

    await type(' https://example.com [a](https://b.com) [[Plan]] $$a+b$$ ');

    expect(shown(editor)).toEqual(['x https://example.com [a](https://b.com) [[Plan]] $$a+b$$ ']);
  });

  test.each(['[a](https://b.com)', '[[Plan]]'])('%s in inline code', async (typed) => {
    const { editor } = openPage();

    await userEvent.keyboard('{ControlOrMeta>}e{/ControlOrMeta}');
    await type(`x ${typed} y`);

    expect(shown(editor)).toEqual([`x ${typed} y`]);
  });

  test.each(['[a](https://b.com)', '[[Plan]]'])('%s between two typed backticks', async (typed) => {
    const { editor } = openPage();

    await type(`see \`x ${typed} y\` ok`);

    expect(saved(editor)).toBe(`see \`x ${typed} y\` ok\n`);
    expect(shown(editor)).toEqual(['see ', `x ${typed} y`, ' ok']);
  });

  test.each([
    ['an image', '![Sketch](<./Sketch (draft).png>)', '![Sketch](<./Sketch (draft).png>)'],
    [
      'a linked image',
      '[![Sketch](<./Sketch draft.png>)](./Board.md)',
      '[![Sketch](<./Sketch draft.png>)](./Board.md)',
    ],
    ['a link to a script', '[Board](<javascript:alert(1)>)', '[Board](<javascript:alert(1)>)'],
    [
      'a link to a path in angle brackets of its own',
      String.raw`[Board](<\<Draft\>>)`,
      String.raw`[Board](<\\<Draft\\>>)`,
    ],
  ])('%s with its address in angle brackets', async (_what, typed, saved) => {
    const { editor } = openPage();

    await type(typed);

    expect(shown(editor)).toEqual([typed]);
    expect(markdown.serialize(editor.getJSON())).toBe(`${saved}\n`);
  });

  test.each([
    ['an open address in angle brackets', '[Draft](<notes then', ['[Draft](<notes then']],
    [
      'an open address before a long bold run',
      `[Draft](<notes **${'x'.repeat(501)}** then`,
      ['[Draft](<notes ', 'x'.repeat(501), ' then'],
    ],
  ])('a link typed inside %s', async (_what, source, pieces) => {
    const { editor } = openPage(source);
    expect(shown(editor)).toEqual(pieces);

    await type(' [Board](./Board.md)');

    expect(shown(editor)).toEqual([...pieces.slice(0, -1), `${pieces.at(-1)} [Board](./Board.md)`]);
  });

  test('an address in parentheses after a label in inline code', async () => {
    const { editor } = openPage();

    await type('`[Draft](<unfinished [Board]`(./Board.md)');

    expect(shown(editor)).toEqual(['[Draft](<unfinished [Board]', '(./Board.md)']);
    expect(markdown.serialize(editor.getJSON())).toContain('`[Draft](<unfinished [Board]`');
  });

  test('brackets in a formula in double dollars', async () => {
    const { editor } = openPage();

    await type('$$a[[1]] + b$$');

    expect(shown(editor)).toEqual([formula('a[[1]] + b', '$$')]);
  });

  test.each(['[a](https://b.com)', '[[Plan]]'])(
    '%s in the source of a tag shown as text',
    async (typed) => {
      const editor = await mountClipboardEditor('a <Unknown title="x" /> b');
      editor.view.focus();
      editor.commands.setTextSelection(textPosition(editor, 'x" />'));

      await type(typed);

      expect(editor.state.doc.textContent).toBe(`a <Unknown title="${typed}x" /> b`);
    },
  );

  test('an address in inline code', async () => {
    const { editor } = openPage('`https://example.com`');

    await type(' ');

    expect(shown(editor)).toEqual(['https://example.com ']);
  });

  test('a link whose words are another address', async () => {
    const { editor } = openPage('[https://example.com](https://example.org)');

    await type(' ');

    expect(shown(editor)).toEqual([link('https://example.com ', 'https://example.org')]);
  });

  test('an address that lands while another field has the focus', async () => {
    const { editor } = openPage();
    const elsewhere = document.body.appendChild(document.createElement('input'));
    onTestFinished(() => elsewhere.remove());
    elsewhere.focus();

    insertLocal(editor, 'https://example.com ', 1);
    putCaretAtEnd(editor);
    await type('https://example.org ');

    expect(shown(editor)).toEqual(['https://example.com ', address('https://example.org'), ' ']);
  });

  test('words that replaced the address before it could become a link', async () => {
    const { editor } = openPage();

    insertLocal(editor, 'https://example.com ', 1);
    editor.view.dispatch(editor.state.tr.insertText('something else here ', 1, 21));
    putCaretAtEnd(editor);
    await type('now');

    expect(shown(editor)).toEqual(['something else here now']);
  });

  test('an address followed by text still being composed', async () => {
    const { editor } = openPage();
    await type('https://example.com');

    await cdp().send('Input.imeSetComposition', { text: ' ', selectionStart: 1, selectionEnd: 1 });
    expect(editor.view.composing).toBe(true);
    expect(shown(editor)).toEqual(['https://example.com ']);
    await cdp().send('Input.insertText', { text: ' 東京' });

    await expect.poll(() => editor.view.composing).toBe(false);
    expect(shown(editor)).toEqual(['https://example.com 東京']);
  });

  test('an address someone else typed, while one typed here becomes a link', async () => {
    const { editor, page } = openPage('seed');
    const theirs = new Y.Doc();
    onTestFinished(() => theirs.destroy());
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(page));
    const paragraph = theirs.getXmlFragment('default').get(0);
    const words = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
    if (!(words instanceof Y.XmlText)) throw new Error('The page has no first paragraph');
    words.insert(words.length, ' https://remote.example ');
    Y.applyUpdate(page, Y.encodeStateAsUpdate(theirs), 'their edit');
    putCaretAtEnd(editor);

    await type('https://local.example ');

    expect(shown(editor)).toEqual([
      'seed https://remote.example ',
      address('https://local.example'),
      ' ',
    ]);
  });
});

describe('pasting an address', () => {
  function paste(editor: Editor, text: string): void {
    const clipboard = new DataTransfer();
    clipboard.setData('text/plain', text);
    dispatchClipboardEvent(editor, 'paste', clipboard);
  }

  function copyAll(editor: Editor): string {
    const clipboard = new DataTransfer();
    editor.commands.selectAll();
    dispatchClipboardEvent(editor, 'copy', clipboard);
    return clipboard.getData('text/plain');
  }

  test.each(['https://example.com', 'http://localhost:5174/#/some-doc'])(
    'at the caret, %s is a link that saves and copies as the bare address, and one Undo takes it away',
    async (pasted) => {
      const { editor } = openPage();

      paste(editor, pasted);
      await userEvent.keyboard('{ArrowLeft}');
      expect(shown(editor)).toEqual([address(pasted)]);
      expect(markdown.serialize(editor.getJSON())).toBe(`${pasted}\n`);
      expect(copyAll(editor)).toBe(`${pasted}\n`);

      await undo();
      expect(shown(editor)).toEqual([]);
    },
  );

  test('prose ending in an address and a space stays as copied', async () => {
    const { editor } = openPage();

    paste(editor, 'see https://example.com ');
    await userEvent.keyboard('{ArrowLeft}');

    expect(shown(editor)).toEqual(['see https://example.com ']);
  });

  test('and typing the rest of it leaves one link to the whole address', async () => {
    const { editor } = openPage();

    paste(editor, 'https://example.com');
    await type('/docs, then');

    expect(shown(editor)).toEqual([address('https://example.com/docs'), ', then']);
    expect(saved(editor)).toBe('https://example.com/docs, then\n');
  });

  test('and typing behind a link whose words are another address keeps its own', async () => {
    const { editor } = openPage();

    paste(editor, '[https://example.com](https://example.org)');
    await type('/docs ');

    expect(shown(editor)).toEqual([link('https://example.com', 'https://example.org'), '/docs ']);
  });

  test('over selected words links them, and one Undo gives back the words alone', async () => {
    const { editor } = openPage('read the docs today');
    const from = textPosition(editor, 'docs');
    editor.commands.setTextSelection({ from, to: from + 'docs'.length });

    paste(editor, 'https://example.com');
    expect(shown(editor)).toEqual(['read the ', link('docs', 'https://example.com'), ' today']);

    await undo();
    expect(shown(editor)).toEqual(['read the docs today']);
  });
});

describe('words typed behind a pasted link stay out of it', () => {
  const GUIDE = 'https://example.com/guide';
  const guide = link('guide', GUIDE);
  const anchor = `<a href="${GUIDE}">guide</a>`;

  function paste(editor: Editor, flavors: Readonly<Record<string, string>>): void {
    const clipboard = new DataTransfer();
    for (const [flavor, value] of Object.entries(flavors)) clipboard.setData(flavor, value);
    dispatchClipboardEvent(editor, 'paste', clipboard);
  }

  test.each<[string, Readonly<Record<string, string>>, Shown[]]>([
    ['a linked word of a web page', { 'text/plain': 'guide', 'text/html': anchor }, [guide]],
    [
      'a sentence of a web page that ends in a link',
      { 'text/plain': 'the guide', 'text/html': `<p>the ${anchor}</p>` },
      ['the ', guide],
    ],
    ['a Markdown link', { 'text/plain': `[guide](${GUIDE})` }, [guide]],
    ['a bare address', { 'text/plain': GUIDE }, [address(GUIDE)]],
    [
      'a link of another editor',
      { 'text/plain': 'guide', 'text/html': `<p data-pm-slice="1 1 []">${anchor}</p>` },
      [guide],
    ],
    [
      'a list of another editor that ends in a link',
      {
        'text/plain': 'guide',
        'text/html': `<ul data-pm-slice="0 0 []"><li><p>${anchor}</p></li></ul>`,
      },
      [guide],
    ],
  ])('%s', async (_what, flavors, shows) => {
    const { editor } = openPage();

    paste(editor, flavors);
    await type(' x');

    expect(shown(editor)).toEqual([...shows, ' x']);
  });

  test.each<[string, number, Shown[]]>([
    ['at the start of', 0, [guide, 'xred blue']],
    ['in the middle of', 3, ['red', guide, 'x blue']],
    ['at the end of', 8, ['red blue', guide, 'x']],
  ])('%s a sentence', async (_where, offset, shows) => {
    const { editor } = openPage('red blue');
    editor.commands.setTextSelection(1 + offset);

    paste(editor, { 'text/plain': 'guide', 'text/html': anchor });
    await type('x');

    expect(shown(editor)).toEqual(shows);
  });

  test('over selected words', async () => {
    const { editor } = openPage('read this today');
    const from = textPosition(editor, 'this');
    editor.commands.setTextSelection({ from, to: from + 'this'.length });

    paste(editor, { 'text/plain': 'guide', 'text/html': anchor });
    await type('x');

    expect(shown(editor)).toEqual(['read ', guide, 'x today']);
  });

  test('a link whose words are inline code: what follows is plain, and the file keeps both', async () => {
    const { editor } = openPage();

    paste(editor, { 'text/html': `<a href="${GUIDE}"><code>useGuide</code></a>` });
    await type(' x');

    expect(saved(editor)).toBe(`[\`useGuide\`](${GUIDE}) x\n`);
  });

  test('a sentence copied in the page itself', async () => {
    const { editor } = openPage(`see ${GUIDE}\n\nred`);
    const clipboard = new DataTransfer();
    editor.commands.setTextSelection({ from: 1, to: 1 + `see ${GUIDE}`.length });
    dispatchClipboardEvent(editor, 'copy', clipboard);
    putCaretAtEnd(editor);

    dispatchClipboardEvent(editor, 'paste', clipboard);
    await type(' x');

    expect(shown(editor).slice(-2)).toEqual([address(GUIDE), ' x']);
  });

  test('a link pasted inside a link to the same address leaves it whole', async () => {
    const { editor } = openPage(`[red blue](${GUIDE})`);
    editor.commands.setTextSelection(1 + 'red '.length);

    paste(editor, { 'text/plain': 'guide', 'text/html': anchor });
    await type('x');

    expect(shown(editor)).toEqual([link('red guidexblue', GUIDE)]);
  });
});

test('an address whose link was undone is saved so that it stays plain text', async () => {
  const { editor } = openPage();
  await type('https://example.com ');
  await undo();

  await type('x');

  const saved = markdown.serialize(editor.getJSON());
  expect(saved).toBe('https\\://example.com x\n');
  expect(shown(openPage(saved).editor).join('')).toBe('https://example.com x');
});

describe.each<[string, Shown[]]>([
  ['https://example.com ', [address('https://example.com'), ' ']],
  ['[docs](https://example.com)', [link('docs', 'https://example.com')]],
  ['[[Plan|the plan]]', [pageLink('[[Plan|the plan]]')]],
  ['$$x+y$$', [formula('x+y', '$$')]],
])('Undo after typing %s', (typed, converted) => {
  test('gives back what was typed, and Redo converts it again', async () => {
    const { editor } = openPage();
    await type(typed);
    expect(shown(editor)).toEqual(converted);

    await undo();
    expect(shown(editor)).toEqual([typed]);

    await redo();
    expect(shown(editor)).toEqual(converted);
  });

  test('takes back only what was typed since', async () => {
    const { editor } = openPage();
    await type(typed);
    await type('!');
    expect(editor.state.doc.textContent).toContain('!');

    await undo();

    expect(shown(editor)).toEqual(converted);
  });
});

test.each([
  ['**ten**', 'strong'],
  ['__ten__', 'strong'],
  ['*ten*', 'emphasis'],
  ['_ten_', 'emphasis'],
  ['`ten`', 'code'],
  ['~~ten~~', 'strike'],
  ['==ten==', 'highlight'],
])('Undo restores the signs in %s and Redo restores the format', async (typed, mark) => {
  const { editor } = openPage();
  joinQuickChangesIntoOneUndoStep(editor);
  await userEvent.keyboard(`First{Enter}Second{Enter}Cost ${typed}`);
  const formatted = editor.state.doc;

  await undo();
  expect(editor.getText()).toBe(`First\n\nSecond\n\nCost ${typed}`);

  await redo();
  expect(editor.state.doc.eq(formatted)).toBe(true);
  expect(editor.state.doc.lastChild?.lastChild?.marks.map((m) => m.type.name)).toEqual([mark]);
});

test('Undo restores typed signs even when the word is already bold', async () => {
  const { editor } = openPage();
  joinQuickChangesIntoOneUndoStep(editor);
  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}before **ten**');

  await undo();
  expect(formatted(editor)).toEqual([['before **ten**', ['strong']]]);
});

test('Backspace right after typing **ten** gives the signs back', async () => {
  const { editor } = openPage();
  await type('Cost **ten**');
  expect(formatted(editor)).toContainEqual(['ten', ['strong']]);

  await userEvent.keyboard('{Backspace}');
  expect(formatted(editor)).toEqual([['Cost **ten**', []]]);
});

test('the closing sign formats as the first edit inside a saved component', async () => {
  const { editor } = openPage('<Callout>\n\nCost `ten\n\n</Callout>\n');
  joinQuickChangesIntoOneUndoStep(editor);
  renderWithPersonalSettings(createElement(EditorContent, { editor }));
  await expect.element(page.getByText('Cost `ten')).toBeVisible();
  editor.commands.setTextSelection(textPosition(editor, 'Cost') + 'Cost `ten'.length);
  editor.view.focus();
  await type('`');
  expect(formatted(editor)).toEqual([
    ['Cost ', []],
    ['ten', ['code']],
  ]);

  await userEvent.keyboard('{Backspace}');
  expect(formatted(editor)).toEqual([
    ['Cost ', []],
    ['te', ['code']],
  ]);

  await undo();
  expect(formatted(editor)).toEqual([['Cost `ten', []]]);
});

test.each([
  ['`', 'code'],
  ['*', 'emphasis'],
])(
  'the closing %s formats its own word when it also fills up a shorter row above',
  async (sign, mark) => {
    const { editor, page } = openPage();
    joinQuickChangesIntoOneUndoStep(editor);
    const saved = new Y.Doc();
    onTestFinished(() => saved.destroy());
    const table = `| Item | Note |\n| - | - |\n| Read Cost ${sign}ten | Ada | Late |\n`;
    prosemirrorJSONToYXmlFragment(
      editor.schema,
      markdown.parse(table),
      saved.getXmlFragment('default'),
    );
    Y.applyUpdate(page, Y.encodeStateAsUpdate(saved), 'the saved page');
    const headings = () => editor.view.dom.querySelectorAll('th').length;
    expect(headings()).toBe(2);
    editor.commands.setTextSelection(textPosition(editor, 'Read') + `Read Cost ${sign}ten`.length);

    await type(sign);
    expect(headings()).toBe(3);
    expect(formatted(editor)).toEqual([
      ['ItemNoteRead Cost ', []],
      ['ten', [mark]],
      ['AdaLate', []],
    ]);

    await userEvent.keyboard('{Backspace}');
    expect(formatted(editor)).toEqual([
      ['ItemNoteRead Cost ', []],
      ['te', [mark]],
      ['AdaLate', []],
    ]);
    await type('n!');
    expect(editor.state.doc.textContent).toBe('ItemNoteRead Cost ten!AdaLate');

    await undo();
    expect(formatted(editor)).toEqual([[`ItemNoteRead Cost ${sign}tenAdaLate`, []]]);
  },
);

test('Undo restores the signs when a dead key composed the closing one', async () => {
  const { editor } = openPage();
  joinQuickChangesIntoOneUndoStep(editor);
  await userEvent.keyboard('First{Enter}Cost `ten');
  await cdp().send('Input.imeSetComposition', { text: '`', selectionStart: 1, selectionEnd: 1 });
  expect(editor.view.composing).toBe(true);
  await cdp().send('Input.insertText', { text: '`' });
  await expect.poll(() => formatted(editor)).toContainEqual(['ten', ['code']]);

  await undo();
  expect(editor.getText()).toBe('First\n\nCost `ten`');

  await redo();
  expect(formatted(editor)).toContainEqual(['ten', ['code']]);
});
