import { EditorView as SourceView } from '@codemirror/view';
import type { Editor } from '@tiptap/react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { textPosition } from '../editor-rig.test-helper';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from './clipboard-editor.test-helper';
import { createSourceClipboardExtension } from './source-clipboard';

const saved = (editor: Editor): string => markdown.serialize(editor.getJSON());

const endOf = (editor: Editor, words: string): number => textPosition(editor, words) + words.length;

async function copy(page: string, marked: (editor: Editor) => { from: number; to: number }) {
  const editor = await mountClipboardEditor(page);
  editor.view.focus();
  editor.commands.setTextSelection(marked(editor));
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', clipboard);
  return { editor, clipboard };
}

const copyFromTheEndOfTheFirstLine = (page: string, lastWord: string) =>
  copy(page, (editor) => ({ from: endOf(editor, 'Pay Jo'), to: endOf(editor, lastWord) }));

function pasteInMarkdown(page: string, clipboardData: DataTransfer, times = 1): string {
  const [before = '', after = ''] = page.split('‸');
  const source = new SourceView({
    doc: before + after,
    selection: { anchor: before.length },
    extensions: [createSourceClipboardExtension()],
    parent: document.body,
  });
  onTestFinished(() => source.destroy());
  source.focus();
  for (let i = 0; i < times; i += 1) {
    source.contentDOM.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
    );
  }
  return source.state.doc.toString();
}

async function pasteInEmptyCell(clipboard: DataTransfer): Promise<string> {
  const table = await mountClipboardEditor('| Who | When |\n| --- | ---- |\n| Ana |      |\n');
  table.view.focus();
  table.commands.setTextSelection(endOf(table, 'Ana') + 4);
  dispatchClipboardEvent(table, 'paste', clipboard);
  const row = saved(table).split('\n')[2];
  return row.replace(/ *\| */g, '|');
}

test.each([
  ['plain', 'Pay Jo\ntomorrow', 'tomorrow', 'We need\ntomorrow'],
  ['bold', 'Pay Jo\n**tomorrow**', 'tomorrow', 'We need\n**tomorrow**'],
  ['behind a hidden note', 'Pay Jo\n%%or Ana%% today', 'today', 'We need\n%%or Ana%% today'],
  ['in code', 'Say `Pay Jo\ntomorrow`', 'tomorrow', 'We need\n`tomorrow`'],
  ['underlined', '<u>Pay Jo\ntomorrow</u>', 'tomorrow', 'We need\n<u>tomorrow</u>'],
  ['of a Windows file', 'Pay Jo\r\n**tomorrow**', 'tomorrow', 'We need\n**tomorrow**'],
  ['and the next paragraph', 'Pay Jo\ntomorrow\n\nRent', 'Rent', 'We need\ntomorrow\n\nRent'],
  ['and the next item', '- Pay Jo\n  tomorrow\n- Rent', 'Rent', 'We need\ntomorrow\n\nRent\n'],
])(
  'a line %s, marked from the end of the one above, starts a line in Markdown',
  async (_what, page, lastWord, markdownNow) => {
    const { clipboard } = await copyFromTheEndOfTheFirstLine(page, lastWord);

    expect(pasteInMarkdown('We need‸', clipboard)).toBe(markdownNow);
  },
);

test('a line that begins with a sign keeps it in Markdown when only words and HTML arrive', async () => {
  const { clipboard } = await copyFromTheEndOfTheFirstLine('Pay Jo\n\\# Room', 'Room');
  const passedOn = new DataTransfer();
  for (const type of ['text/html', 'text/plain']) passedOn.setData(type, clipboard.getData(type));

  expect(pasteInMarkdown('We need‸', passedOn)).toBe('We need\n# Room');
});

test('a line copied out of a hidden block with its line end keeps it in Markdown', async () => {
  const { clipboard } = await copy('%%\nJo Park\nRoom 12\nLeeds\n%%', (editor) => ({
    from: textPosition(editor, 'Room'),
    to: textPosition(editor, 'Leeds'),
  }));

  expect(pasteInMarkdown('‸Friday', clipboard)).toBe('Room 12\nFriday');
});

