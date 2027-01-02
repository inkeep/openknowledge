import type { LinkStyle } from '@inkeep/openknowledge-core/extensions/link-fidelity';
import {
  renderWikiLink,
  type WikiLinkAttrs,
} from '@inkeep/openknowledge-core/extensions/wiki-link';
import { extractHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import { Editor, isMacOS } from '@tiptap/core';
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
import { insertEmojiAtCaret } from '../../src/editor/components/EmojiInsertPopover';
import { EditorContent } from '../../src/editor/EditorContent';
import {
  insertLocal,
  joinQuickChangesIntoOneUndoStep,
  readUndoManager,
  textPosition,
} from '../../src/editor/editor-rig.test-helper';
import { headingAnchorTargets } from '../../src/editor/extensions/heading-anchors';
import { sharedExtensions } from '../../src/editor/extensions/shared';
import { replayIntoProseMirror } from '../../src/editor/rename-focus-held-input';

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
vi.mock('@/lib/link-graph-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/link-graph-client')>()),
  listTags: async () => ({ items: [], nextCursor: null }),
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
  | { readonly text: string; readonly href: string; readonly linkStyle: LinkStyle }
  | { readonly formula: string; readonly sourceDelimiter: '$' | '$$' }
  | { readonly page: string };

const address = (text: string, href = text): Shown => ({ text, href, linkStyle: 'gfm-autolink' });
const email = (text: string): Shown => address(text, `mailto:${text}`);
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
    [
      'a web address with signs in it and a space',
      'https://example.com/a-_b_.pdf ',
      [address('https://example.com/a-_b_.pdf'), ' '],
    ],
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
    ['a Markdown link to a file named _draft_', '[x](_draft_.md)', [link('x', '_draft_.md')]],
    ['a Markdown link to a name with blanks', '[x](<a (_b_).md>)', [link('x', 'a (_b_).md')]],
    ['one with two pairs of brackets', '[x](<a (b) (_c_).md>)', [link('x', 'a (b) (_c_).md')]],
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
    ['a link to a page named a (_b_)', '[[a (_b_)]]', [pageLink('[[a (_b_)]]')]],
    ['a link to a page named a ___b___', '[[a ___b___]]', [pageLink('[[a ___b___]]')]],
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
    ['a formula with indexes in brackets', '$P = (_aC_b)$', [formula('P = (_aC_b)', '$')]],
    ['the same in double dollars', '$$P = (_aC_b)$$', [formula('P = (_aC_b)', '$$')]],
    ['indexes in braces', '$2 + (_{10}C_{3})$', [formula('2 + (_{10}C_{3})', '$')]],
    ['indexes behind a product', '$2x + (_nC_{k})$', [formula('2x + (_nC_{k})', '$')]],
    ['indexes behind a factor', '$2 (_nC_{k})$', [formula('2 (_nC_{k})', '$')]],
    ['one with blanks inside', '$$ P = (_nC_{k}) $$', [formula(' P = (_nC_{k}) ', '$$')]],
    ['words right behind a hypothesis', '$H_0:$The means', [formula('H_0:', '$'), 'The means']],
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

  test.each<[string, string, Shown[]]>([
    ['a range of prices', 'Tickets cost $5-$10 each', ['Tickets cost $5-$10 each']],
    ['two ranges', '$5-$10 or $20–$30', ['$5-$10 or $20–$30']],
    ['a formula', 'so $5-3$ is 2', ['so ', formula('5-3', '$'), ' is 2']],
  ])('%s typed before the page was there: %s', async (_what, typed, shows) => {
    const { editor } = openPage();

    replayIntoProseMirror(
      editor.view,
      [...typed].map((text) => ({ kind: 'text', text })),
    );
    await Promise.resolve();

    expect(shown(editor)).toEqual(shows);
  });

  test.each<[string, string, Formatted[]]>([
    [
      'parenthesized italics',
      'Try (*later*)',
      [
        ['Try (', []],
        ['later', ['emphasis']],
        [')', []],
      ],
    ],
    [
      'bold inside Japanese',
      '今日は**晴れ**です',
      [
        ['今日は', []],
        ['晴れ', ['strong']],
        ['です', []],
      ],
    ],
    [
      'struck, highlighted and bold slanted words in brackets',
      '(~~old~~) (==new==) (***ready***)',
      [
        ['(', []],
        ['old', ['strike']],
        [') (', []],
        ['new', ['highlight']],
        [') (', []],
        ['ready', ['emphasis', 'strong']],
        [')', []],
      ],
    ],
    [
      'folders between equals signs and tildes',
      '==/docs/== ~~/old/~~',
      [
        ['/docs/', ['highlight']],
        [' ', []],
        ['/old/', ['strike']],
      ],
    ],
    [
      'bold words in parentheses',
      'Bread (**see below**)',
      [
        ['Bread (', []],
        ['see below', ['strong']],
        [')', []],
      ],
    ],
    ['names in code', 'if (__name__ == "__main__")', [['if (__name__ == "__main__")', []]]],
    ['a word between stars', 'find . -name "*_old_*"', [['find . -name "*_old_*"', []]]],
    ['dashes between stars', 'git tag -l "v2-*-*"', [['git tag -l "v2-*-*"', []]]],
    ['a folder at any depth', '**/dist/** is left out', [['**/dist/** is left out', []]]],
    ['adjacent file patterns', '*.csv,*.tsv', [['*.csv,*.tsv', []]]],
    ['arguments in brackets', 'call (*args,**rest)', [['call (*args,**rest)', []]]],
    ['a number that is partly hidden', 'Call ***-***-1234', [['Call ***-***-1234', []]]],
    ['one with digits between its stars', 'Call ***-555-***', [['Call ***-555-***', []]]],
    ['a smiling face', 'Thanks (*^_^*)', [['Thanks (*^_^*)', []]]],
    ['slanted words between two dots', '*.NET is open.*', [['.NET is open.', ['emphasis']]]],
    ['a comparison chain', 'a==b==c', [['a==b==c', []]]],
    ['unequal values', 'if a!==b && c!==d', [['if a!==b && c!==d', []]]],
    [
      'a file pattern and bold words behind it',
      'see src/**/index.ts (**only** this)',
      [
        ['see src/**/index.ts (', []],
        ['only', ['strong']],
        [' this)', []],
      ],
    ],
    [
      'a file pattern and slanted words behind it',
      'see *.ts (*only* this)',
      [
        ['see *.ts (', []],
        ['only', ['emphasis']],
        [' this)', []],
      ],
    ],
    ['quoted equals signs', '"==" or "=="', [['"==" or "=="', []]]],
    ['two shell variables', 'echo $SITE:$PORT', [['echo $SITE:$PORT', []]]],
    ['paths in a command', 'export PATH=$HOME/bin:$PATH', [['export PATH=$HOME/bin:$PATH', []]]],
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

  test.each([
    ['the link of a price', 'From [$5](https://a.example)', ' to **$12** now'],
    ['the link of the price before', 'Take [$6](https://a.example) or', ' [$9'],
    ['a crossed-out price', 'Was ~~$20~~,', ' **$12** each'],
    ['a bold word between two prices', 'It is $5 **daily**,', ' ($7 on Sunday)'],
  ])('%s stays when one types a second price behind it', async (_what, source, typed) => {
    const meant = formatted(openPage(`${source}${typed}`).editor);
    const { editor } = openPage(source);

    await type(typed);

    expect(formatted(editor)).toEqual(meant);
    expect(formatted(openPage(saved(editor)).editor)).toEqual(meant);
  });

  test('comparisons of names in Chinese stay as they are typed', async () => {
    const { editor } = openPage();

    await type('状态==1 && 类型==2');

    expect(formatted(editor)).toEqual([['状态==1 && 类型==2', []]]);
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

  test.each<[string, number, Shown[]]>([
    [
      'in another block does not keep the text from becoming a link',
      0,
      ['Theirs Opening words.', link('Board', './Shelf(v1).md')],
    ],
    ['in the same block leaves the text as typed', 1, ['Opening words.', `Theirs ${typed}`]],
  ])('an edit by someone else during the composition %s', async (_what, block, becomes) => {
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
    const paragraph = theirs.getXmlFragment('default').get(block);
    const words = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
    if (!(words instanceof Y.XmlText)) throw new Error('The page has no such paragraph');
    words.insert(0, 'Theirs ');
    Y.applyUpdate(page, Y.encodeStateAsUpdate(theirs), 'their edit');
    expect(editor.view.dom.children[block]?.textContent).toMatch(/^Theirs /);

    await commit(')');
    await nextTask();

    expect(shown(editor)).toEqual(becomes);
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

test.each([
  ['Planets|the plan', 'old guide', '[[Planets|the plan]]'],
  ['notes', 'old guide', '[C# notes](./C%23%20notes.md)'],
  ['Planets', 'old', '[[Planets]][ guide](https://a.example)'],
])('picking %s over %s in a web link replaces the address there', async (query, over, written) => {
  listPages.mockResolvedValue(
    listingOf([
      { kind: 'document', documentPath: 'Planets.md', docExt: '.md', title: 'Planets' },
      { kind: 'document', documentPath: 'C# notes.md', docExt: '.md', title: 'C# notes' },
    ]),
  );
  const editor = await mountClipboardEditor('See [old guide](https://a.example) now');
  editor.view.focus();
  const from = textPosition(editor, over);
  editor.commands.setTextSelection({ from, to: from + over.length });

  await type(`[[${query}`);
  await expect.element(page.getByRole('option', { selected: true })).toBeVisible();
  await userEvent.keyboard('{Enter}');

  expect(saved(editor)).toBe(`See ${written} now\n`);
});

test.each(['{Enter}', ']]'])(
  'bold switched off before %s stays off after a page link',
  async (end) => {
    const editor = await mountClipboardEditor('');
    putCaretAtEnd(editor);
    await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');
    await type('see [[Planets');
    await expect.element(page.getByRole('option', { selected: true })).toBeVisible();
    await userEvent.keyboard(`{ControlOrMeta>}b{/ControlOrMeta}${end} now`);

    expect(saved(editor)).toBe('**see [[Planets]]** now\n');
  },
);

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

test('a Markdown link typed in bold text stays bold, and so does what follows', async () => {
  const { editor } = openPage();

  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');
  await type('see [docs](https://a.example) now');

  expect(saved(editor)).toBe('**see [docs](https://a.example) now**\n');
});

test.each([
  ['a formula', 'Assume $k=2$ for steel.', 'Assume <mathInline> for steel.'],
  ['a formula in double dollars', 'Assume $$k=2$$ for steel.', 'Assume <mathInline> for steel.'],
  ['a range of prices', 'Tickets cost $5-$10 each.', 'Tickets cost $5-$10 each.'],
])('%s typed in bold text stays bold, and Ctrl+B behind it ends the bold', async (...row) => {
  const [_what, typed, shows] = row;
  const { editor } = openPage();

  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');
  await type(typed);
  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');
  await type(' Next.');

  expect(saved(editor)).toBe(`**${typed}** Next.\n`);
  expect(formatted(editor)).toEqual([
    [shows, ['strong']],
    [' Next.', []],
  ]);
});

test('bold switched on behind the second dollar sign is for that price alone', async () => {
  const { editor } = openPage();

  await type('From $5-$');
  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');
  await type('10');
  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');
  await type(' each');

  const shows = [
    ['From $5-', []],
    ['$10', ['strong']],
    [' each', []],
  ];
  expect(formatted(editor)).toEqual(shows);
  expect(formatted(openPage(saved(editor)).editor)).toEqual(shows);
});

test('a formula typed into the label of an embedded file stays as it is typed', async () => {
  const { editor } = openPage('See ![[manual.pdf|see here]] now');
  editor.commands.setTextSelection(8);

  await type(' $x$');

  expect(saved(editor)).toBe('See ![[manual.pdf|see $x$ here]] now\n');
});

test('a formula typed into the words of a link stays in the link', async () => {
  const { editor } = openPage('[see here](https://a.example)');
  editor.commands.setTextSelection(4);

  await type(' $x$');

  expect(formatted(editor)).toEqual([['see <mathInline> here', ['link']]]);
  expect(saved(editor)).toBe('[see $x$ here](https://a.example)\n');
});

test.each([
  {
    what: 'its name',
    typed: ['see [', 'docs', '](https://a.example) now'],
    written: 'see **[docs](https://a.example)** now',
  },
  {
    what: 'the last word of its name',
    typed: ['see [the ', 'docs', '](https://a.example) now'],
    written: 'see [the **docs**](https://a.example) now',
  },
  {
    what: 'the words in front of it and its name',
    typed: ['', 'see [docs', '](https://a.example) now'],
    written: '**see [docs](https://a.example)** now',
  },
])('bold switched off in a typed link stays off behind it, with $what in bold', async (row) => {
  const [before, bold, after] = row.typed;
  const { editor } = openPage();

  if (before) await type(before);
  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');
  await type(bold);
  await userEvent.keyboard('{ControlOrMeta>}b{/ControlOrMeta}');
  await type(after);

  expect(saved(editor)).toBe(`${row.written}\n`);
});

test('a link typed around a word in italics keeps them on that word', async () => {
  const { editor } = openPage();

  await type('see [the ');
  await userEvent.keyboard('{ControlOrMeta>}i{/ControlOrMeta}');
  await type('new');
  await userEvent.keyboard('{ControlOrMeta>}i{/ControlOrMeta}');
  await type(' docs](https://a.example) now');

  expect(saved(editor)).toBe('see [the *new* docs](https://a.example) now\n');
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

  test('a command with an address in it, between two typed backticks', async () => {
    const { editor } = openPage();

    await type('`curl https://example.com/map -o map.pdf` ok');

    expect(saved(editor)).toBe('`curl https://example.com/map -o map.pdf` ok\n');
    expect(shown(editor)).toEqual(['curl https://example.com/map -o map.pdf', ' ok']);
  });

  test('Backspace behind the closing backtick gives the signs and the link in them back', async () => {
    const { editor } = openPage();
    await type('`curl https://example.com/map -o map.pdf`');

    await userEvent.keyboard('{Backspace}');

    expect(shown(editor)).toEqual(['`curl ', address('https://example.com/map'), ' -o map.pdf`']);
  });

  test('the address of a link with words of its own, when backticks are typed around it', async () => {
    const { editor } = openPage('see [the map](https://example.com/map) now');

    editor.commands.setTextSelection(1);
    await type('`');
    putCaretAtEnd(editor);
    await type('`');

    expect(saved(editor)).toBe('`see `[`the map`](https://example.com/map)` now`\n');
  });

  test.each([
    ['a bare address', 'https://example.com/map'],
    ['an address in angle brackets', '<https://example.com/map>'],
  ])(
    'where %s leads, when its words were typed over before the backticks',
    async (_what, source) => {
      const { editor } = openPage(`see ${source} now`);
      const from = textPosition(editor, 'https://example.com/map');
      editor.commands.setTextSelection({ from, to: from + 'https://example.com/map'.length });
      await type('the map');

      editor.commands.setTextSelection(1);
      await type('`');
      putCaretAtEnd(editor);
      await type('`');

      expect(saved(editor)).toBe('`see `[`the map`](https://example.com/map)` now`\n');
    },
  );

  test.each([
    [
      'a named link beside the bare address it leads to',
      '[https://a.example](https://a.example) and [the guide](https://a.example)',
      '`see https://a.example and `[`the guide`](https://a.example)` now`',
    ],
    [
      'an address with a title',
      '[https://a.example](https://a.example "Docs")',
      '`see `[`https://a.example`](https://a.example "Docs")` now`',
    ],
    ['a link named like its file', '[guide.md](guide.md)', '`see `[`guide.md`](guide.md)` now`'],
    ['an embed', '![[Release Plan]]', '`see `![[Release Plan]]` now`'],
  ])('the destination of %s, when backticks are typed around it', async (_what, source, kept) => {
    const { editor } = openPage(`see ${source} now`);

    editor.commands.setTextSelection(1);
    await type('`');
    putCaretAtEnd(editor);
    await type('`');

    expect(saved(editor)).toBe(`${kept}\n`);
  });

  test.each([
    [
      'two addresses',
      '`cp https://a.example/map team@b.example -v`',
      '`cp https://a.example/map team@b.example -v`',
    ],
    [
      'an address without its http://',
      '`curl www.example.com/map -o map.pdf`',
      '`curl www.example.com/map -o map.pdf`',
    ],
    [
      'an address that an edit left with an underscore at its end',
      '`curl https://example.com/a {ArrowLeft}_{ArrowRight}-o map.pdf`',
      '`curl https://example.com/a_ -o map.pdf`',
    ],
  ])('a command with %s, between two typed backticks', async (_what, keys, command) => {
    const { editor } = openPage();

    await userEvent.keyboard(keys);

    expect(saved(editor)).toBe(`${command}\n`);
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

    expect(shown(editor)).toEqual([link('https://example.com', 'https://example.org'), ' ']);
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

describe('writing over the whole address of a link', () => {
  const OLD = 'https://old.example';
  const NEW = 'https://new.example';
  const TITLED = `[${OLD}](${OLD}/ "Old site")`;

  function openWithLinkSelected(source: string, words = OLD): Editor {
    const { editor } = openPage(`See ${source} now`);
    const from = textPosition(editor, words);
    editor.commands.setTextSelection({ from, to: from + words.length });
    return editor;
  }

  function paste(editor: Editor, text: string): void {
    const clipboard = new DataTransfer();
    clipboard.setData('text/plain', text);
    dispatchClipboardEvent(editor, 'paste', clipboard);
  }

  test.each<[string, (editor: Editor) => unknown]>([
    ['typed', () => type(NEW)],
    [
      'composed',
      async (editor) => {
        const caret = { selectionStart: NEW.length, selectionEnd: NEW.length };
        await cdp().send('Input.imeSetComposition', { text: NEW, ...caret });
        expect(editor.view.composing).toBe(true);
        await handOver(NEW);
      },
    ],
    ['pasted', (editor) => paste(editor, NEW)],
  ])('an address %s over another one leads to the new place', async (_how, write) => {
    const editor = openWithLinkSelected(TITLED);

    await write(editor);

    expect(shown(editor)).toEqual(['See ', address(NEW), ' now']);
    expect(editor.getHTML()).not.toContain('Old site');
  });

  test.each<[string, Shown]>([
    ['example.com', link('example.com', 'https://example.com')],
    ['me@new.example', email('me@new.example')],
  ])(
    '%s pasted over an address takes its place, and one Undo brings it back',
    async (pasted, shows) => {
      const editor = openWithLinkSelected(TITLED);
      const before = saved(editor);

      paste(editor, pasted);
      expect(shown(editor)).toEqual(['See ', shows, ' now']);

      await undo();
      expect(saved(editor)).toBe(before);
    },
  );

  test('an address pasted over a domain that is its own link takes its place', () => {
    const editor = openWithLinkSelected('[old.example](https://old.example)', 'old.example');
    paste(editor, NEW);
    expect(shown(editor)).toEqual(['See ', address(NEW), ' now']);
  });

  test('an address pasted over a bold one stays bold', () => {
    const editor = openWithLinkSelected(`**${TITLED}**`);
    paste(editor, NEW);
    expect(formatted(editor)).toEqual([
      ['See ', []],
      [NEW, ['strong', 'link']],
      [' now', []],
    ]);
  });

  test('a pasted link keeps where it leads', () => {
    const editor = openWithLinkSelected(TITLED);
    paste(editor, '[https://news.example](https://archive.example)');
    expect(shown(editor)).toEqual([
      'See ',
      link('https://news.example', 'https://archive.example'),
      ' now',
    ]);
  });

  test('the link right behind it keeps where it leads', async () => {
    const editor = openWithLinkSelected(`${TITLED}[https://label.example](https://target.example)`);
    await type(NEW);
    expect(shown(editor)).toEqual([
      'See ',
      address(NEW),
      link('https://label.example', 'https://target.example'),
      ' now',
    ]);
  });

  test('new words typed over an address keep where it leads', async () => {
    const editor = openWithLinkSelected(TITLED);
    await type('the site');
    expect(saved(editor)).toBe(`See [the site](${OLD}/ "Old site") now\n`);
  });

  test('taking bold off a link that reads as another address keeps where it leads', () => {
    const editor = openWithLinkSelected(`**[${OLD}](${NEW})**`);
    editor.commands.toggleMark('strong');
    expect(saved(editor)).toBe(`See [${OLD}](${NEW}) now\n`);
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

describe('the end of a link is closed', () => {
  const GUIDE = 'https://example.com/guide';
  const guide = link('guide', GUIDE);
  const PAGE = `see the [guide](${GUIDE})`;
  const LINE_END = isMacOS() ? '{Meta>}{ArrowRight}{/Meta}' : '{End}';

  const press = (keys: string) => userEvent.keyboard(keys);

  async function compose(...candidates: string[]): Promise<void> {
    for (const text of candidates) {
      const caret = { selectionStart: text.length, selectionEnd: text.length };
      await cdp().send('Input.imeSetComposition', { text, ...caret });
    }
    await handOver(candidates.at(-1) ?? '');
  }

  function pastePlain(editor: Editor, text: string): void {
    const clipboard = new DataTransfer();
    clipboard.setData('text/plain', text);
    dispatchClipboardEvent(editor, 'paste', clipboard);
  }

  function pasteFromWebPage(editor: Editor, copied: string): void {
    const clipboard = new DataTransfer();
    clipboard.setData('text/html', `<p>${copied}</p>`);
    clipboard.setData('text/plain', copied.replace(/<[^>]*>/g, ''));
    dispatchClipboardEvent(editor, 'paste', clipboard);
  }

  function select(editor: Editor, words: string): void {
    const from = textPosition(editor, words);
    editor.commands.setTextSelection({ from, to: from + words.length });
  }

  function someoneElse(page: Y.Doc, edit: (line: Y.XmlText) => void): void {
    const theirs = new Y.Doc();
    onTestFinished(() => theirs.destroy());
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(page));
    const paragraph = theirs.getXmlFragment('default').get(0);
    const line = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
    if (!(line instanceof Y.XmlText)) throw new Error('The page has no first paragraph');
    edit(line);
    Y.applyUpdate(page, Y.encodeStateAsUpdate(theirs), 'their edit');
  }

  test.each<[string, string, (editor: Editor) => unknown]>([
    ['letters', 's', () => type('s')],
    ['a space and words', ' by Ann', () => type(' by Ann')],
    ['a period', '. Next', () => type('. Next')],
    ['words after the arrow keys', 'x', () => press('{ArrowLeft}{ArrowRight}x')],
    ['a composed word', '日本', () => compose('に', '日本')],
    ['a letter with an accent', 'é', () => compose('´', 'é')],
    ['an emoji from the picker', '🎉', (editor) => insertEmojiAtCaret(editor, '🎉')],
    [
      'a dash typed over the space',
      '-',
      async (editor) => {
        await type(' ');
        editor.commands.setTextSelection({
          from: textPosition(editor, 'guide') + 5,
          to: editor.state.selection.to,
        });
        await type('-');
      },
    ],
    ['pasted plain text', ' and more', (editor) => pastePlain(editor, ' and more')],
  ])('%s behind it', async (_what, typed, enter) => {
    const { editor } = openPage(PAGE);

    await enter(editor);

    await expect.poll(() => shown(editor)).toEqual(['see the ', guide, typed]);
    expect(saved(editor)).toBe(`${PAGE}${typed}\n`);
  });

  test.each([
    ['typed', '、次の駅', () => type('、次の駅')],
    ['composed', '，出发', () => compose('，', '，chu', '，出发')],
    ['typed after a closing quote', '”then', () => type('”then')],
  ] as const)('prose %s without a space ends a new address', async (_, suffix, write) => {
    const { editor } = openPage();

    await type(GUIDE);
    await write();
    await type(' next');

    const marked = expect.objectContaining({ text: GUIDE, href: GUIDE });
    const views = [editor, openPage(saved(editor)).editor].map(shown);
    expect(views).toEqual([
      [marked, `${suffix} next`],
      [marked, `${suffix} next`],
    ]);
  });

  test('one Undo takes the link of an address with prose behind it, and leaves the words', async () => {
    const { editor } = openPage();
    await type(`${GUIDE}。次の駅 `);
    expect(shown(editor)).toEqual([address(GUIDE), '。次の駅 ']);

    await undo();
    putCaretAtEnd(editor);
    await type('next ');

    expect(shown(editor).join('')).toBe(`${GUIDE}。次の駅 next `);
  });

  test('a bold address ends where its sentence goes on', async () => {
    const { editor } = openPage();

    await type(`**${GUIDE}**、次 next`);

    expect(shown(editor)).toEqual([address(GUIDE), '、次 next']);
  });

  test.each([
    ['', 'https://rail.example/?stops[]=north', '，次へ'],
    ['', 'https://rail.example/?stops=north,south', ''],
    ['', 'https://rail.example/a(b,c)', ''],
    ['', 'https://rail.example/guide.日本語.pdf', ''],
    ['', 'https://rail.example/資料（1）.pdf', ''],
    ['', 'https://rail.example/?stops=Busan,서울', ''],
    ['', 'https://rail.example/map（公式、英語）', ''],
    ['', 'https://rail.example/資料〔1、2〕.pdf', '〕へ'],
    ['', GUIDE, '》を'],
    ['“', GUIDE, '。”'],
    ['网址——', GUIDE, '，然后'],
    ['', 'https://rail.example。jp/map', '。次へ'],
    ['', 'https://www。例子.com/地图', ''],
    ['', 'https://www.example。中国/地图', '。次へ'],
    ['', 'https://docs.example。com:8443', '。次へ'],
    ['', 'https://www.example。中国:8443', ''],
    ['(See—', 'https://example.co。jp', ')'],
    ['', 'https://rail.example', '。次は4/1です'],
    ['', 'https://rail.example', '。4/1から運休'],
    ['', 'https://rail.example', '。进入下一页。ID：小明'],
    ['', 'https://rail.example', '。https://other.example/map'],
    ['', 'https://rail.example:8080', '。Next'],
    ['', 'https://www.example。在线/地图', '，然后'],
    ['', 'https://docs.shop。例子。com/地图', '。次'],
    ['', 'https://www.example。ｃｏｍ/docs', ''],
    ['', 'https://例子.中国', '。请查看'],
    ['', 'https://rail.example', '。次へ'],
    ['参照 ', 'https://rail.example', '（日本語版、無料）で確認'],
    ['', 'https://rail.example:8080', '「管理画面」へ'],
    ['', 'https://rail.example', '。PDF版もあります'],
    ['', 'https://rail.example:8080', '。次へ'],
    ['', 'https://rail.example', '，詳しくは後日。PDF版もあります'],
    ['', GUIDE, '。Next'],
  ])('a typed address links as far as it goes: %s%s%s', async (prefix, url, suffix) => {
    const { editor } = openPage();

    await type(`${prefix}${url}${suffix} next`);

    const views = [editor, openPage(saved(editor)).editor].map(({ view }) => ({
      text: view.dom.textContent,
      links: [...view.dom.querySelectorAll('[role="link"]')].map((link) => [
        link.textContent,
        link.getAttribute('href'),
      ]),
    }));
    const expected = { text: `${prefix}${url}${suffix} next`, links: [[url, url]] };
    expect(views).toEqual([expected, expected]);
  });

  test.each([
    ['https://rail.example/駅、北', 'x'],
    ['https://rail.example/1', ')map.pdf'],
  ])('%s goes on with %s typed at its end', async (url, typed) => {
    const { editor } = openPage(url);
    putCaretAtEnd(editor);

    await type(`${typed} now`);

    const grown = url + typed;
    expect(shown(editor)).toEqual([expect.objectContaining({ text: grown, href: grown }), ' now']);
  });

  test.each([
    ['https://maps.example', '地図'],
    ['https://maps.example/atlas', '，打开'],
    ['https://maps.example/atlas', '。'],
    ['https://maps.example/a_b', '」'],
    ['https://maps.example/atlas', '）'],
    ['https://maps.example/atlas', '지도'],
    ['https://maps.example/?q=', '東京'],
    ['https://maps.example/atlas', 'ไทย'],
    ['https://maps.example/東京', 'です'],
  ])(
    'text starting with no space after a pasted %s stays outside the address: %s',
    async (url, suffix) => {
      const { editor } = openPage('参照');
      pastePlain(editor, url);

      await type(suffix);

      const reopened = openPage(saved(editor)).editor;
      for (const view of [editor, reopened]) {
        expect(shown(view)).toEqual([
          '参照',
          expect.objectContaining({ text: url, href: url }),
          suffix,
        ]);
      }
    },
  );

  test.each([
    [GUIDE, 'に'],
    [`<${GUIDE}>`, 'に'],
    [GUIDE, 'ni'],
  ])(
    'a word composed after %s from %s stays outside, even after a space',
    async (source, start) => {
      const { editor } = openPage(source);

      await compose(start, '日本');
      await type(' next');

      const file = saved(editor);
      const expected = [expect.objectContaining({ text: GUIDE, href: GUIDE }), '日本 next'];
      expect([shown(editor), shown(openPage(file).editor)]).toEqual([expected, expected]);
    },
  );

  test('a word composed with a space between its sounds stays outside the address', async () => {
    const { editor } = openPage(GUIDE);

    await compose('d', 'da', 'da k', 'da ka', 'da kai', '打开');
    await type(' next');

    const file = saved(editor);
    const expected = [expect.objectContaining({ text: GUIDE, href: GUIDE }), '打开 next'];
    expect([shown(editor), shown(openPage(file).editor)]).toEqual([expected, expected]);
  });

  test('a word that the input method selects while it converts it stays outside the address', async () => {
    const { editor } = openPage(GUIDE);

    for (const text of ['ni', '你']) {
      const all = { selectionStart: 0, selectionEnd: text.length };
      await cdp().send('Input.imeSetComposition', { text, ...all });
    }
    await handOver('你');
    await type('好');

    expect(shown(editor)).toEqual([expect.objectContaining({ text: GUIDE, href: GUIDE }), '你好']);
  });

  test.each<[string, string, (editor: Editor) => unknown]>([
    ['typed', ',', () => type(',日本')],
    ['typed', '.', () => type('.日本')],
    ['pasted', ')', (editor) => pastePlain(editor, ')日本')],
  ])('words %s behind a "%s" stay outside the address after a space', async (_how, mark, write) => {
    const { editor } = openPage('');
    pastePlain(editor, GUIDE);

    await write(editor);
    await type(' next');

    const file = saved(editor);
    const expected = [expect.objectContaining({ text: GUIDE, href: GUIDE }), `${mark}日本 next`];
    expect([shown(editor), shown(openPage(file).editor)]).toEqual([expected, expected]);
  });

  describe('an address that ends in Japanese', () => {
    const OSAKA = 'https://maps.example/大阪';
    const OTSU = 'https://maps.example/大津';

    test.each<[string, string, () => Promise<void>]>([
      ['typed', OSAKA, () => press('{Backspace}津')],
      ['composed', OSAKA, () => press('{Backspace}').then(() => compose('tsu', 'つ', '津'))],
      ['typed after Delete', OSAKA, () => press('{ArrowLeft}{Delete}津')],
      [
        'composed in angle brackets',
        `<${OSAKA}>`,
        () => press('{Backspace}').then(() => compose('つ', '津')),
      ],
    ])('keeps its last letter when that is put right: %s', async (_how, source, correct) => {
      const { editor } = openPage(source);

      await correct();
      await type(' next');

      const file = saved(editor);
      const expected = [expect.objectContaining({ text: OTSU, href: OTSU }), ' next'];
      expect([shown(editor), shown(openPage(file).editor)]).toEqual([expected, expected]);
    });

    test('keeps its last letter when another is composed over it', async () => {
      const { editor } = openPage(OSAKA);

      await press('{Shift>}{ArrowLeft}{/Shift}');
      await compose('津');

      expect(shown(editor)).toEqual([expect.objectContaining({ text: OTSU, href: OTSU })]);
    });

    test.each<[string, string, () => Promise<void>, string]>([
      ['typed', OSAKA, () => press('{Backspace}津市'), 'https://maps.example/大津市'],
      [
        'typed behind an underscore',
        'https://maps.example/a_阪',
        () => press('{Backspace}津'),
        'https://maps.example/a_津',
      ],
      [
        'typed behind a colon',
        'https://maps.example/Category:東京',
        () => press('{Backspace}{Backspace}大阪'),
        'https://maps.example/Category:大阪',
      ],
      [
        'composed after a slash',
        'https://maps.example/wiki/To',
        () => press('{Backspace}{Backspace}').then(() => compose('t', 'と', '東京')),
        'https://maps.example/wiki/東京',
      ],
      [
        'composed with a space between its sounds',
        'https://maps.example/wiki/To',
        () => press('{Backspace}{Backspace}').then(() => compose('da', 'da k', 'da kai', '打开')),
        'https://maps.example/wiki/打开',
      ],
      [
        'typed behind a dot',
        'https://maps.中国',
        () => press('{Backspace}{Backspace}香港'),
        'https://maps.香港',
      ],
      [
        'typed after a slip',
        'https://maps.example/東京x',
        () => press('{Backspace}駅'),
        'https://maps.example/東京駅',
      ],
      [
        'typed behind a question mark',
        '<https://maps.example/?東>',
        () => press('{Backspace}津'),
        'https://maps.example/?津',
      ],
    ])(
      'takes in all of the word %s in place of its last letters',
      async (_how, source, correct, url) => {
        const { editor } = openPage(source);

        await correct();
        await type(' next');

        const file = saved(editor);
        const expected = [expect.objectContaining({ text: url, href: url }), ' next'];
        expect([shown(editor), shown(openPage(file).editor)]).toEqual([expected, expected]);
      },
    );

    test.each<[string, () => Promise<void>]>([
      ['typed', () => type('東京都')],
      ['composed', () => compose('t', 'と', '東京都')],
      ['composed without Latin letters', () => compose('と', 'とう', '東京都')],
    ])('takes in what is %s over its last word', async (_how, write) => {
      const { editor } = openPage('https://maps.example/city');
      select(editor, 'city');

      await write();

      const url = 'https://maps.example/東京都';
      expect(shown(editor)).toEqual([expect.objectContaining({ text: url, href: url })]);
    });

    test('takes no words that follow after a number in it is put right', async () => {
      const { editor } = openPage('https://maps.example/1');
      select(editor, '1');

      await type('2です。');

      const url = 'https://maps.example/2';
      expect(shown(editor)).toEqual([expect.objectContaining({ text: url, href: url }), 'です。']);
    });

    test('leaves the address in front of it alone when it is deleted whole', async () => {
      const { editor } = openPage(`<${GUIDE}>[東京](https://maps.example/tokyo)`);
      select(editor, '東京');

      await press('{Backspace}');
      await compose('大阪');

      expect(shown(editor)).toEqual([
        expect.objectContaining({ text: GUIDE, href: GUIDE }),
        '大阪',
      ]);
    });

    test('leaves the address in front of a label alone when text is pasted into the label', async () => {
      const { editor } = openPage(`<${GUIDE}>[東京](https://maps.example/tokyo)`);
      select(editor, '東');

      await press('{Backspace}');
      pastePlain(editor, '北');

      expect(shown(editor)[0]).toEqual(expect.objectContaining({ text: GUIDE, href: GUIDE }));
    });

    test('takes no words that follow after other letters are deleted', async () => {
      const { editor } = openPage(`${GUIDE}/`);

      await press('{Backspace}');
      await compose('に', '日本');

      expect(shown(editor)).toEqual([
        expect.objectContaining({ text: GUIDE, href: GUIDE }),
        '日本',
      ]);
    });
  });

  test('a rare character begins the words behind an address as any other does', async () => {
    const { editor } = openPage(GUIDE);

    await cdp().send('Input.insertText', { text: '𠮷野家' });

    expect(shown(editor)).toEqual([
      expect.objectContaining({ text: GUIDE, href: GUIDE }),
      '𠮷野家',
    ]);
  });

  test('an address written by hand with Japanese in it is linked whole', async () => {
    const { editor } = openPage('');

    await type('https://maps.example/');
    await compose('t', '東京');
    await type(' next');

    const url = 'https://maps.example/東京';
    expect(shown(editor)).toEqual([expect.objectContaining({ text: url, href: url }), ' next']);
  });

  test('a pasted path with Japanese in it goes on an address whole', async () => {
    const { editor } = openPage('https://maps.example');

    pastePlain(editor, '/東京/資料、案内.pdf');
    await type(' next');

    const url = 'https://maps.example/東京/資料、案内.pdf';
    expect(shown(editor)).toEqual([expect.objectContaining({ text: url, href: url }), ' next']);
  });

  test('a path with Japanese in it joins an address whole when the space between them goes', async () => {
    const { editor } = openPage('https://maps.example/ wiki/東京、北');
    editor.commands.setTextSelection(1 + 'https://maps.example/ '.length);

    await press('{Backspace}');

    const url = 'https://maps.example/wiki/東京、北';
    expect(shown(editor)).toEqual([expect.objectContaining({ text: url, href: url })]);
  });

  test('a Catalan middle dot does not end an address', async () => {
    const { editor } = openPage('https://maps.example/col');

    await type('·legi ');

    const url = 'https://maps.example/col·legi';
    expect(shown(editor)).toEqual([expect.objectContaining({ text: url, href: url }), ' ']);
  });

  test('words behind it, after someone else changed the line', async () => {
    const { editor, page } = openPage(PAGE);

    someoneElse(page, (line) => line.insert(0, 'Please '));
    await type(' first');

    expect(shown(editor)).toEqual(['Please see the ', guide, ' first']);
  });

  test('a word composed in front of it in bold stays bold', async () => {
    const { editor } = openPage(`[guide](${GUIDE})`);
    editor.commands.setTextSelection(1);

    await press('{ControlOrMeta>}b{/ControlOrMeta}');
    await compose('に', '日本');

    await expect.poll(() => saved(editor)).toBe(`**日本**[guide](${GUIDE})\n`);
  });

  test.each([
    ['at the start of plain words', 'plain', 1],
    ['inside the words of a link', `[guide](${GUIDE})`, 3],
  ])('composing %s is left to the browser', async (_where, source, caret) => {
    const { editor } = openPage(source);
    editor.commands.setTextSelection(caret);
    const onMarks = vi.fn();
    editor.on('transaction', ({ transaction }) => transaction.storedMarksSet && onMarks());

    await compose('に');

    await expect.poll(() => editor.state.doc.textContent).toContain('に');
    expect(onMarks).not.toHaveBeenCalled();
  });

  test('an arrow key with no open end beside the cursor sends nothing to the editor', async () => {
    const { editor } = openPage(PAGE);
    const onTransaction = vi.fn();
    editor.on('transaction', onTransaction);

    await press('{ArrowRight}');
    expect(onTransaction).not.toHaveBeenCalled();
    await press('{ArrowLeft}');
    expect(onTransaction).toHaveBeenCalled();
  });

  test.each([
    ['that starts a line', `[guide](${GUIDE}) first`, []],
    ['right behind a line break', `Start\\\n[guide](${GUIDE}) first`, ['Start', '<hardBreak>']],
  ])('words in front of a link %s', async (_where, source, before) => {
    for (const enter of [() => type('日本'), () => compose('に', '日本')]) {
      const { editor } = openPage(source);
      editor.commands.setTextSelection(textPosition(editor, 'guide'));

      await enter();

      await expect.poll(() => shown(editor)).toEqual([...before, '日本', guide, ' first']);
    }
  });

  test('a word composed in front of it before the editor has heard where the caret went', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    const { editor } = openPage(`[guide](${GUIDE}) first`);
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    const withhold = (event: Event) => event.stopImmediatePropagation();
    window.addEventListener('selectionchange', withhold, true);
    onTestFinished(() => window.removeEventListener('selectionchange', withhold, true));
    const { node, offset } = editor.view.domAtPos(2);

    document.getSelection()?.collapse(node, offset - 1);
    expect(editor.state.selection.from).toBe(editor.state.doc.content.size - 1);
    await compose('に', '日本');

    await expect.poll(() => shown(editor)).toEqual(['日本', guide, ' first']);
  });

  test.each<[string, (editor: Editor, text: string) => unknown]>([
    ['typed', (_editor, text) => type(text)],
    ['pasted', pastePlain],
  ])('text %s behind a link whose words are inline code is plain', async (_how, enter) => {
    const { editor } = openPage(`[\`guide\`](${GUIDE})`);

    await enter(editor, ' x');
    await type(' y');

    expect(saved(editor)).toBe(`[\`guide\`](${GUIDE}) x y\n`);
  });

  test('inline code switched on again behind a link in inline code, or typed on there, stays code', async () => {
    const { editor } = openPage(`[\`guide\`](${GUIDE})`);
    const code = () => [...editor.view.dom.querySelectorAll('code')].map((el) => el.textContent);

    await press('{ControlOrMeta>}ee{/ControlOrMeta}x');
    editor.commands.setTextSelection(1 + 'guide'.length);
    await type('y');

    expect(shown(editor)).toEqual([guide, 'yx']);
    expect(code().join('')).toBe('guideyx');
  });

  test.each<[string, () => unknown]>([
    ['typed', () => type('日本')],
    ['composed', () => compose('に', '日本')],
  ])('text %s in front of a link whose words are inline code is plain', async (_how, enter) => {
    const { editor } = openPage(`[\`guide\`](${GUIDE})`);
    editor.commands.setTextSelection(1);

    await enter();

    await expect.poll(() => saved(editor)).toBe(`日本[\`guide\`](${GUIDE})\n`);
  });

  test('a name typed over the link and words behind it is plain', async () => {
    const { editor } = openPage(`${PAGE} today`);
    select(editor, 'guide');
    const { from, to } = editor.state.selection;
    editor.commands.setTextSelection({ from, to: to + ' today'.length });

    await type('plan');

    expect(shown(editor)).toEqual(['see the plan']);
  });

  describe('until its words are changed', () => {
    test.each<[string, string, (editor: Editor) => unknown]>([
      ['typed over them', 'new plan', () => type('new plan')],
      ['with two prices typed over them', '$5-$10', () => type('$5-$10')],
      ['that goes on from its address typed over them', `${GUIDE}/x`, () => type(`${GUIDE}/x`)],
      ['composed over them', '日本', () => compose('に', 'にほ', '日本')],
      [
        'composed over them, selected from the end,',
        '日本',
        async (editor) => {
          const { from, to } = editor.state.selection;
          editor.commands.setTextSelection(to);
          await press(`{Shift>}${'{ArrowLeft}'.repeat(to - from)}{/Shift}`);
          await compose('に', '日本');
        },
      ],
      ['pasted over them', 'plan', (editor) => pastePlain(editor, 'plan')],
      [
        'put there by Replace all',
        'plan',
        (editor) => {
          editor.commands.setFindQuery('guide');
          editor.commands.replaceAllFindMatches('plan');
        },
      ],
    ])('a name %s keeps the link', async (_how, name, enter) => {
      const { editor } = openPage(`[guide](${GUIDE}) today`);
      select(editor, 'guide');

      await enter(editor);

      await expect.poll(() => shown(editor)).toEqual([link(name, GUIDE), ' today']);
    });

    test.each([
      ['brackets', 'Release [beta]', '[Release \\[beta\\]](URL)', '[big Release \\[beta\\]](URL)'],
      ['stars', '2*3*4 mm', '[2\\*3\\*4 mm](URL)', '[big 2\\*3\\*4 mm](URL)'],
      ['a bold part', 'Release <b>2</b>', '[Release **2**](URL)', '[big Release **2**](URL)'],
    ])(
      'a name with %s, copied from a web page and pasted over them, keeps the link',
      (_what, copied, whole, oneWord) => {
        const { editor } = openPage(`the [big guide](${GUIDE}) today`);
        for (const [words, saves] of [
          ['big guide', whole],
          ['guide', oneWord],
        ]) {
          select(editor, words);
          pasteFromWebPage(editor, copied);
          expect(saved(editor)).toBe(`the ${saves.replace('URL', GUIDE)} today\n`);
          editor.commands.undo();
        }
      },
    );

    test('an address copied from a web page and pasted over words in code stands outside the link', () => {
      const { editor } = openPage(`the [\`guide\`](${GUIDE}) today`);
      select(editor, 'guide');

      pasteFromWebPage(editor, 'https://other.example');

      expect(formatted(editor)).toEqual([['the https://other.example today', []]]);
    });

    test('a footnote made of one of its words stands outside the link', () => {
      const { editor } = openPage(`the [big guide](${GUIDE}) today`);
      select(editor, 'guide');

      editor.chain().deleteSelection().insertFootnoteReference('1').run();

      expect(formatted(editor)).toEqual([
        ['the ', []],
        ['big ', ['link']],
        ['<footnoteReference> today', []],
      ]);
    });

    test('a link pasted over the words takes the place of the link', () => {
      const { editor } = openPage(PAGE);
      select(editor, 'guide');

      pastePlain(editor, '[plan](https://other.example)');

      expect(shown(editor)).toEqual(['see the ', link('plan', 'https://other.example')]);
    });

    test('words with a link among them pasted over the words take the place of the link', () => {
      const { editor } = openPage(PAGE);
      select(editor, 'guide');

      pastePlain(editor, 'new [plan](https://other.example)');

      expect(shown(editor)).toEqual(['see the new ', link('plan', 'https://other.example')]);
    });

    test('words typed with a link switched on are its words', async () => {
      const { editor } = openPage('see');

      editor.commands.setLink({ href: GUIDE });
      await type('new plan');

      expect(shown(editor)).toEqual(['see', link('new plan', GUIDE)]);
    });

    test('the end of a name whose deletion was undone can be typed over with several words', async () => {
      const { editor } = openPage(`[Old guide](${GUIDE})`);
      select(editor, 'guide');

      await press('{Backspace}');
      await undo();
      await type('and new');

      expect(shown(editor)).toEqual([link('Old and new', GUIDE)]);
    });

    test.each([
      ['# New', `# [New guide](${GUIDE})\n`],
      ['- New', `- [New guide](${GUIDE})\n`],
      ['1. New', `1. [New guide](${GUIDE})\n`],
      ['> New', `> [New guide](${GUIDE})\n`],
    ])('"%s" typed over its first word keeps the link', async (typed, markdownOfPage) => {
      const { editor } = openPage(`[Old guide](${GUIDE})`);
      select(editor, 'Old');

      await type(typed);

      expect(saved(editor)).toBe(markdownOfPage);
    });

    test('a name typed over the word and the space behind it keeps the link', async () => {
      const { editor } = openPage(`${PAGE} today`);
      select(editor, 'guide');
      const { from, to } = editor.state.selection;
      editor.commands.setTextSelection({ from, to: to + 1 });

      await type('plan');

      expect(shown(editor)).toEqual(['see the ', link('plan', GUIDE), 'today']);
    });

    test.each<[string, (page: Y.Doc, editor: Editor) => void]>([
      [
        'someone else changes the line',
        (page) => someoneElse(page, (line) => line.insert(0, 'Please ')),
      ],
      ['something else lands in the line', (_page, editor) => insertLocal(editor, 'Please ', 1)],
      [
        'something else goes from the line',
        (_page, editor) => {
          insertLocal(editor, '-Please ', 1);
          editor.view.dispatch(editor.state.tr.delete(1, 2));
        },
      ],
    ])('a name being typed keeps the link while %s', async (_what, change) => {
      const { editor, page } = openPage(PAGE);
      select(editor, 'guide');

      await type('new');
      change(page, editor);
      await type(' plan');

      expect(shown(editor)).toEqual(['Please see the ', link('new plan', GUIDE)]);
    });

    const typedName = ['see the '.length, 'new'.length] as const;
    test.each<[string, (line: Y.XmlText) => void, string]>([
      ['unlinked', (line) => line.format(...typedName, { link: null }), 'see the new plan'],
      ['deleted', (line) => line.delete(...typedName), 'see the  plan'],
      [
        'replaced',
        (line) => {
          line.delete(...typedName);
          line.insert(typedName[0], 'old');
        },
        'see the  planold',
      ],
    ])('words behind a name that someone else %s are plain', async (_what, edit, shows) => {
      const { editor, page } = openPage(PAGE);
      select(editor, 'guide');

      await type('new');
      someoneElse(page, edit);
      await type(' plan');

      expect(shown(editor)).toEqual([shows]);
    });

    test.each<[string, (editor: Editor) => unknown]>([
      ['End', () => press('{End}')],
      ['Right Arrow', () => press('{ArrowRight}')],
      [
        'the cursor leaving and coming back',
        ({ commands, state }) => {
          commands.setTextSelection(1);
          commands.setTextSelection(state.selection.head);
        },
      ],
      [
        'a click behind it',
        ({ view, state }) => {
          const { right, top } = view.coordsAtPos(state.selection.head);
          const page = view.dom.getBoundingClientRect();
          const position = { x: right - page.left + 20, y: top - page.top + 5 };
          return userEvent.click(view.dom, { position });
        },
      ],
    ])('%s closes it behind a new name', async (_way, lead) => {
      const { editor } = openPage(PAGE);
      select(editor, 'guide');
      await type('plan');

      await lead(editor);
      await type(' x');

      expect(shown(editor)).toEqual(['see the ', link('plan', GUIDE), ' x']);
    });

    test.each<[string, (editor: Editor) => unknown]>([
      ['a paste', (editor) => pastePlain(editor, 'plan')],
      [
        'Replace all',
        (editor) => {
          editor.commands.setFindQuery('guide');
          editor.commands.replaceAllFindMatches('plan');
        },
      ],
      [
        'Replace',
        (editor) => {
          editor.commands.setFindQuery('guide');
          editor.commands.replaceCurrentFindMatch('plan');
        },
      ],
    ])('%s closes it behind the new name', async (_way, rename) => {
      const { editor } = openPage(PAGE);
      select(editor, 'guide');

      await rename(editor);
      await type('s');

      expect(shown(editor)).toEqual(['see the ', link('plan', GUIDE), 's']);
    });

    test('Backspace and letters correct its last word, and the next word is outside', async () => {
      const { editor } = openPage(`see the [guidd](${GUIDE})`);

      await press('{Backspace}');
      await type('e by Ann');

      expect(shown(editor)).toEqual(['see the ', guide, ' by Ann']);
    });

    test('words behind the name of a second link that someone else deleted are plain', async () => {
      const { editor, page } = openPage(`[a](https://a.example)[guide](${GUIDE})`);
      select(editor, 'guide');

      await type('new');
      someoneElse(page, (line) => line.delete(1, 'new'.length));
      await type(' plan');

      expect(shown(editor)).toEqual([link('a', 'https://a.example'), ' plan']);
    });

    test('Undo of a Backspace leads out', async () => {
      const { editor } = openPage(PAGE);

      await press('{Backspace}');
      await undo();
      await type('s');

      expect(shown(editor)).toEqual(['see the ', guide, 's']);
    });

    test('Undo of a Delete in front of it leads out', async () => {
      const { editor } = openPage(PAGE);
      editor.commands.setTextSelection(textPosition(editor, 'guide'));

      await press('{Delete}');
      await undo();
      await type('my');

      expect(shown(editor)).toEqual(['see the my', guide]);
    });

    test('a jump to a link that starts another line leads out', async () => {
      const { editor } = openPage(`[guide](${GUIDE})\n\n[Old plan](https://plan.example)`);
      select(editor, 'Old');

      await press('{Backspace}');
      editor.commands.setTextSelection(1);
      await type('my');

      expect(shown(editor)).toEqual(['my', guide, link(' plan', 'https://plan.example')]);
    });

    test.each([
      ['starts the line', '', []],
      ['follows a space', '[a](https://a.example) ', [link('a', 'https://a.example')]],
    ])('a paste in front of it, where it %s, leads out', async (_where, before, shows) => {
      const { editor } = openPage(`${before}[Old guide](${GUIDE})`);
      select(editor, 'Old ');

      await press('{Backspace}');
      pastePlain(editor, 'New ');
      await type('big');

      const inFront = before === '' ? 'New big' : ' New big';
      expect(shown(editor)).toEqual([...shows, inFront, guide]);
    });

    test('a link pasted behind a new name leads out, also when its words end alike', async () => {
      const { editor } = openPage(PAGE);
      select(editor, 'guide');

      await type('plan');
      pastePlain(editor, ' and the [new plan](https://other.example)');
      await type(' today');

      expect(shown(editor)).toEqual([
        'see the ',
        link('plan', GUIDE),
        ' and the ',
        link('new plan', 'https://other.example'),
        ' today',
      ]);
    });

    test('letters for its deleted first word keep it while someone else changes the line', async () => {
      const { editor, page } = openPage(`see the [Old guide](${GUIDE})`);
      select(editor, 'Old');

      await press('{Backspace}');
      someoneElse(page, (line) => line.insert(0, 'Please '));
      await type('New');

      expect(shown(editor)).toEqual(['Please see the ', link('New guide', GUIDE)]);
    });

    test('Backspace into the word in front of it leads out', async () => {
      const { editor } = openPage(`see the [Old guide](${GUIDE})`);
      select(editor, 'Old ');

      await press('{Backspace}');
      await press('{Backspace}');
      await type('ir');

      expect(shown(editor)).toEqual(['see their', guide]);
    });

    test('Backspace and an accent from a dead key correct its last word', async () => {
      const { editor } = openPage(`[cafe](${GUIDE})`);

      await press('{Backspace}');
      await compose('´', 'é');

      await expect.poll(() => shown(editor)).toEqual([link('café', GUIDE)]);
    });

    test('Backspace over the first of its words and new letters keep the link', async () => {
      for (const enter of [() => type('New'), () => compose('´', 'New')]) {
        for (const isSelected of [true, false]) {
          const { editor } = openPage(`[Old guide](${GUIDE})`);
          select(editor, 'Old');
          if (!isSelected) editor.commands.setTextSelection(editor.state.selection.to);

          await press('{Backspace}'.repeat(isSelected ? 1 : 'Old'.length));
          await enter();

          await expect.poll(() => shown(editor)).toEqual([link('New guide', GUIDE)]);
        }
      }
    });

    test.each([
      ['all of its words', 'guide', '日本'],
      ['its last word', 'Old guide', 'Old 日本'],
    ])(
      'an arrow key that picks a candidate of an input method keeps what is composed over %s in the link',
      async (_what, name, composed) => {
        const { editor } = openPage(`see the [${name}](${GUIDE})`);
        select(editor, 'guide');
        const caret = { selectionStart: 1, selectionEnd: 1 };
        await cdp().send('Input.imeSetComposition', { text: 'に', ...caret });

        const key = { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 229 };
        await cdp().send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
        await compose('にほ', '日本');

        await expect.poll(() => shown(editor)).toEqual(['see the ', link(composed, GUIDE)]);
      },
    );
  });

  test.each<[string, (editor: Editor) => unknown]>([
    ['Backspace', () => press('{Backspace}')],
    ['Delete', () => press('{Delete}')],
    ['Shift+Delete', () => press('{Shift>}{Delete}{/Shift}')],
    ['a cut', (editor) => dispatchClipboardEvent(editor, 'cut', new DataTransfer())],
    [
      'Backspace, letter by letter',
      (editor) => {
        const { from, to } = editor.state.selection;
        editor.commands.setTextSelection(to);
        return press('{Backspace}'.repeat(to - from));
      },
    ],
    [
      'a phone keyboard, with no key of its own',
      () => {
        const key = { type: 'keyDown', key: 'Unidentified', windowsVirtualKeyCode: 229 } as const;
        return cdp().send('Input.dispatchKeyEvent', { ...key, commands: ['deleteBackward'] });
      },
    ],
    [
      'an input method, in what it composed over them',
      async () => {
        for (const text of ['に', '']) {
          const caret = { selectionStart: text.length, selectionEnd: text.length };
          await cdp().send('Input.imeSetComposition', { text, ...caret });
        }
      },
    ],
  ])(
    'letters typed where all words of a link were deleted with %s are plain',
    async (_way, remove) => {
      for (const [source, words, shows] of [
        [`- [guide](${GUIDE})`, 'guide', ['Buy milk']],
        [`${PAGE} today`, 'guide', ['see the Buy milk today']],
        ['see https://a.example', 'https://a.example', ['see Buy milk']],
        [`[a](${GUIDE})[b](https://b.example)`, 'b', [link('a', GUIDE), 'Buy milk']],
      ] as const) {
        const { editor } = openPage(source);
        select(editor, words);

        await remove(editor);
        await expect.poll(() => editor.state.doc.textContent).not.toContain(words);
        await type('Buy milk');

        expect(shown(editor)).toEqual(shows);
      }
    },
  );

  test.each<[string, string[]]>([
    ['- [ ] Read', []],
    ['- Read', []],
    ['1. Read', []],
    ['- [ ] Read\n  <img src="door.png" />', []],
    ['- Read\n\n  | Day |\n  | --- |\n  | Monday |', ['Day', 'Monday']],
  ])(
    'an address typed at the end of the first line of "%s" is a link when Enter starts the next item',
    async (item, below) => {
      const { editor } = openPage(item);
      editor.commands.focus(textPosition(editor, 'Read') + 'Read'.length);

      await press(' https://example.com/plan{Enter}Reply');

      expect(shown(editor)).toEqual([
        'Read ',
        address('https://example.com/plan'),
        ...below,
        'Reply',
      ]);
    },
  );

  test('letters typed on the line below a deleted link are plain', async () => {
    const { editor } = openPage(`[guide](${GUIDE})`);

    await press('{Backspace}'.repeat('guide'.length));
    await press('{Enter}');
    await type('plan');

    expect(shown(editor)).toEqual(['plan']);
  });

  test.each([
    ['Backspace', 1, '{Backspace}'],
    ['Delete', 0, '{Delete}'],
  ] as const)(
    'correcting the first letter with %s changes the email recipient',
    async (_, offset, key) => {
      const { editor } = openPage('Contact teal@example.org today');
      editor.commands.setTextSelection(textPosition(editor, 'teal') + offset);

      await press(`${key}r`);

      const recipient = 'real@example.org';
      const file = saved(editor);
      const line = ['Contact ', email(recipient), ' today'];
      expect({ page: shown(editor), file, reopened: shown(openPage(file).editor) }).toEqual({
        page: line,
        file: `Contact ${recipient} today\n`,
        reopened: line,
      });
    },
  );

  test.each([
    ['A label', 'xteal@example.org', 'x', 'Email: ', 'Email: teal@example.org'],
    ['A word', 'xteal@example.org', 'x', 'or ', 'or teal@example.org'],
    ['A line', 'xteal@example.org', 'x', 'Teal{Enter}', 'Teal\n\nteal@example.org'],
    ['Words', 'https://www.example.org', 'https://', 'See the ', 'See the www.example.org'],
    ['An address', 'xbo.b@example.org', 'x', 'a@b.org or ', 'a@b.org or bo.b@example.org'],
    ['Another scheme', 'http://www.example.org', 'http://', 'https://', 'https://www.example.org'],
    ['A typo', 'https://www.b.org', 'https://', 'htp{Backspace}tp://', 'http://www.b.org'],
    ['An accented letter', 'teal@example.org', 't', 'é', 'éeal@example.org'],
    [
      'A letter after a way out',
      'teal@example.org',
      't',
      '{ArrowRight}{ArrowLeft}s',
      'seal@example.org',
    ],
    ['A letter in brackets', '(mohn@example.org)', 'm', 'j', '(john@example.org)'],
    ['A letter in quotation marks', '“mohn@example.org”', 'm', 'j', '“john@example.org”'],
    ['A bracket', 'xteal@example.org or', 'x', '(', '(teal@example.org or'],
    [
      'Another scheme in brackets',
      '(http://www.example.org)',
      'http://',
      'https://',
      '(https://www.example.org)',
    ],
    ['A label and a letter', 'mohn@example.org', 'm', 'Email: j', 'Email: john@example.org'],
    ['A bold label', 'xteal@example.org', 'x', '**Email**: ', '**Email**: teal@example.org'],
    [
      'A linked name',
      'xteal@example.org',
      'x',
      '[[Teal](https://example.com/teal), ',
      '[Teal](https://example.com/teal), teal@example.org',
    ],
    ['A letter behind a comma', 'a@b.org,mohn@b.org', 'm', 'j', 'a@b.org,john@b.org'],
    ['A letter behind the same address', 'jo@b.org,xjo@b.org', 'x', 'a', 'jo@b.org,ajo@b.org'],
    ['A letter behind a site', '<https://a.org>,mo@b.org', 'm', 'j', '<https://a.org>,jo@b.org'],
  ])(
    '%s typed in place of the first signs of %s makes the links that the text reads as',
    async (_what, source, signs, keys, after) => {
      const { editor } = openPage(source);
      select(editor, signs);
      await press('{Backspace}');

      await press(keys);

      expect(saved(editor)).toBe(`${after}\n`);
      expect(shown(editor)).toEqual(shown(openPage(after).editor));
    },
  );

  test.each([
    ['in brackets', '(jahn@example.org)', '(john@example.org)'],
    ['behind a colon', 'Email:jahn@example.org', 'Email:john@example.org'],
    [
      'in the query of a web address in brackets',
      '(https://a.example/?to=jahn@example.org)',
      '(https://a.example/?to=john@example.org)',
    ],
  ])('a letter corrected in the middle of an address %s', async (_where, source, after) => {
    const { editor } = openPage(source);
    editor.commands.setTextSelection(textPosition(editor, 'ahn') + 1);

    await press('{Backspace}o');

    expect(saved(editor)).toBe(`${after}\n`);
    expect(shown(editor)).toEqual(shown(openPage(after).editor));
  });

  test.each(['<mailto:john@example.org>', '<ssh://john@example.org>'])(
    'a letter typed into %s and deleted again leaves it as it was',
    async (source) => {
      const { editor } = openPage(source);
      const before = shown(editor);
      editor.commands.setTextSelection(textPosition(editor, 'ohn'));

      await press('x{Backspace}');

      expect(saved(editor)).toBe(`${source}\n`);
      expect(shown(editor)).toEqual(before);
    },
  );

  test('Replace all after a correction by hand leads every address where it reads', async () => {
    const { editor } = openPage('http://www.a.org http://www.b.org http://www.c.org');
    select(editor, 'http://');
    await type('https://');

    editor.commands.setFindQuery('http://');
    editor.commands.replaceAllFindMatches('https://');

    expect(shown(editor)).toEqual([
      address('https://www.a.org'),
      ' ',
      address('https://www.b.org'),
      ' ',
      address('https://www.c.org'),
    ]);
  });

  test.each([
    ['taken out', 'old', '{Backspace}', 'https://a.example/', []],
    ['replaced by a space', '/old', ' ', 'https://a.example', [' ']],
  ])(
    'the end of an address and the space behind it %s in front of another',
    async (_what, end, key, first, between) => {
      const { editor } = openPage('https://a.example/old https://b.example');
      const from = textPosition(editor, end);
      editor.commands.setTextSelection({ from, to: from + `${end} `.length });

      await press(key);

      expect(shown(editor)).toEqual([address(first), ...between, address('https://b.example')]);
    },
  );

  test('an address typed right in front of another leaves that one its target', async () => {
    const { editor } = openPage('xbo.b@example.org');
    select(editor, 'x');

    await press('{Backspace}a@b.org,');

    expect(shown(editor)).toEqual(['a@b.org,', email('bo.b@example.org')]);
  });

  test('a link pasted over the first letter of an address leaves both their targets', () => {
    const { editor } = openPage('xteal@example.org');
    select(editor, 'x');

    pastePlain(editor, '[docs](https://other.example)');

    expect(shown(editor)).toEqual([
      link('docs', 'https://other.example'),
      email('teal@example.org'),
    ]);
  });

  test('a link pasted behind a space over the end of an address keeps its target', () => {
    const { editor } = openPage('https://example.com/?next=https://other.org');
    select(editor, 'https://other.org');

    pastePlain(editor, ' [https://other.org](https://target.example)');

    expect(shown(editor)).toEqual([
      address('https://example.com/?next='),
      ' ',
      link('https://other.org', 'https://target.example'),
    ]);
  });

  test('a new line begun in front of an address in bold text is bold', async () => {
    const { editor } = openPage('**xteal@example.org**');
    select(editor, 'x');

    await press('{Backspace}Teal{Shift>}{Enter}{/Shift}at ');

    expect(saved(editor)).toBe('**Teal**\\\n**at teal@example.org**\n');
  });

  test.each<[string, (line: Y.XmlText) => void, string]>([
    ['behind', (line) => line.insert(line.length, ' or later'), 'Ask real@example.org or later'],
    ['in front of', (line) => line.insert(3, ' them at'), 'Ask them at real@example.org'],
  ])(
    'the first letters of an address are corrected while someone else writes %s it',
    async (_where, write, after) => {
      const { editor, page } = openPage('Ask teal@example.org');
      select(editor, 'te');
      await press('{Backspace}r');

      someoneElse(page, write);
      await press('e');

      expect(saved(editor)).toBe(`${after}\n`);
      expect(shown(editor)).toEqual(shown(openPage(after).editor));
    },
  );

  test.each<[string, string, string, Shown]>([
    ['typed on', 'https://example.com', '/docs', address('https://example.com/docs')],
    [
      'typed on behind a dot',
      'https://example.com/a',
      '.html',
      address('https://example.com/a.html'),
    ],
    [
      'an email address typed on behind a dot',
      'me@example.co',
      '.uk',
      { text: 'me@example.co.uk', href: 'mailto:me@example.co.uk', linkStyle: 'gfm-autolink' },
    ],
    [
      'corrected back to a dot',
      'https://example.com',
      '{Backspace}{Backspace}{Backspace}org',
      address('https://example.org'),
    ],
    [
      'changed at its end',
      'https://example.com/v1',
      '{Shift>}{ArrowLeft}{/Shift}2',
      address('https://example.com/v2'),
    ],
    [
      'typed over with another',
      'https://a.example',
      '{Shift>}{Home}{/Shift}https://b.example',
      address('https://b.example'),
    ],
    [
      'typed over with an email address',
      'https://a.example',
      '{Shift>}{Home}{/Shift}me@b.example',
      { text: 'me@b.example', href: 'mailto:me@b.example', linkStyle: 'gfm-autolink' },
    ],
    [
      'typed anew behind its first letters',
      'https://a.example',
      `${'{Backspace}'.repeat('//a.example'.length)}//b.example`,
      address('https://b.example'),
    ],
    [
      'changed in its middle',
      'https://example.com/docs',
      `${'{ArrowLeft}'.repeat('/docs'.length)}{Shift>}${'{ArrowLeft}'.repeat(3)}{/Shift}org${LINE_END}`,
      address('https://example.org/docs'),
    ],
    [
      'changed behind an underscore',
      'https://example.com/a_b',
      '{Backspace}c',
      address('https://example.com/a_c'),
    ],
    [
      'cut back past an underscore',
      'https://example.com/a_b',
      '{Backspace}{Backspace}',
      address('https://example.com/a'),
    ],
    [
      'given an underscore in its last part',
      'https://example.com/docs',
      `{Shift>}${'{ArrowLeft}'.repeat('docs'.length)}{/Shift}my_page`,
      address('https://example.com/my_page'),
    ],
  ])('a bare address %s leads where it says', async (_how, before, keys, after) => {
    const { editor } = openPage(before);

    await press(keys);

    expect(shown(editor)).toEqual([after]);
    expect(saved(editor)).toBe(`${editor.state.doc.textContent}\n`);
    await type(' now');
    expect(shown(editor)).toEqual([after, ' now']);
  });

  test('a bare address that is partly bold leads where it says as a whole', async () => {
    const { editor } = openPage('https://example.com/docs');
    const from = textPosition(editor, 'docs');
    const bold = editor.schema.marks.strong.create();
    editor.view.dispatch(editor.state.tr.addMark(from, from + 'docs'.length, bold));
    editor.commands.setTextSelection(from + 1);

    await press('{Backspace}');

    const href = 'https://example.com/ocs';
    expect(shown(editor)).toEqual([
      { text: 'https://example.com/', href, linkStyle: 'gfm-autolink' },
      { text: 'ocs', href, linkStyle: 'gfm-autolink' },
    ]);
  });

  test.each([
    ['https://example.com', 'https://example.com'],
    ['https://example.com/a', 'https://example.com/a_'],
  ])('%s and an underscore lead to %s, also from the file', async (before, href) => {
    const { editor } = openPage(before);

    await type('_');
    for (const { state } of [editor, openPage(saved(editor)).editor]) {
      expect(state.doc.firstChild?.firstChild?.marks[0]?.attrs.href).toBe(href);
    }

    putCaretAtEnd(editor);
    await press('{Backspace}/b');
    expect(shown(editor)).toEqual([address(`${before}/b`)]);
  });

  test.each<[string, (editor: Editor) => unknown]>([
    ['typed', () => type('our site')],
    ['pasted', (editor) => pastePlain(editor, 'our site')],
  ])('words %s over a bare address keep it in the file', async (_how, enter) => {
    const { editor } = openPage('https://a.example');
    select(editor, 'https://a.example');

    await enter(editor);

    expect(shown(editor)).toEqual([
      { text: 'our site', href: 'https://a.example', linkStyle: 'gfm-autolink' },
    ]);
    expect(saved(editor)).toBe('[our site](https://a.example)\n');
  });

  test.each([
    ['A bare address', 'https://example.com/docs', 'https://other.org/docs'],
    ['An address in angle brackets', '<https://example.com/docs>', '<https://other.org/docs>'],
  ])(
    '%s changed in two goes, with a click elsewhere in between, leads where it says',
    async (_what, source, after) => {
      const { editor } = openPage(`see ${source}`);
      select(editor, 'example.com');

      await press('{Backspace}');
      const { left, top } = editor.view.coordsAtPos(1);
      const page = editor.view.dom.getBoundingClientRect();
      const position = { x: left - page.left + 1, y: top - page.top + 5 };
      await userEvent.click(editor.view.dom, { position });
      expect(editor.state.selection.head).toBe(1);
      await press(`${'{ArrowRight}'.repeat('see https://'.length)}other.org`);

      expect(saved(editor)).toBe(`see ${after}\n`);
      expect(shown(editor)).toEqual([
        'see ',
        expect.objectContaining({ text: 'https://other.org/docs', href: 'https://other.org/docs' }),
      ]);
    },
  );

  test('what someone else changes in a bare address is shown as the shared page holds it', () => {
    const { editor, page } = openPage('https://a.example');

    someoneElse(page, (line) => line.insert('https://'.length, 'x'));

    expect(shown(editor)).toEqual([
      { text: 'https://xa.example', href: 'https://a.example', linkStyle: 'gfm-autolink' },
    ]);
  });

  test.each<[string, Shown, (editor: Editor) => unknown]>([
    ['gets another link', link('docs', GUIDE), (editor) => pastePlain(editor, GUIDE)],
    ['loses its link', 'docs', (editor) => editor.commands.unsetLink()],
  ])('a bare address whose end %s leads where the rest says', (_what, end, change) => {
    const { editor } = openPage('https://example.com/docs');
    select(editor, 'docs');

    change(editor);

    expect(shown(editor)).toEqual([address('https://example.com/'), end]);
  });

  test('removing a space inside a bare address restores the whole link', async () => {
    const url = 'https://docs.example.org/releases/spring';
    const { editor } = openPage(`See ${url}.`);
    editor.commands.setTextSelection(textPosition(editor, '.org'));

    await press(' ');
    expect(shown(editor)).toEqual([
      'See ',
      address('https://docs.example'),
      ' .org/releases/spring.',
    ]);
    await press('{Backspace}');

    expect({ page: shown(editor), file: saved(editor) }).toEqual({
      page: ['See ', address(url), '.'],
      file: `See ${url}.\n`,
    });
  });

  test.each([
    ['a line break', '{Enter}', 'start', '{Backspace}'],
    ['two spaces', '  ', '  start', '{ArrowLeft}{ArrowLeft}{Delete}{Delete}'],
  ])('removing %s from a path restores one link', async (_what, split, rest, join) => {
    const url = 'https://example.com/help/start';
    const { editor } = openPage(url);
    editor.commands.setTextSelection(textPosition(editor, 'start'));

    await press(split);
    expect(shown(editor)).toEqual([address('https://example.com/help/'), rest]);
    await press(join);

    expect({ page: shown(editor), file: saved(editor) }).toEqual({
      page: [address(url)],
      file: `${url}\n`,
    });
  });

  test('a split email address becomes a link again when the space goes', async () => {
    const { editor } = openPage('help@example.org');
    editor.commands.setTextSelection(textPosition(editor, '.org'));

    await press(' ');
    expect(shown(editor)).toEqual(['help@example .org']);
    await press('{Backspace}');

    expect({ page: shown(editor), file: saved(editor) }).toEqual({
      page: [
        { text: 'help@example.org', href: 'mailto:help@example.org', linkStyle: 'gfm-autolink' },
      ],
      file: 'help@example.org\n',
    });
  });

  test('removing a space inside a freshly typed address links the whole address', async () => {
    const url = 'https://docs.example.org/help';
    const { editor } = openPage();
    await type(url);
    editor.commands.setTextSelection(textPosition(editor, '.org'));
    await press(' ');
    expect(shown(editor)).toEqual([address('https://docs.example'), ' .org/help']);
    await press('{Backspace}');
    expect({ page: shown(editor), file: saved(editor) }).toEqual({
      page: [address(url)],
      file: `${url}\n`,
    });
  });

  test.each<[string, (line: Y.XmlText) => void, string, string]>([
    ['types in front of it', (line) => line.insert(0, 'Today: '), 'Today: ', ''],
    [
      'changes words on both sides of it at once',
      (line) => {
        line.insert(0, 'Today: ');
        line.insert(line.length, ' at noon');
      },
      'Today: ',
      ' at noon',
    ],
  ])('a split address rejoins after someone else %s', async (_what, edit, before, behind) => {
    const url = 'https://example.com/help/start';
    const { editor, page } = openPage(`${url} now`);
    editor.commands.setTextSelection(textPosition(editor, 'start'));
    await press(' ');
    someoneElse(page, edit);

    editor.commands.setTextSelection(textPosition(editor, ' start'));
    await press('{Delete}');

    expect(saved(editor)).toBe(`${before}${url} now${behind}\n`);
    expect(shown(editor)).toContainEqual(address(url));
  });

  test.each([
    ['a space', 'https://library.example .org/notes,', '', 'https://library.example.org/notes'],
    ['an Enter', 'https://docs.org/\n\nhelp,', '', 'https://docs.org/help'],
    ['a Shift+Enter', 'https://docs.org/  \nhelp,', '', 'https://docs.org/help'],
    ['a space behind www.', 'www.docs.org/ help,', 'http://', 'www.docs.org/help'],
    ['a space in an email address', 'help@docs.org .uk,', 'mailto:', 'help@docs.org.uk'],
    ['a space behind a brace', 'https://docs.org/{id} /notes,', '', 'https://docs.org/{id}/notes'],
    ['a space behind an &', 'https://docs.org/?a=1& b=2,', '', 'https://docs.org/?a=1&b=2'],
    [
      'a space behind an underscore',
      '[https://docs.org/New_](https://docs.org/New_) York,',
      '',
      'https://docs.org/New_York',
    ],
  ])(
    'an address that %s split before the page was opened is whole again without it',
    async (_what, source, scheme, text) => {
      const { editor } = openPage(source);
      const [first] = shown(editor);
      if (typeof first !== 'object' || !('text' in first)) throw new Error('No link to join');
      editor.commands.setTextSelection(1 + first.text.length);

      await press('{Delete}');

      expect({ page: shown(editor), file: saved(editor) }).toEqual({
        page: [{ text, href: scheme + text, linkStyle: 'gfm-autolink' }, ','],
        file: `${text},\n`,
      });
    },
  );

  test.each<[string, Formatted[]]>([
    [
      'https://docs.org/',
      [
        ['https://docs.org/', ['link', 'commentThread']],
        ['help', ['link']],
      ],
    ],
    [
      'he',
      [
        ['https://docs.org/', ['link']],
        ['he', ['link', 'commentThread']],
        ['lp', ['link']],
      ],
    ],
  ])(
    'an address with a review comment on %s is whole again without its space',
    async (words, shows) => {
      const { editor } = openPage('https://docs.org/ help');
      select(editor, words);
      editor.commands.setCommentThread('thread');
      editor.commands.setTextSelection(1 + 'https://docs.org/'.length);

      await press('{Delete}');

      expect({ page: formatted(editor), file: saved(editor) }).toEqual({
        page: shows,
        file: 'https://docs.org/help\n',
      });
    },
  );

  test('an address made code together with the words behind it leads where it did when the space goes', async () => {
    const { editor } = openPage('https://docs.org/ help');
    editor.commands.selectAll();
    editor.commands.toggleCode();
    editor.commands.setTextSelection(textPosition(editor, ' help'));

    await press('{Delete}');

    expect({ links: shown(editor), formats: formatted(editor) }).toEqual({
      links: [address('https://docs.org/'), 'help'],
      formats: [
        ['https://docs.org/', ['code', 'link']],
        ['help', ['code']],
      ],
    });
  });

  test.each([
    ['a written link', '[https://docs.org/](https://docs.org/) help'],
    ['a link in angle brackets', '<https://docs.org/> help'],
    ['a link with a title', '[https://docs.org/a_](https://docs.org/a_ "Docs") help'],
    ['a bold address', '**https://docs.org/** help'],
    ['an address before a component', 'https://docs.org/ <Badge text="b" />help'],
    ['an address before a link', `https://docs.org/ [guide](${GUIDE})`],
    ['an address before code', 'https://docs.org/ `help`'],
    ['an address before an escaped sign', String.raw`https://docs.org/ \_help`],
    ['half an address that was no link', 'https:// docs.org/help'],
    ['half an email address', 'help@docs .org'],
  ])('%s leads where it did when the space behind it goes', async (_what, source) => {
    const { editor } = openPage(source);
    const links = () => shown(editor).filter((piece) => typeof piece === 'object');
    const before = { text: editor.state.doc.textContent, links: links() };
    select(editor, ' ');

    await press('{Delete}');

    expect({ text: editor.state.doc.textContent, links: links() }).toEqual({
      text: before.text.replace(' ', ''),
      links: before.links,
    });
  });

  test('what is left of an address whose host goes with the space behind it takes in no other host', async () => {
    const { editor } = openPage('https://docs.org/ help');
    select(editor, 'docs.org/');
    const { from, to } = editor.state.selection;
    editor.commands.setTextSelection({ from, to: to + 1 });

    await press('{Delete}');

    expect(shown(editor)).toEqual([
      { text: 'https://', href: 'https://docs.org/', linkStyle: 'gfm-autolink' },
      'help',
    ]);
  });

  test('a full stop typed over the space behind an address and deleted again leaves the link as it was', async () => {
    const { editor } = openPage('https://docs.org help');
    select(editor, ' ');

    await type('.');
    expect(shown(editor)).toEqual([address('https://docs.org'), '.help']);
    await press('{Backspace}');

    expect(shown(editor)).toEqual([address('https://docs.org'), 'help']);
  });

  test('a reader who opens the page after a split can rejoin the whole address', async () => {
    const url = 'https://docs.example.org/releases';
    const writer = openPage(url);
    writer.editor.commands.setTextSelection(textPosition(writer.editor, '.org'));
    await press(' ');

    const { editor, page } = openPage();
    Y.applyUpdate(page, Y.encodeStateAsUpdate(writer.page), 'open');
    editor.commands.setTextSelection(textPosition(editor, '.org'));
    await press('{Backspace}');

    expect({ page: shown(editor), file: saved(editor) }).toEqual({
      page: [address(url)],
      file: `${url}\n`,
    });

    await undo();
    expect(shown(editor)).toEqual([address('https://docs.example'), ' .org/releases']);
  });

  const ADDRESSES: readonly [what: string, written: string, end: string, split: Shown[]][] = [
    [
      'a web address',
      'https://example.com/help/start',
      'start',
      [address('https://example.com/help/'), ' start'],
    ],
    ['an email address', 'help@example.org', '.org', ['help@example .org']],
    [
      'an address in angle brackets',
      '<https://docs.org/help>',
      'lp',
      [{ text: 'https://docs.org/he', href: 'https://docs.org/he', linkStyle: 'autolink' }, ' lp'],
    ],
  ];

  test.each(ADDRESSES)(
    '%s that someone else split rejoins when the space goes',
    async (_what, written, end, split) => {
      const source = `## Addresses\n\n${written}\n`;
      const { editor, page } = openPage(source);
      const whole = shown(editor);
      const theirs = openPage();
      Y.applyUpdate(theirs.page, Y.encodeStateAsUpdate(page));
      theirs.editor.commands.setTextSelection(textPosition(theirs.editor, end));
      await press(' ');
      Y.applyUpdate(page, Y.encodeStateAsUpdate(theirs.page), 'their edit');
      expect(shown(editor)).toEqual(['Addresses', ...split]);

      editor.view.focus();
      editor.commands.setTextSelection(textPosition(editor, ` ${end}`));
      await press('{Delete}');

      expect({ page: shown(editor), file: saved(editor) }).toEqual({ page: whole, file: source });
    },
  );

  test.each(ADDRESSES)(
    '%s that Undo split again rejoins when the space goes',
    async (_what, written, end, split) => {
      const source = `## Addresses\n\n${written}\n`;
      const { editor } = openPage(source);
      const whole = shown(editor);
      editor.commands.setTextSelection(textPosition(editor, end));
      await press(' ');
      readUndoManager(editor)?.stopCapturing();
      await press('{Backspace}');
      expect(shown(editor)).toEqual(whole);

      await undo();
      expect(shown(editor)).toEqual(['Addresses', ...split]);
      editor.commands.setTextSelection(textPosition(editor, ` ${end}`));
      await press('{Delete}');

      expect({ page: shown(editor), file: saved(editor) }).toEqual({ page: whole, file: source });
    },
  );

  test.each([
    ['typed again', () => press('t')],
    ['brought back by Undo', () => undo()],
  ])('a split address whose last letter was deleted and %s rejoins', async (_how, bringBack) => {
    const url = 'https://example.com/help/start';
    const { editor } = openPage(url);
    editor.commands.setTextSelection(textPosition(editor, 'start'));
    await press(' ');
    readUndoManager(editor)?.stopCapturing();

    await press(`${LINE_END}{Backspace}`);
    expect(editor.state.doc.textContent).toBe('https://example.com/help/ star');
    await bringBack();
    expect(editor.state.doc.textContent).toBe('https://example.com/help/ start');
    editor.commands.setTextSelection(textPosition(editor, ' start'));
    await press('{Delete}');

    expect({ page: shown(editor), file: saved(editor) }).toEqual({
      page: [address(url)],
      file: `${url}\n`,
    });
  });

  test.each([
    ['last', ['ample', 'an/x']],
    ['first', ['an/x', 'ample']],
  ])('an address split twice rejoins, the %s space taken out first', async (_which, joins) => {
    const url = 'https://example.org/plan/x';
    const { editor } = openPage(url);
    for (const words of ['an/x', 'ample']) {
      editor.commands.setTextSelection(textPosition(editor, words));
      await press(' ');
    }

    for (const words of joins) {
      editor.commands.setTextSelection(textPosition(editor, words));
      await press('{Backspace}');
    }

    expect(shown(editor)).toEqual([address(url)]);
  });

  test('a split address rejoins when its second half became a link by itself', async () => {
    const url = 'https://example.com/?next=https://other.org';
    const { editor } = openPage(url);
    editor.commands.setTextSelection(textPosition(editor, 'https://other.org'));
    await press(` ${LINE_END} `);
    await expect
      .poll(() => shown(editor))
      .toEqual([address('https://example.com/?next='), ' ', address('https://other.org'), ' ']);

    editor.commands.setTextSelection(textPosition(editor, 'https://other.org'));
    await press('{Backspace}');

    expect(shown(editor)).toEqual([address(url), ' ']);
  });

  test.each([
    ['first', 'https://example.com/help/', [link('https://example.com/help/', GUIDE), 'start']],
    ['second', 'start', [address('https://example.com/help/'), link('start', GUIDE)]],
  ])('a link given to the %s half of a split address stays', async (_which, half, shows) => {
    const { editor } = openPage('https://example.com/help/start');
    editor.commands.setTextSelection(textPosition(editor, 'start'));
    await press(' ');
    select(editor, half);
    editor.commands.setLink({ href: GUIDE });

    editor.commands.setTextSelection(textPosition(editor, 'start'));
    await press('{Backspace}');

    expect(shown(editor)).toEqual(shows);
  });

  test('deleting a space before Japanese keeps the word outside the address', async () => {
    const { editor } = openPage(`${GUIDE} です`);
    editor.commands.setTextSelection(1 + GUIDE.length);

    await press('{Delete}');

    const expected = [expect.objectContaining({ text: GUIDE, href: GUIDE }), 'です'];
    expect([shown(editor), shown(openPage(saved(editor)).editor)]).toEqual([expected, expected]);
  });

  test('a word joins a bare address without the space between them until the space returns', async () => {
    const { editor } = openPage('https://example.com today');
    editor.commands.setTextSelection(1 + 'https://example.com'.length);

    await press('{Delete}');
    expect(shown(editor)).toEqual([address('https://example.comtoday')]);
    await press(' ');

    expect(shown(editor)).toEqual([address('https://example.com'), ' today']);
  });

  test.each([
    ['a full-width space', '\u3000'],
    ['a no-break space', '\u00a0'],
  ])('%s ends a bare address, behind it and in it', async (_what, space) => {
    for (const [source, over, kept] of [
      ['https://example.com', '', 'https://example.com'],
      ['https://example.com/{id}', '', 'https://example.com/{id}'],
      ['https://example.com/docs', 'docs', 'https://example.com/'],
    ] as const) {
      const { editor } = openPage(source);
      if (over) select(editor, over);

      await handOver(space);
      await type('now');

      await expect.poll(() => shown(editor)).toEqual([address(kept), `${space}now`]);
    }
  });

  test('what is left of a bare address whose start was deleted with words before it leads where it says', async () => {
    const { editor } = openPage('see https://www.example.com');
    editor.commands.setTextSelection({ from: 1, to: 1 + 'see https://'.length });

    await press('{Backspace}');

    expect(shown(editor)).toEqual([
      { text: 'www.example.com', href: 'http://www.example.com', linkStyle: 'gfm-autolink' },
    ]);
  });

  test.each([
    ['a named link with the same target', '[www.a.example guide](https://a.example)'],
    ['an address with a sign that typing it leaves out', 'https://api.example.com/users/{id}'],
    ['an address with an unpaired brace that typing it leaves out', 'https://a.example/id}'],
  ])('typing elsewhere in the paragraph leaves %s as it is', async (_what, other) => {
    const { editor } = openPage(`[https://a.example](https://a.example) and ${other} now`);
    const before = shown(editor).slice(0, -1);

    await type('s');

    expect(shown(editor)).toEqual([...before, ' nows']);
  });

  test.each([
    ['in angle brackets', '<https://example.com/docs>', '<https://example.org/docs>'],
    [
      'that has a title',
      '[https://example.com/docs](https://example.com/docs "Docs")',
      '[https://example.org/docs](https://example.com/docs "Docs")',
    ],
    [
      'that starts a name',
      '[https://example.com docs](https://example.com)',
      '[https://example.org docs](https://example.com)',
    ],
  ])('an address %s that is changed is saved in its own form', async (_what, source, after) => {
    const { editor } = openPage(source);
    select(editor, 'com');

    await type('org');

    expect(saved(editor)).toBe(`${after}\n`);
  });

  test.each<[string, string, Shown]>([
    ['a link', `[guide](${GUIDE})`, guide],
    ['inline code', '`guide`', 'guide'],
  ])('%s pasted right behind a bare address stays beside it', (_what, pasted, shows) => {
    const { editor } = openPage('https://example.com');

    pastePlain(editor, pasted);

    expect(shown(editor)).toEqual([address('https://example.com'), shows]);
  });

  test.each([
    ['behind', '', ' now'],
    ['in front of', 's', ''],
  ])(
    'typing %s a Markdown link whose words are its address leaves it as written',
    async (_where, before, behind) => {
      const source = '[https://example.com](https://example.com)';
      const { editor } = openPage(source);
      if (before) editor.commands.setTextSelection(1);

      await type(before + behind);

      expect(saved(editor)).toBe(`${before}${source}${behind}\n`);
    },
  );

  test('typing behind an address that opens another app leaves it as written', async () => {
    const { editor } = openPage('<tel:112>');

    await type('s');

    expect(saved(editor)).toBe('<tel:112>s\n');
  });

  test('typing goes on behind words that an address was pasted over', async () => {
    const { editor } = openPage('see the guide');
    select(editor, 'guide');

    pastePlain(editor, GUIDE);
    await type(' first');

    expect(shown(editor)).toEqual(['see the ', guide, ' first']);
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

test('an address whose link was undone stays plain when a line opens elsewhere on the page', async () => {
  const { editor } = openPage('Contact\n\nLater');
  editor.commands.setTextSelection(textPosition(editor, 'Contact') + 'Contact'.length);
  await type(' https://example.com ');
  await undo();

  const end = editor.state.doc.content.size;
  editor
    .chain()
    .insertContentAt(end, { type: 'paragraph' })
    .setTextSelection(end + 1)
    .run();
  await type('x');

  expect(shown(editor).join('|')).toBe('Contact https://example.com |Later|x');
});

describe.each<[string, Shown[]]>([
  ['https://example.com ', [address('https://example.com'), ' ']],
  ['https://example.com/map。次 ', [address('https://example.com/map'), '。次 ']],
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

test.each([
  ['(*ptr', '*'],
  ['(**ptr', '**'],
])('a closing sign typed behind inline code leaves the signs in %s alone', async (code, sign) => {
  const { editor } = openPage(`Read \`${code}\` now\n`);
  editor.commands.focus('end');
  await type(sign);
  expect(formatted(editor)).toEqual([
    ['Read ', []],
    [code, ['code']],
    [` now${sign}`, []],
  ]);
});

test.each([
  ['i', 'call _load_config first', 'emphasis'],
  ['b', 'call __load__config first', 'strong'],
])('a name keeps its underscores while Ctrl+%s is on: %s', async (key, typed, mark) => {
  const { editor } = openPage();
  await userEvent.keyboard(`{ControlOrMeta>}${key}{/ControlOrMeta}`);
  await type(typed);
  expect(formatted(editor)).toEqual([[typed, [mark]]]);
});

test.each(['***ready***', '___ready___'])('Undo restores all six signs in %s', async (typed) => {
  const { editor } = openPage();
  joinQuickChangesIntoOneUndoStep(editor);
  await type(typed);
  expect(formatted(editor)).toEqual([['ready', ['emphasis', 'strong']]]);
  expect(saved(editor)).toBe(`${typed}\n`);
  await undo();
  expect(formatted(editor)).toEqual([[typed, []]]);
});

test('words typed behind a struck part that gets a new beginning stay as they are', async () => {
  const { editor } = openPage('~~Friday~~');
  await userEvent.keyboard('{Home}~~by {End}~~ Monday');
  expect(formatted(editor)).toEqual([
    ['by Friday', ['strike']],
    [' Monday', []],
  ]);
});

test('dollars typed around an imported subscript use the displayed underscore', async () => {
  const { editor } = openPage('Term a\\_1');
  editor.commands.setTextSelection('Term '.length + 1);

  await userEvent.keyboard('$');
  await userEvent.keyboard('{End}$ done');

  expect(shown(editor)).toEqual(['Term ', formula('a_1', '$'), ' done']);
  expect(saved(editor)).toBe('Term $a_1$ done\n');
});

test.each([
  ['behind a note', 'Total 0 is %%$2x$%%', [], 'Total 0 is %%$2x$%%10 units'],
  [
    'behind a note one has just written',
    'Total 0 is %%now b%%',
    ['{Backspace}', '$2x$', '{End}'],
    'Total 0 is %%now $2x$%%10 units',
  ],
  ['behind a link', 'See [Room $2x$](./Guide.md)', [], 'See [Room $2x$](./Guide.md)10 units'],
  [
    'in a note that one still writes in',
    'Total %%$5-$ b%%',
    ['{Backspace}', '{Backspace}'],
    'Total %%$5-$10 units%%',
  ],
  [
    'in the first line of a note that one still writes in',
    'Total %%$5-$ b Later%%',
    [
      '{ArrowLeft}'.repeat('Later'.length),
      '{Shift>}{Enter}{/Shift}{ArrowLeft}',
      '{Backspace}'.repeat(' b '.length),
    ],
    'Total %%$5-$10 units%%\\\n%%Later%%',
  ],
  [
    'in a link whose last sign one took out',
    'See [Tickets $5-$?](https://a.example)',
    ['{Backspace}'],
    'See [Tickets $5-$10](https://a.example) units',
  ],
])('a number typed right behind a formula stands %s', async (_where, source, keys, becomes) => {
  const { editor } = openPage(source);
  for (const key of keys) await (key.startsWith('{') ? userEvent.keyboard(key) : type(key));

  await type('10 units');

  expect(saved(editor)).toBe(`${becomes}\n`);
  const holdsFormula = JSON.stringify(editor.getJSON()).includes('mathInline');
  expect(holdsFormula).toBe(becomes.includes('$2x$'));
});

test('a dollar sign that the file marks as a sign opens no formula', async () => {
  const { editor } = openPage('Term $\\$x');

  await type('$$');

  expect(JSON.stringify(editor.getJSON())).not.toContain('mathInline');
});

test('words typed right behind a saved formula leave it as it is', async () => {
  const { editor } = openPage('Rule $A:$');
  await userEvent.keyboard('{End}Let x');
  expect(shown(editor)).toEqual(['Rule ', formula('A:', '$'), 'Let x']);
});

test.each(['(*draft later)', '*draft later'])(
  'a closing star typed over marked words of %s takes their place',
  async (typed) => {
    const { editor } = openPage();
    await type(typed);
    const end = editor.state.doc.content.size - (typed.endsWith(')') ? 2 : 1);
    editor.commands.setTextSelection({ from: end - ' later'.length, to: end });
    await type('*');
    expect(formatted(editor)).toContainEqual(['draft', ['emphasis']]);
    expect(editor.state.doc.textContent).toBe(typed.replace('*draft later', 'draft'));
  },
);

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
