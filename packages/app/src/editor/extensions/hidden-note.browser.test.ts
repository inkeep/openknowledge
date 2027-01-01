import type { Editor } from '@tiptap/core';
import { CellSelection } from '@tiptap/pm/tables';
import { describe, expect, test } from 'vitest';
import { page as browserPage, cdp, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from '../clipboard/clipboard-editor.test-helper';
import { OK_INTERNAL_CLIPBOARD_MIME } from '../clipboard/comment-scrub';
import { textPosition } from '../editor-rig.test-helper';

const PAGE = 'Price. %%ask Ana about it%% end.';

type Formats = Readonly<Record<string, string>>;

function clipboardWith(formats: Formats): DataTransfer {
  const clipboard = new DataTransfer();
  for (const [type, value] of Object.entries(formats)) clipboard.setData(type, value);
  return clipboard;
}

function select(editor: Editor, first: string, last = first): void {
  const from = textPosition(editor, first);
  editor.commands.setTextSelection({ from, to: textPosition(editor, last) + last.length });
}

async function copiedFrom(page: string, first: string, last?: string): Promise<DataTransfer> {
  const editor = await mountClipboardEditor(page);
  select(editor, first, last);
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', clipboard);
  return clipboard;
}

const saved = (editor: Editor) => markdown.serialize(editor.getJSON()).trimEnd();

async function pastedAt(word: string, clipboard: DataTransfer, page = PAGE): Promise<string> {
  const editor = await mountClipboardEditor(page);
  editor.commands.setTextSelection(textPosition(editor, word));
  dispatchClipboardEvent(editor, 'paste', clipboard);
  return saved(editor);
}

async function pastedOver(
  [first, last]: readonly [string, string],
  clipboard: DataTransfer,
  page = PAGE,
): Promise<string> {
  const editor = await mountClipboardEditor(page);
  select(editor, first, last);
  dispatchClipboardEvent(editor, 'paste', clipboard);
  return saved(editor);
}

const BOLD: Formats = { 'text/html': '<b>new</b>', 'text/plain': 'new' };
const PLAIN: Formats = { 'text/plain': 'new' };
const LIST: Formats = {
  'text/html': '<ul><li>one</li><li>two</li></ul>',
  'text/plain': 'one\ntwo',
};
const TWO_PARAGRAPHS: Formats = {
  'text/html': '<p>one <b>1</b></p><p>two</p>',
  'text/plain': 'one 1\n\ntwo',
};
const MESSAGE: Formats = {
  'text/html': '<div style="white-space:pre-wrap">one <b>1</b>\n\ntwo</div>',
  'text/plain': 'one 1\n\ntwo',
};

describe('what is pasted into a hidden note stays hidden', () => {
  test.each<[string, Formats, string]>([
    ['bold words', BOLD, '**new**'],
    [
      'a link',
      { 'text/html': 'see <a href="https://a.test/x">this</a> ', 'text/plain': 'see this ' },
      'see [this](https://a.test/x) ',
    ],
    ['a single web address', { 'text/plain': 'https://a.test/x' }, '<https://a.test/x>'],
    ['plain text that reads as Markdown', { 'text/plain': '**new** words' }, '**new** words'],
    [
      'words with a note of their own from another page',
      { [OK_INTERNAL_CLIPBOARD_MIME]: 'a %%b%% c\n', 'text/plain': 'a  c\n' },
      'a b c',
    ],
    ['a list, as its text', LIST, 'one two'],
    [
      'a table, as its text',
      {
        'text/html': '<table><tr><th>h</th></tr><tr><td>c</td></tr></table>',
        'text/plain': 'h\nc',
      },
      'h c',
    ],
    [
      'code from VS Code, as its text',
      { 'vscode-editor-data': '{"mode":"python"}', 'text/plain': 'x = 1' },
      'x = 1',
    ],
    [
      'a picture copied in OpenKnowledge, as its link',
      { 'text/plain': '![pic](./a.png)\n', 'text/html': '<p data-pm-slice="0 0 []">pic</p>' },
      '[pic](./a.png)',
    ],
    ['a heading in Markdown, as its words', { 'text/plain': '## A *new* plan' }, 'A *new* plan'],
    [
      'a picture from a web page that gives no plain text, as its link',
      { 'text/html': '<img src="/a.png" alt="pic">' },
      '[pic](/a.png)',
    ],
    [
      'a list with pictures, as its text and their links',
      {
        'text/html':
          '<ul><li>one <img src="/a.png" alt="pic"><img src="/b.png"></li><li>two</li></ul>',
        'text/plain': 'one\ntwo',
      },
      'one [pic](/a.png) [b.png](/b.png) two',
    ],
    [
      'a list with a picture that is only its data, as a link that names the kind',
      {
        'text/html': '<ul><li>one</li><li><img src="data:image/png;base64,iVBORw0KGgo="></li></ul>',
      },
      'one [data:image/png](data:image/png;base64,iVBORw0KGgo=)',
    ],
    [
      'a list with a picture written by reference, as its text and the address',
      { 'text/plain': '- ![logo][ref]\n\n[ref]: https://a.test/logo.png' },
      'logo [ref](https://a.test/logo.png)',
    ],
    [
      'components, as their titles and text',
      {
        [OK_INTERNAL_CLIPBOARD_MIME]: [
          '<Accordion title="Salary bands" description="2027">\n\none\n\n</Accordion>',
          '<Tabs>\n<Tab label="Team A">\n\ntwo\n\n</Tab>\n</Tabs>',
        ].join('\n\n'),
      },
      'Salary bands 2027 one Team A two',
    ],
    [
      'one component, as its title and text',
      { [OK_INTERNAL_CLIPBOARD_MIME]: '<Accordion title="Salary bands">\n\none\n\n</Accordion>' },
      'Salary bands one',
    ],
    [
      'a picture whose alternative text has no value, as its link',
      { 'text/plain': '<img src="./a.png" alt title />' },
      '[a.png](./a.png)',
    ],
    [
      'table cells from another ProseMirror editor, as their text',
      {
        'text/html':
          '<table data-pm-slice="2 2 -2 []"><tr><td><p>h</p></td><td><p>c</p></td></tr></table>',
        'text/plain': 'h c',
      },
      'h c',
    ],
    [
      'a list with a formula, a page link and a mention in Markdown, as its text',
      { 'text/plain': '- $x+1$ [[Plan]]\n- <@usr_abcdef123456>' },
      'x+1 Plan <@usr_abcdef123456>',
    ],
    ['an arrow', { 'text/plain': 'a --> b' }, 'a --> b'],
    [
      'code between paragraphs from a web page that gives no plain text, as its text',
      { 'text/html': '<p>one</p><pre><code>two</code></pre><p>three</p>' },
      'one two three',
    ],
    [
      'code between paragraphs from another ProseMirror editor, as its text',
      {
        'text/html': '<p data-pm-slice="1 1 []">one</p><pre><code>two</code></pre><p>three</p>',
        'text/plain': 'one\ntwo\nthree',
      },
      'one two three',
    ],
  ])('%s', async (_what, formats, hidden) => {
    expect(await pastedAt('about', clipboardWith(formats))).toBe(
      `Price. %%ask Ana ${hidden}about it%% end.`,
    );
  });

  test.each(['', '\t'])(
    'empty cells from a web table with plain text %j leave the row alone',
    async (plain) => {
      const row = '| A | B |\n| - | - |\n| Price %%ask Ana%% | two |';
      const clipboard = clipboardWith({
        'text/html': '<table><tr><td></td><td></td></tr></table>',
        'text/plain': plain,
      });
      expect(await pastedAt('Ana', clipboard, row)).toBe(row);
    },
  );

  test.each([
    ['two paragraphs', TWO_PARAGRAPHS],
    ['a message with a blank line', MESSAGE],
  ])('%s in a list item, in lines of their own', async (_what, formats) => {
    const item = '- a\n- %%ask Ana about it%%\n- b';
    expect(await pastedAt('about', clipboardWith(formats), item)).toBe(
      '- a\n- %%ask Ana one **1**%%\n\n  %%twoabout it%%\n- b',
    );
  });

  test('two paragraphs, in lines of their own', async () => {
    expect(await pastedAt('about', clipboardWith(TWO_PARAGRAPHS))).toBe(
      'Price. %%ask Ana one **1**%%\n\n%%twoabout it%% end.',
    );
  });

  test.each<[string, Formats, string]>([
    ['code', { 'text/html': '<code>new</code>', 'text/plain': 'new' }, '`new`'],
    ['a formula', { [OK_INTERNAL_CLIPBOARD_MIME]: '$x+1$\n', 'text/plain': '$x+1$' }, '$x+1$'],
    ['a page link', { 'text/plain': '[[Plan]]' }, '[[Plan]]'],
  ])('%s that is then all of a note in a sentence', async (_what, formats, hidden) => {
    for (const note of ['%%@%%', '<!-- @ -->']) {
      const page = `Price. ${note.replace('@', 'secret')} end.`;
      expect(await pastedOver(['secret', 'secret'], clipboardWith(formats), page)).toBe(
        `Price. ${note.replace('@', hidden)} end.`,
      );
    }
  });

  test.each([
    ['50%', '<!-- ask Ana about 50% -->'],
    ['half %% done', '<!-- ask Ana about half %% done -->'],
    ['a %%b%% c', '<!-- ask Ana about a %%b%% c -->'],
    ['a %%b%% c --> d', '<!-- ask Ana about a %%b%% c -\\-> d -->'],
  ])('%s at the end of a note, in the form that can hold it', async (text, note) => {
    const pasted = await pastedOver(['it', 'it'], clipboardWith({ 'text/plain': text }));

    expect(pasted).toBe(`Price. ${note} end.`);
    expect(markdown.serialize(markdown.parse(pasted)).trimEnd()).toBe(pasted);
  });

  test('code right behind a link whose name is code', async () => {
    const code = clipboardWith({ 'text/html': '<code>new</code>', 'text/plain': 'new' });
    const line = 'Price. %%see [`a`](https://a.test/x) about it%% end.';
    expect(await pastedAt(' about', code, line)).toBe(line.replace(' about', '`new` about'));
  });

  test('bold words in the first of two notes on a line, and both stay notes', async () => {
    const line = 'Price. %%ask Ana about it%% rises %%soon%% end.';
    expect(await pastedAt('about', clipboardWith(BOLD), line)).toBe(
      'Price. %%ask Ana **new**about it%% rises %%soon%% end.',
    );
  });

  test.each<[string, Formats, string, string]>([
    [
      'code with an empty line',
      { 'text/html': '<pre><code>a = 1\n\nb = 2</code></pre>', 'text/plain': 'a = 1\n\nb = 2' },
      'ask Ana about it',
      'ask Anaa = 1  b = 2 about it',
    ],
    [
      'a diagram with arrows',
      { 'text/plain': '```mermaid\nA-->B\n```' },
      'ask Ana about it',
      'ask AnaA-\\->B about it',
    ],
    [
      'an arrow in plain text',
      { 'text/plain': 'a --> b' },
      'ask Ana about it',
      'ask Anaa -\\-> b about it',
    ],
    [
      'a line pasted at the end of a line of the note',
      { 'text/plain': 'new\n' },
      'ask Ana\nabout it',
      'ask Ananew  about it',
    ],
  ])('%s, without breaking an HTML note', async (_what, formats, before, after) => {
    const editor = await mountClipboardEditor(`Price. <!-- ${before} --> end.`);
    editor.commands.setTextSelection(textPosition(editor, 'Ana') + 'Ana'.length);

    dispatchClipboardEvent(editor, 'paste', clipboardWith(formats));

    expect(saved(editor)).toBe(`Price. <!-- ${after} --> end.`);
  });

  test.each<[string, readonly [string, string], Formats, string]>([
    ['the last word of the note', ['it', 'it'], BOLD, 'Price. %%ask Ana about **new**%% end.'],
    [
      'the last word of the note, by plain text',
      ['it', 'it'],
      PLAIN,
      'Price. %%ask Ana about new%% end.',
    ],
    ['words on both sides of its end', ['about', 'end'], BOLD, 'Price. %%ask Ana %%**new**.'],
  ])('over %s', async (_what, words, formats, page) => {
    expect(await pastedOver(words, clipboardWith(formats))).toBe(page);
  });

  test('a whole page with code and a picture copied with Select all, as its text', async () => {
    const notes = Array.from({ length: 12 }, (_, at) => `Note ${at + 1}.`);
    const page = [...notes, '```js\nlet x = 1;\n```', '![[plan.png]]'].join('\n\n');
    const source = await mountClipboardEditor(page);
    source.commands.selectAll();
    const clipboard = new DataTransfer();
    dispatchClipboardEvent(source, 'copy', clipboard);

    const [note, visible] = (await pastedAt('about', clipboard)).split('about it%%');

    expect(note).toBe(`Price. %%ask Ana ${notes.join(' ')} let x = 1; [plan.png](plan.png)`);
    expect(visible).toBe(' end.');
  });

  test.each<[string, string, [string, string?], string]>([
    ['code', 'a\n\n```js\nlet x = 1;\n```', ['let x = 1;'], '%%let x = 1;%%'],
    ['a heading', 'a\n\n## A **new** plan', ['A ', ' plan'], '%%A **new** plan%%'],
    ['a quote', 'a\n\n> A **new** plan', ['A ', ' plan'], '%%A **new** plan%%'],
    ['two paragraphs', 'one\n\ntwo', ['one', 'two'], '%%one%%\n\n%%two%%'],
    ['a list', '- one\n- two', ['one', 'two'], '%%one two%%'],
  ])('%s copied on a page, over all the words of a note', async (_what, page, words, hidden) => {
    const clipboard = await copiedFrom(page, ...words);

    expect(await pastedOver(['secret', 'secret'], clipboard, '%%secret%%')).toBe(hidden);
  });
});

test.each([
  ['%%note%%', '%%', '%%'],
  ['<!-- note -->', '<!-- ', ' -->'],
])('what goes into %s at a line break in it stays hidden', async (_form, open, close) => {
  const page = (...lines: string[]) =>
    `Price. ${lines.map((line) => open + line + close).join('\\\n')} end.`;
  const first = await mountClipboardEditor(page('Ana:about it'));
  first.view.focus();
  first.commands.setTextSelection(textPosition(first, 'about'));
  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
  const broken = saved(first);

  const reopened = await mountClipboardEditor(broken);
  reopened.view.focus();
  reopened.commands.setTextSelection(textPosition(reopened, 'about'));
  await userEvent.keyboard('why ');
  reopened.commands.setTextSelection(textPosition(reopened, 'Ana:') + 'Ana:'.length);
  await userEvent.keyboard(' now ');
  dispatchClipboardEvent(reopened, 'paste', clipboardWith(BOLD));

  expect(broken).toBe(page('Ana:', 'about it'));
  expect(saved(reopened)).toBe(page('Ana: now **new**', 'why about it'));
});

test.each<[string, string, (editor: Editor) => void, Formats, string]>([
  [
    'over the break',
    'Price. %%ask Ana%%\\\n%%about it%% end.',
    (editor) => {
      const from = textPosition(editor, 'Ana') + 'Ana'.length;
      editor.commands.setTextSelection({ from, to: from + 1 });
    },
    BOLD,
    'Price. %%ask Ana**new**about it%% end.',
  ],
  [
    'over words on both sides of the break',
    'Price. %%ask Ana%%\\\n%%about it%% end.',
    (editor) => select(editor, 'Ana', 'about'),
    BOLD,
    'Price. %%ask **new** it%% end.',
  ],
  [
    'over words on both sides of a break, in two forms',
    'Raise. <!-- to 50% -->\\\n%%from May%% end.',
    (editor) => select(editor, 'to', 'from'),
    BOLD,
    'Raise. %%**new** May%% end.',
  ],
  [
    'over the end of the first half and all of the second, in two forms',
    'Raise. <!-- to 50% -->\\\n%%from May%% end.',
    (editor) => {
      const to = textPosition(editor, 'May') + 'May'.length;
      editor.commands.setTextSelection({ from: textPosition(editor, '50%'), to });
    },
    BOLD,
    'Raise. <!-- to **new** --> end.',
  ],
  [
    'between halves saved in two forms',
    'Raise. <!-- to 50% -->\\\n%%from May%% end.',
    (editor) => editor.commands.setTextSelection(textPosition(editor, 'from')),
    BOLD,
    'Raise. <!-- to 50% -->\\\n%%**new**from May%% end.',
  ],
  [
    'right behind a note inside the note',
    'Price. %%ask <!-- Ana --> about it%% end.',
    (editor) => editor.commands.setTextSelection(textPosition(editor, 'Ana') + 'Ana'.length),
    BOLD,
    'Price. %%ask <!-- Ana -->**new** about it%% end.',
  ],
  [
    'over the end of a note, from inside another one in it,',
    'Price. %%ask <!-- Ana --> about it%% end.',
    (editor) => {
      const to = textPosition(editor, 'about it') + 'about it'.length;
      editor.commands.setTextSelection({ from: textPosition(editor, 'Ana') + 1, to });
    },
    BOLD,
    'Price. %%ask <!-- A -->**new**%% end.',
  ],
  [
    'over a whole note behind another one',
    'Price. <!-- old -->%%ask <!-- Ana --> about it%% end.',
    (editor) => {
      const to = textPosition(editor, 'about it') + 'about it'.length;
      editor.commands.setTextSelection({ from: textPosition(editor, 'ask'), to });
    },
    BOLD,
    'Price. <!-- old -->**%%new%%** end.',
  ],
  [
    'before a break inside the note',
    'x <!-- note<br /> --> y',
    (editor) => editor.commands.setTextSelection(textPosition(editor, 'note') + 'note'.length),
    BOLD,
    'x <!-- note**new**<br /> --> y',
  ],
  [
    'as a link over two lines',
    'Price. %%ask Ana about it%% end.',
    (editor) => editor.commands.setTextSelection(textPosition(editor, 'about')),
    { 'text/html': '<a href="https://a.test/x">one<br>two</a>', 'text/plain': 'one\ntwo' },
    'Price. %%ask Ana [one](https://a.test/x)%%\\\n%%[two](https://a.test/x)about it%% end.',
  ],
])('what is pasted %s stays hidden', async (_where, page, place, formats, pasted) => {
  const editor = await mountClipboardEditor(page);
  place(editor);
  dispatchClipboardEvent(editor, 'paste', clipboardWith(formats));
  expect(saved(editor)).toBe(pasted);
});

test('a cell copied in a hidden table takes the place of the cell it is pasted into', async () => {
  const table = (first: string) => `%%\n\n| Name | Pay |\n| - | - |\n| ${first} | new |\n\n%%`;
  const editor = await mountClipboardEditor(table('old'));
  const { doc, tr } = editor.state;
  const cell = doc.resolve(textPosition(editor, 'new')).before(-1);
  editor.view.dispatch(tr.setSelection(CellSelection.create(doc, cell, cell)));
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', clipboard);

  editor.commands.setTextSelection(textPosition(editor, 'old') + 1);
  dispatchClipboardEvent(editor, 'paste', clipboard);

  expect(saved(editor)).toBe(table('new'));
});

describe('a menu for typed text', () => {
  const isMenuOpen = ({ state }: Editor) =>
    state.plugins.some((plugin) => plugin.getState(state)?.active === true);

  test.each(['/docs', '@ana'])(
    'stays closed when what is pasted into a hidden note ends in %s',
    async (end) => {
      for (const html of [`<b>see</b> ${end}`, `<ul><li>see</li><li>also ${end}</li></ul>`]) {
        const editor = await mountClipboardEditor(PAGE);
        editor.commands.setTextSelection(textPosition(editor, 'about'));
        dispatchClipboardEvent(editor, 'paste', clipboardWith({ 'text/html': html }));

        expect(editor.state.doc.textContent).toContain(end);
        expect(isMenuOpen(editor)).toBe(false);
      }
    },
  );

  test('opens when the same is typed there', async () => {
    const editor = await mountClipboardEditor(PAGE);
    editor.view.focus();
    editor.commands.setTextSelection(textPosition(editor, 'about'));
    await userEvent.keyboard('/docs');

    expect(isMenuOpen(editor)).toBe(true);
  });
});

describe('what is pasted beside a hidden note stays visible', () => {
  test.each([
    ['before', 'ask', 'Price. **new**%%ask Ana about it%% end.'],
    ['behind', ' end', 'Price. %%ask Ana about it%%**new** end.'],
  ])('right %s it', async (_where, word, page) => {
    expect(await pastedAt(word, clipboardWith(BOLD))).toBe(page);
  });

  test.each([
    ['before', 'Price.\\\n%%ask Ana%% end.', 'ask', 'Price.\\\n**new**%%ask Ana%% end.'],
    ['behind', 'Price. %%ask Ana%%\\\nend.', 'end', 'Price. %%ask Ana%%\\\n**new**end.'],
  ])('at a line break right %s it', async (_where, page, word, pasted) => {
    expect(await pastedAt(word, clipboardWith(BOLD), page)).toBe(pasted);
  });

  test('a list pasted behind a note that is a whole list item', async () => {
    const editor = await mountClipboardEditor('- %%secret%%');
    editor.commands.setTextSelection(textPosition(editor, 'secret') + 'secret'.length);
    dispatchClipboardEvent(editor, 'paste', clipboardWith(LIST));
    expect(saved(editor)).toBe('- %%secret%%\n- one\n- two');
  });

  test.each([
    ['bold words', BOLD, '**new**'],
    ['plain text', PLAIN, 'new'],
  ])('%s over a whole line with visible words between two notes', async (_what, formats, page) => {
    const line = '%%draft%% Prices rise. %%ask Ana%%';
    expect(await pastedOver(['draft', 'ask Ana'], clipboardWith(formats), line)).toBe(page);
  });
});

describe('words that replace visible text between two hidden notes stay visible', () => {
  test.each<[string, (editor: Editor) => void | Promise<void>, string, string]>([
    ['typing', () => userEvent.keyboard('new'), 'new', 'x %%one%%new%%two%% y'],
    [
      'pasting',
      (editor) => dispatchClipboardEvent(editor, 'paste', clipboardWith(PLAIN)),
      'new',
      'x %%one%%new%%two%% y',
    ],
    [
      'pasting bold words',
      (editor) => dispatchClipboardEvent(editor, 'paste', clipboardWith(BOLD)),
      '**new**',
      'x %%one%%\n\n**new**\n\n%%two%% y',
    ],
  ])('by %s', async (_how, replace, words, overLines) => {
    const written: string[] = [];
    for (const between of [' Prices ', ' ', '\n\nPrices\n\n']) {
      const editor = await mountClipboardEditor(`x %%one%%${between}%%two%% y`);
      const from = textPosition(editor, 'one') + 'one'.length;
      editor.view.focus();
      editor.commands.setTextSelection({ from, to: textPosition(editor, 'two') });
      await replace(editor);
      written.push(saved(editor));
    }
    const line = `x %%one%%${words}%%two%% y`;
    expect(written).toEqual([line, line, overLines]);
  });
});

describe('what one changes at either end of a hidden note stays in it', () => {
  const NOTES = [
    ['%%', (words: string) => `%%${words}%%`],
    ['<!-- -->', (words: string) => `<!-- ${words} -->`],
  ] as const;
  const PLACES = [
    ['in a line', (note: string) => `near ${note} far`],
    ['at the end of a line', (note: string) => `near ${note}`],
    ['in a heading', (note: string) => `## near ${note} far`],
    ['in a list item', (note: string) => `- near ${note} far`],
    ['in a table cell', (note: string) => `| near ${note} far |\n| --- |`],
  ] as const;
  const EVERYWHERE = NOTES.flatMap(([form, note]) =>
    PLACES.map(([place, page]) => ({ form, place, page: (words: string) => page(note(words)) })),
  );
  const mounted = async (page: string) => {
    const editor = await mountClipboardEditor(page);
    editor.view.focus();
    return editor;
  };
  const putCaretBehind = (editor: Editor, words: string) =>
    editor.commands.setTextSelection(textPosition(editor, words) + words.length);

  test.each(EVERYWHERE)('a word typed over its last one, $form $place', async ({ page }) => {
    const editor = await mounted(page('ask Bob'));
    select(editor, 'Bob');

    await userEvent.keyboard('Eve too');

    expect(saved(editor)).toBe(page('ask Eve too'));
  });

  test.each(EVERYWHERE)('letters taken back and typed anew, $form $place', async ({ page }) => {
    const editor = await mounted(page('ask Bob'));
    putCaretBehind(editor, 'ask Bob');

    await userEvent.keyboard('{Backspace}{Backspace}ill now');

    expect(saved(editor)).toBe(page('ask Bill now'));
  });

  test.each(EVERYWHERE)(
    'a word typed once its first one is marked and deleted, $form $place',
    async ({ page }) => {
      const editor = await mounted(page('ask Bob'));
      select(editor, 'ask');

      await userEvent.keyboard('{Backspace}tell');

      expect(saved(editor)).toBe(page('tell Bob'));
    },
  );

  test.each([
    [
      'words in front of it that are taken back with that one',
      'near %%ask Bob%% far',
      '{Backspace>6/}near ',
      'near %% Bob%% far',
    ],
    [
      'the words up to the next note once all of its own are gone',
      'near %%ask%% %%Bob%% far',
      '{Backspace}{Delete}tell ',
      'near tell %%Bob%% far',
    ],
    [
      'words in place of all of it and the words up to the next note',
      'near %%ask%% so %%Bob%% far',
      `{Shift>}{ArrowRight>${' so '.length}/}{/Shift}{Backspace}tell `,
      'near tell %%Bob%% far',
    ],
    [
      'words in place of all of it and the end of its line',
      'near %%ask%%\n\n%%Bob%% far',
      '{Shift>}{ArrowRight}{/Shift}{Backspace}tell ',
      'near tell %%Bob%% far',
    ],
  ])('but not %s', async (_what, page, keys, becomes) => {
    const editor = await mounted(page);
    select(editor, 'ask');

    await userEvent.keyboard(keys);

    expect(saved(editor)).toBe(becomes);
  });

  test('nor what is typed in another line when its first word goes', async () => {
    const editor = await mounted('near %%ask Bob%% far\n\nbelow');
    putCaretBehind(editor, 'below');
    const ask = textPosition(editor, 'ask');

    editor.view.dispatch(editor.state.tr.delete(ask, ask + 'ask'.length));
    await userEvent.keyboard(' too');

    expect(saved(editor)).toBe('near %% Bob%% far\n\nbelow too');
  });

  test('a word typed in place of a bold one in its middle, as plain as those around it', async () => {
    const editor = await mounted('near %%ask **Bob** now%% far');
    select(editor, 'Bob');

    await userEvent.keyboard('{Backspace}Eve');

    expect(saved(editor)).toBe('near %%ask Eve now%% far');
  });

  test.each(EVERYWHERE)(
    'its first letters deleted and typed anew, $form $place',
    async ({ page }) => {
      const editor = await mounted(page('Bob asks'));
      editor.commands.setTextSelection(textPosition(editor, 'Bob'));

      await userEvent.keyboard('{Delete}{Delete}Ro');

      expect(saved(editor)).toBe(page('Rob asks'));
    },
  );

  test.each([
    ['ends', 'near %%ask [Bob](https://example.com)%% far'],
    ['is all of', 'near %%[Bob](https://example.com)%% far'],
  ])('a new label typed over a link that %s it', async (_where, page) => {
    const editor = await mounted(page);
    select(editor, 'Bob');

    await userEvent.keyboard('Eve');

    expect(saved(editor)).toBe(page.replace('Bob', 'Eve'));
  });

  async function compose(...candidates: string[]): Promise<void> {
    for (const text of candidates) {
      const caret = { selectionStart: text.length, selectionEnd: text.length };
      await cdp().send('Input.imeSetComposition', { text, ...caret });
    }
    await cdp().send('Input.insertText', { text: candidates.at(-1) ?? '' });
  }

  test.each<[string, (editor: Editor) => unknown]>([
    ['over its last word', (editor) => select(editor, 'Bob')],
    [
      'in place of letters taken back',
      (editor) => {
        putCaretBehind(editor, 'ask Bob');
        return userEvent.keyboard('{Backspace}{Backspace}{Backspace}');
      },
    ],
  ])('words composed %s, and what is typed on', async (_where, begin) => {
    const editor = await mounted('near %%ask Bob%% far');
    await begin(editor);

    await compose('ｅ', 'え', '江部');
    await compose('さん');
    await userEvent.keyboard(' now');

    expect(saved(editor)).toBe('near %%ask 江部さん now%% far');
  });

  test('a word pasted where letters were taken back', async () => {
    const editor = await mounted('near %%ask Bob%% far');
    putCaretBehind(editor, 'ask Bob');
    await userEvent.keyboard('{Backspace}');

    dispatchClipboardEvent(editor, 'paste', clipboardWith(BOLD));

    expect(saved(editor)).toBe('near %%ask Bo**new**%% far');
  });

  test('a menu opened there offers no blocks, as inside the note', async () => {
    const editor = await mounted('near %%ask Bob%% far');
    putCaretBehind(editor, 'ask Bob');

    await userEvent.keyboard('{Backspace}{Backspace}{Backspace} /table');

    await expect.element(browserPage.getByText('No results')).toBeVisible();
    expect(saved(editor)).toBe('near %%ask  /table%% far');
  });

  test.each([
    ['in the middle of it', 'near %%ask |Bob%% far', 'near %%ask %%\n\n%%xyBob%% far'],
    [
      'in the middle of one in an item',
      '- near %%ask |Bob%% far',
      '- near %%ask %%\n- %%xyBob%% far',
    ],
  ])('what is typed after Enter %s', async (_where, page, becomes) => {
    const editor = await mounted(page.replace('|', ''));
    putCaretBehind(editor, 'ask ');

    await userEvent.keyboard('{Enter}xy');

    expect(saved(editor)).toBe(becomes);
  });

  test('what is typed after Enter over words in its middle', async () => {
    const editor = await mounted('near %%ask Bob now%% far');
    select(editor, 'Bob');

    await userEvent.keyboard('{Enter}xy');

    expect(saved(editor)).toBe('near %%ask %%\n\n%%xy now%% far');
  });

  test.each(['ArrowRight', 'End'])(
    'but not what is typed after %s at the end of the page',
    async (key) => {
      const editor = await mounted('near %%ask Bob%%');
      putCaretBehind(editor, 'ask Bob');

      await userEvent.keyboard(`{Backspace}n{${key}}soon`);

      expect(saved(editor)).toBe('near %%ask Bon%%soon');
    },
  );

  test('but not what comes into another line while one composes', async () => {
    const editor = await mounted('near %%ask Bob%%\n\nbelow');
    select(editor, 'Bob');
    await cdp().send('Input.imeSetComposition', { text: 'え', selectionStart: 1, selectionEnd: 1 });

    editor.view.dispatch(editor.state.tr.insertText('right ', textPosition(editor, 'below')));
    await cdp().send('Input.insertText', { text: 'え' });

    expect(saved(editor)).toBe('near %%ask え%%\n\nright below');
  });

  test.each([
    ['the cursor has left', '{ArrowLeft}{ArrowRight}', 'near %%ask Bon%%soon far'],
    ['Enter', '{Enter}', 'near %%ask Bon%%\n\nsoon far'],
    [
      'Enter over its last word',
      '{Shift>}{ArrowLeft}{/Shift}{Enter}',
      'near %%ask Bo%%\n\nsoon far',
    ],
    ['a line break', '{Shift>}{Enter}{/Shift}', 'near %%ask Bon%%\\\nsoon far'],
  ])('but not what is typed after %s', async (_what, keys, page) => {
    const editor = await mounted('near %%ask Bob%% far');
    putCaretBehind(editor, 'ask Bob');

    await userEvent.keyboard(`{Backspace}n${keys}soon`);

    expect(saved(editor)).toBe(page);
  });

  describe('on a page one shares', () => {
    const shared = async (source: string) => {
      const doc = new Y.Doc();
      const editor = await mountClipboardEditor(source, null, { shared: doc });
      editor.view.focus();
      putCaretBehind(editor, 'ask Bob');
      await userEvent.keyboard('{Backspace}');
      const somebodyElse = (change: (page: Y.XmlFragment) => void) => {
        const theirs = new Y.Doc();
        Y.applyUpdate(theirs, Y.encodeStateAsUpdate(doc));
        change(theirs.getXmlFragment('default'));
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(theirs, Y.encodeStateVector(doc)));
      };
      return { editor, somebodyElse };
    };

    test('one goes on in the note, in the format just chosen, after somebody else writes', async () => {
      const { editor, somebodyElse } = await shared('near %%ask Bob%% far\n\nbelow');
      editor.commands.toggleBold();

      somebodyElse((page) => {
        const line = page.get(1) as Y.XmlElement;
        (line.get(0) as Y.XmlText).insert(0, 'well ');
      });
      await userEvent.keyboard('now');

      expect(saved(editor)).toBe('near %%ask Bo**now**%% far\n\nwell below');
    });

    test('but not when somebody else has deleted the note', async () => {
      const { editor, somebodyElse } = await shared('near %%ask Bob%%\n\nbelow');

      somebodyElse((page) => page.delete(0, 1));
      await userEvent.keyboard('now');

      expect(editor.getText()).toContain('now');
      expect(saved(editor)).not.toContain('%%');
    });

    test('nor after an Undo', async () => {
      const { editor } = await shared('near %%ask Bob%% far');

      editor.commands.undo();
      await userEvent.keyboard('now');

      expect(saved(editor)).toBe('near %%ask Bob%%now far');
    });
  });
});