test('a mention on the next line stays in the paragraph it is pasted into in Markdown', async () => {
  const { clipboard } = await copy('Pay Jo\n<@usr_abcdefghijkl>', (editor) => ({
    from: endOf(editor, 'Pay Jo'),
    to: editor.state.doc.content.size - 1,
  }));

  expect(pasteInMarkdown('We need‸ help', clipboard)).toBe('We need\n<@usr_abcdefghijkl> help');
});

test('code marked from the end of one of its lines into the text below keeps its lines', async () => {
  const page = '```\nPay Jo\nnow\n```\n\nRent';
  const { clipboard } = await copyFromTheEndOfTheFirstLine(page, 'Rent');

  expect(clipboard.getData('text/plain')).toBe('```\n\nnow\n```\n\nRent\n');
});

describe.each([
  ['plain', 'tomorrow', 'tomorrow'],
  ['bold', '**tomorrow**', 'tomorrow'],
  ['behind a hidden note', '%%or Ana%% today', 'today'],
  ['that is an address', 'https://rail.example', 'https://rail.example'],
  ['with an address in it', 'See https://rail.example', 'https://rail.example'],
  ['that begins with a sign', '\\*tomorrow', 'tomorrow'],
])('a line %s, marked from the end of the one above', (_what, line, lastWord) => {
  const page = `Pay Jo\n${line}\n\nWe need`;

  test('starts a line behind words on the page', async () => {
    const { editor, clipboard } = await copyFromTheEndOfTheFirstLine(page, lastWord);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);

    dispatchClipboardEvent(editor, 'paste', clipboard);

    expect(saved(editor)).toBe(`${page}\n${line}\n`);
  });

  test('fills an empty cell without a line above it', async () => {
    const { clipboard } = await copyFromTheEndOfTheFirstLine(page, lastWord);

    expect(await pasteInEmptyCell(clipboard)).toBe(`|Ana|${line}|`);
  });

  test('goes in at the start of a later line without a break above it', async () => {
    const { clipboard } = await copyFromTheEndOfTheFirstLine(page, lastWord);
    const other = await mountClipboardEditor('We need\n(now)');
    other.view.focus();
    other.commands.setTextSelection(textPosition(other, '(now)'));

    dispatchClipboardEvent(other, 'paste', clipboard);

    expect(saved(other)).toMatch(/^We need\n\S.*\(now\)\n$/);
  });
});

const copyRoom = (page: string) =>
  copy(page, (editor) => ({
    from: 1 + 'Jo Park\n'.length,
    to: textPosition(editor, 'Leeds'),
  }));

describe.each([
  ['plain', 'Room 12'],
  ['bold', '**Room 12**'],
  ['with a link', '[Room](https://a.example) 12'],
  ['that is an address', 'https://a.example'],
  ['with a hidden note', 'Room %%or 14%% 12'],
  ['with a sign', 'Room 5\\*12'],
  ['that ends with a backslash', 'C:\\rooms\\\\'],
])('a line %s, marked with its own line end', (_what, line) => {
  const page = `Jo Park\n${line}\nLeeds\n\nWe need soon`;

  test.each([
    ['stands above the words it is pasted in front of', 'We', `${line}\nWe need soon`],
    ['parts the words it is pasted between', 'soon', `We need ${line}\nsoon`],
  ])('%s', async (_where, next, expected) => {
    const { editor, clipboard } = await copyRoom(page);
    editor.commands.setTextSelection(textPosition(editor, next));

    dispatchClipboardEvent(editor, 'paste', clipboard);

    expect(saved(editor)).toBe(`Jo Park\n${line}\nLeeds\n\n${expected}\n`);
  });

  test('brings no line end along where no words follow', async () => {
    const { clipboard } = await copyRoom(page);

    expect(await pasteInEmptyCell(clipboard)).toBe(`|Ana|${line}|`);
  });

  test('stands above the words in Markdown', async () => {
    const { clipboard } = await copyRoom(page);

    expect(pasteInMarkdown('‸We need', clipboard)).toBe(`${line}\nWe need`);
  });
});

