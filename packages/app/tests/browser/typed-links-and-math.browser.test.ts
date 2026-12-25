import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { describe, expect, onTestFinished, test } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from '../../src/editor/clipboard/clipboard-editor.test-helper';
import { insertLocal, textPosition } from '../../src/editor/editor-rig.test-helper';
import { sharedExtensions } from '../../src/editor/extensions/shared';

type Shown =
  | string
  | { readonly text: string; readonly href: string; readonly linkStyle: 'gfm-autolink' | 'inline' }
  | { readonly formula: string; readonly sourceDelimiter: '$' | '$$' };

const address = (text: string): Shown => ({ text, href: text, linkStyle: 'gfm-autolink' });
const link = (text: string, href: string): Shown => ({ text, href, linkStyle: 'inline' });
const formula = (source: string, sourceDelimiter: '$' | '$$'): Shown => ({
  formula: source,
  sourceDelimiter,
});

function shown(editor: Editor): Shown[] {
  const pieces: Shown[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'mathInline') {
      pieces.push({ formula: node.attrs.formula, sourceDelimiter: node.attrs.sourceDelimiter });
    } else if (node.isText) {
      const text = node.text ?? '';
      const mark = node.marks.find(({ type }) => type.name === 'link');
      pieces.push(mark ? { text, href: mark.attrs.href, linkStyle: mark.attrs.linkStyle } : text);
    } else if (node.isInline) pieces.push(`<${node.type.name}>`);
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
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, Collaboration.configure({ document: page })],
  });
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
    ['a Markdown link to nowhere', '[x]()', ['[x]()']],
    ['a Markdown link to a script', '[x](javascript:alert)', ['[x](javascript:alert)']],
    ['a formula in double dollars', '$$x+y$$', [formula('x+y', '$$')]],
    ['a formula in single dollars', 'sum: $a+b$', ['sum: ', formula('a+b', '$')]],
    ['two prices', 'between $5 and $10', ['between $5 and $10']],
    ['a dollar right after a word', 'foo$x$', ['foo$x$']],
    ['dollars around spaced text', '$ x $', ['$ x $']],
  ])('%s: %s', async (_what, typed, shows) => {
    const { editor } = openPage();

    await type(typed);

    expect(shown(editor)).toEqual(shows);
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

    expect(shown(editor)).toEqual(['<wikiLink>', ' ', address('https://example.com'), ' ']);
  });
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
  test('everything in a code block', async () => {
    const editor = await mountClipboardEditor('```\nx\n```');
    putCaretAtEnd(editor);
    expect(editor.state.selection.$from.parent.type.name).toBe('codeBlock');

    await type(' https://example.com [a](https://b.com) $$a+b$$ ');

    expect(shown(editor)).toEqual(['x https://example.com [a](https://b.com) $$a+b$$ ']);
  });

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

describe('pasting at the caret, with typed addresses becoming links', () => {
  test.each<[string, string, Shown[]]>([
    ['an address becomes one link', 'https://example.com', [address('https://example.com')]],
    [
      'prose ending in an address and a space stays as copied',
      'see https://example.com ',
      ['see https://example.com '],
    ],
  ])('%s', async (_what, pasted, shows) => {
    const editor = await mountClipboardEditor('');
    putCaretAtEnd(editor);
    const clipboard = new DataTransfer();
    clipboard.setData('text/plain', pasted);

    dispatchClipboardEvent(editor, 'paste', clipboard);
    await userEvent.keyboard('{ArrowLeft}');

    expect(shown(editor)).toEqual(shows);
  });
});

describe.each<[string, Shown[]]>([
  ['https://example.com ', [address('https://example.com'), ' ']],
  ['[docs](https://example.com)', [link('docs', 'https://example.com')]],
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