test.each(['**Room 12**', 'Room 12'])(
  'the line %s keeps its line end when only its words and its HTML are passed on',
  async (line) => {
    const { editor, clipboard } = await copyRoom(`Jo Park\n${line}\nLeeds\n\nWe need soon`);
    const passedOn = new DataTransfer();
    for (const type of ['text/html', 'text/plain']) passedOn.setData(type, clipboard.getData(type));
    editor.commands.setTextSelection(textPosition(editor, 'soon'));

    dispatchClipboardEvent(editor, 'paste', passedOn);

    expect(saved(editor)).toBe(`Jo Park\n${line}\nLeeds\n\nWe need ${line}\nsoon\n`);
  },
);

test.each([
  ['a note behind its line end', 'Jo Park\nRoom 12\n%%or 14%%', 'Room 12\n%%or 14%%'],
  [
    'a link whose address stands below',
    'Jo Park\n[Room][r]\n.\n\n[r]: https://a.example',
    '[Room](https://a.example)\n',
  ],
])('a line marked with %s is pasted as it was marked', async (_what, page, line) => {
  const { clipboard } = await copy(page, (editor) => ({
    from: textPosition(editor, 'Room'),
    to: page.includes('%%') ? editor.state.doc.content.size - 1 : textPosition(editor, '.'),
  }));
  const other = await mountClipboardEditor('We need soon');
  other.view.focus();
  other.commands.setTextSelection(textPosition(other, 'soon'));

  dispatchClipboardEvent(other, 'paste', clipboard);

  expect(saved(other)).toBe(`We need ${line}soon\n`);
});

test.each(['**Room 12**', 'Room 12'])(
  'the line %s, pasted twice with its line end, stands on two lines in Markdown',
  async (line) => {
    const { clipboard } = await copyRoom(`Jo Park\n${line}\nLeeds`);

    expect(pasteInMarkdown('‸We need', clipboard, 2)).toBe(`${line}\n${line}\nWe need`);
  },
);

test('an address copied with its line end still links the words it is pasted over', async () => {
  const { editor, clipboard } = await copyRoom('Jo Park\nhttps://a.example\nLeeds\n\nWe need soon');
  const from = textPosition(editor, 'need');
  editor.commands.setTextSelection({ from, to: from + 'need'.length });

  dispatchClipboardEvent(editor, 'paste', clipboard);

  expect(saved(editor)).toContain('\n\nWe [need](https://a.example) soon\n');
});

test('a line pasted over a word leaves the blank behind it as it is', async () => {
  const { editor, clipboard } = await copyRoom('Jo Park\n**Room 12**\nLeeds\n\nWe need soon');
  const from = textPosition(editor, 'need');
  editor.commands.setTextSelection({ from, to: from + 'need'.length });

  dispatchClipboardEvent(editor, 'paste', clipboard);

  expect(saved(editor)).toBe('Jo Park\n**Room 12**\nLeeds\n\nWe **Room 12** soon\n');
});

test('a bold line with its line end brings no signs along when it is pasted without formatting', async () => {
  const { editor, clipboard } = await copyRoom('Jo Park\n**Room 12**\nLeeds\n\nWe need soon');
  editor.commands.setTextSelection(textPosition(editor, 'soon'));

  await userEvent.keyboard('{Shift>}');
  dispatchClipboardEvent(editor, 'paste', clipboard);
  await userEvent.keyboard('{/Shift}');

  expect(editor.state.doc.lastChild?.textContent).toContain('We need Room 12');
});

test('a phrase that ends with a note and one blank stands one blank before the next word', async () => {
  const { editor, clipboard } = await copy('Look map %%draft%% up\n\nhere', (page) => ({
    from: textPosition(page, 'map'),
    to: textPosition(page, 'up'),
  }));
  editor.commands.setTextSelection(textPosition(editor, 'here'));

  dispatchClipboardEvent(editor, 'paste', clipboard);

  expect(saved(editor)).toBe('Look map %%draft%% up\n\nmap %%draft%% here\n');
});
