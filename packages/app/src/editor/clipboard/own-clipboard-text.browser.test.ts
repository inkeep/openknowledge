import { EditorView as SourceView } from '@codemirror/view';
import { CellSelection } from '@tiptap/pm/tables';
import type { Editor } from '@tiptap/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { textPosition } from '../editor-rig.test-helper';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from './clipboard-editor.test-helper';
import { type CopiedCommand, isLastCopiedMarkdown, shownWordsOfCopy } from './own-clipboard-text';
import { installPasteWithoutFormattingMenuRoute } from './plain-paste-request';
import { createSourceClipboardExtension } from './source-clipboard';

const PAGE = 'Plain **bold** and _italic_ words.';
const AS_READ = 'Plain bold and italic words.';

function copyEverything(editor: Editor, kind: 'copy' | 'cut' = 'copy'): string {
  editor.view.focus();
  editor.commands.selectAll();
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, kind, clipboard);
  return clipboard.getData('text/plain');
}

function pasteInto(editor: Editor, text: string, html = ''): void {
  const clipboard = new DataTransfer();
  clipboard.setData('text/plain', text);
  if (html) clipboard.setData('text/html', html);
  dispatchClipboardEvent(editor, 'paste', clipboard);
}

async function pageWithoutFormatting(copied: string, html?: string): Promise<Editor> {
  const editor = await mountClipboardEditor('');
  editor.view.focus();
  await userEvent.keyboard('{Shift>}');
  pasteInto(editor, copied, html);
  await userEvent.keyboard('{/Shift}');
  return editor;
}

async function pastedWithoutFormatting(copied: string, html?: string): Promise<string[]> {
  const editor = await pageWithoutFormatting(copied, html);
  return editor.state.doc.children.map((block) => {
    expect(block.type.name).toBe('paragraph');
    for (const run of block.children) {
      expect(run.isText).toBe(true);
      for (const mark of run.marks) {
        expect(['escapeMark', 'sourceLiteral']).toContain(mark.type.name);
      }
    }
    return block.textContent;
  });
}

const plainText = (text: string) =>
  text
    .split('\n\n')
    .map((part) => ({ type: 'paragraph', content: [{ type: 'text', text: part }] }));

async function pressCopyWithNothingSelected(): Promise<void> {
  const copies = vi.fn();
  window.addEventListener('copy', copies);
  await userEvent.keyboard('{ControlOrMeta>}c{/ControlOrMeta}');
  window.removeEventListener('copy', copies);
  expect(copies).toHaveBeenCalledOnce();
}

function textField(value: string): HTMLInputElement {
  const field = document.body.appendChild(document.createElement('input'));
  onTestFinished(() => field.remove());
  field.value = value;
  field.focus();
  return field;
}

function copyHere(target: Element, text: string): void {
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', text);
  target.dispatchEvent(
    new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }),
  );
}

function copyInTextField(text: string): void {
  textField(text).select();
  copyHere(document.activeElement ?? document.body, text);
}

function selectCells(editor: Editor, first: number, last: number): void {
  const { doc, tr } = editor.state;
  const cells: number[] = [];
  doc.descendants((node, pos) => {
    if (/^(?:cell|header_cell)$/.test(node.type.spec.tableRole ?? '')) cells.push(pos);
  });
  editor.view.dispatch(tr.setSelection(CellSelection.create(doc, cells[first], cells[last])));
}

function dragEverything(editor: Editor): string {
  editor.commands.selectAll();
  const dataTransfer = new DataTransfer();
  editor.view.dom.dispatchEvent(new DragEvent('dragstart', { dataTransfer, bubbles: true }));
  return dataTransfer.getData('text/plain');
}

describe('Paste without formatting, for text from another app', () => {
  test.each([
    ['Markdown, with a formatted copy beside it', '# literal hash', '<h1>would-be heading</h1>'],
    ['a lone web address', 'https://inkeep.com', undefined],
    ['formatting signs in a sentence', 'Review the **launch checklist** with Sarah', undefined],
  ])('keeps every character of %s', async (_what, text, html) => {
    expect(await pastedWithoutFormatting(text, html)).toEqual([text]);
  });

  test.each(['copy', 'cut'] as const)(
    '%s sends a web address pasted without formatting as it appears on the page',
    async (kind) => {
      const address = 'https://example.org/map?from=a_b&to=c#route';
      const editor = await mountClipboardEditor('');
      editor.view.focus();
      await userEvent.keyboard('{Shift>}');
      pasteInto(editor, address);
      await userEvent.keyboard('{/Shift}');

      expect(copyEverything(editor, kind)).toBe(address);
    },
  );

  const BOLD = [
    {
      type: 'paragraph',
      content: [expect.objectContaining({ text: 'bold', marks: [expect.anything()] })],
    },
  ];

  test.each([
    ['Shift is let go', () => userEvent.keyboard('{/Shift}')],
    ['the window loses focus while Shift is down', () => window.dispatchEvent(new Event('blur'))],
    [
      'another key comes up after Shift was let go elsewhere',
      () => window.dispatchEvent(new KeyboardEvent('keyup', { key: 'a', shiftKey: false })),
    ],
  ])('an ordinary paste reads Markdown again once %s', async (_when, letGo) => {
    const editor = await mountClipboardEditor('');
    editor.view.focus();
    await userEvent.keyboard('{Shift>}');
    onTestFinished(async () => {
      await userEvent.keyboard('{/Shift}');
    });
    await letGo();

    pasteInto(editor, '**bold**');

    expect(editor.getJSON().content).toEqual(BOLD);
  });

  describe('chosen in the desktop menu', () => {
    const dispatched = vi.fn(async () => undefined);

    function chooseInMenu(): void {
      onTestFinished(installPasteWithoutFormattingMenuRoute({ dispatch: dispatched }));
      emitLocalMenuAction('paste-without-formatting');
    }

    test('it asks the desktop for the paste and applies to that paste alone', async () => {
      const editor = await mountClipboardEditor('');
      editor.view.focus();

      chooseInMenu();
      pasteInto(editor, '**bold**');

      expect(dispatched).toHaveBeenCalledExactlyOnceWith({
        kind: 'role',
        role: 'pasteAndMatchStyle',
      });
      expect(editor.getJSON().content).toEqual(plainText('**bold**'));

      editor.commands.selectAll();
      pasteInto(editor, '**bold**');
      expect(editor.getJSON().content).toEqual(BOLD);
    });

    test.each([
      ['a key', () => userEvent.keyboard('{Escape}')],
      ['a click', (editor: Editor) => userEvent.click(editor.view.dom)],
    ])('it is forgotten when %s comes before the paste', async (_what, act) => {
      const editor = await mountClipboardEditor('');
      editor.view.focus();

      chooseInMenu();
      await act(editor);
      pasteInto(editor, '**bold**');

      expect(editor.getJSON().content).toEqual(BOLD);
    });
  });
});

test('copying right after a plain text paste leaves out the note', async () => {
  const editor = await mountClipboardEditor('');
  editor.view.focus();

  pasteInto(editor, 'Print %%spare%% copies.');

  expect(copyEverything(editor)).toBe('Print  copies.\n');
});

test('copying a pasted shell script gives the terminal the original commands', async () => {
  const script = 'cp "$SRC" "$DST"\nrm -rf "$TMP"/cache';
  const editor = await mountClipboardEditor('');
  editor.view.focus();
  pasteInto(editor, script);

  expect(copyEverything(editor)).toBe(script);
  const reopened = await mountClipboardEditor(markdown.serialize(editor.getJSON()));
  expect(copyEverything(reopened)).toBe(script);
});

test('a script copied to a second page keeps its lines and literal punctuation', async () => {
  const script = 'cp "$SRC" "$DST"\nrm -rf "$TMP"/cache';
  const editor = await mountClipboardEditor('');
  editor.view.focus();
  pasteInto(editor, script);
  editor.commands.selectAll();
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', clipboard);
  const other = await mountClipboardEditor('');
  other.view.focus();
  dispatchClipboardEvent(other, 'paste', clipboard);

  expect(other.state.doc.textContent).toBe(script);
  expect(copyEverything(other)).toBe(script);
});

test.each([
  ['', '\\# A\n\\- B\n', '# A\n- B'],
  [' above an empty last line', '\\# A\n\\- B\n\n', '# A\n- B\n\n'],
])('a literal copy%s stays as it is in an editor with no record of it', async (...row) => {
  const [_where, original, seen] = row;
  const editor = await mountClipboardEditor(original);
  editor.view.focus();
  editor.commands.selectAll();
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', clipboard);
  expect(clipboard.getData('text/plain')).toBe(seen);
  copyInTextField('a different copy');

  const other = await mountClipboardEditor('');
  other.view.focus();
  dispatchClipboardEvent(other, 'paste', clipboard);
  expect(other.state.doc.textContent).toBe('# A\n- B');
  expect(markdown.serialize(other.getJSON())).toBe(original);
});

test.each([
  ['typed', 'Ship 24 blue badges.', '24 blue badges'],
  ['written as a character reference', 'Ship 24 blue&#x20;', '24 blue&#x20;badges'],
])('a final space that is %s separates words once in both views', async (_how, page, joined) => {
  const editor = await mountClipboardEditor(page);
  editor.view.focus();
  const from = textPosition(editor, '24 blue');
  editor.commands.setTextSelection({ from, to: from + '24 blue '.length });
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', clipboard);
  expect(clipboard.getData('text/plain')).toBe('24 blue ');

  const source = new SourceView({
    doc: 'badges',
    extensions: [createSourceClipboardExtension()],
    parent: document.body,
  });
  onTestFinished(() => source.destroy());
  source.focus();
  source.contentDOM.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }),
  );
  expect(source.state.doc.toString()).toBe(joined);

  const other = await mountClipboardEditor('badges');
  other.view.focus();
  other.commands.setTextSelection(1);
  dispatchClipboardEvent(other, 'paste', clipboard);
  expect(other.state.doc.children.map((block) => block.textContent)).toEqual(['24 blue badges']);
});

test.each([
  ['a bold word', 'Take the **tram** now.', 'tram', '**tram**'],
  ['a link', 'Take the [tram](https://rail.example) now.', 'tram', '[tram](https://rail.example)'],
  ['words with a hidden note', 'Take a %%red%% tram now.', 'a red tram', 'a %%red%% tram'],
  ['a bold word and the blank behind it', 'Take the **tram** now.', 'tram ', '**tram** '],
  ['a bold word and a bold blank', 'Take **the tram** now.', 'the ', '**the&#x20;**'],
  ['a whole line with a bold word', 'Take **it**', 'Take it', 'Take **it**'],
  ['a line with a bold word and its line end', 'Take **it**\nnow', 'Take it\n', 'Take **it**\n'],
])(
  '%s, copied on the page, is pasted into a sentence in Markdown as it was marked',
  async (_what, page, words, piece) => {
    const editor = await mountClipboardEditor(page);
    editor.view.focus();
    const from = editor.state.doc.textBetween(0, editor.state.doc.content.size).indexOf(words) + 1;
    editor.commands.setTextSelection({ from, to: from + words.length });
    const clipboard = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboard);
    const source = new SourceView({
      doc: 'We need  soon',
      selection: { anchor: 8 },
      extensions: [createSourceClipboardExtension()],
      parent: document.body,
    });
    onTestFinished(() => source.destroy());
    source.focus();

    source.contentDOM.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }),
    );

    expect(source.state.doc.toString()).toBe(`We need ${piece} soon`);
  },
);

test('a bold word with the blank behind it stands apart from the next word on the page', async () => {
  const editor = await mountClipboardEditor('Take the **tram** now.\n\nsoon');
  editor.view.focus();
  const from = textPosition(editor, 'tram');
  editor.commands.setTextSelection({ from, to: from + 'tram '.length });
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', clipboard);
  editor.commands.setTextSelection(textPosition(editor, 'soon'));

  dispatchClipboardEvent(editor, 'paste', clipboard);

  expect(markdown.serialize(editor.getJSON())).toBe('Take the **tram** now.\n\n**tram** soon\n');
});

test('a literal copy keeps its punctuation when pasted into Markdown', async () => {
  const original = 'Room \\*12\\*\n\ncp "\\$SRC" "\\$DST"\n';
  const editor = await mountClipboardEditor(original);
  editor.view.focus();
  editor.commands.selectAll();
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', clipboard);
  expect(clipboard.getData('text/plain')).toBe('Room *12*\n\ncp "$SRC" "$DST"');
  copyInTextField('a different copy');

  const source = new SourceView({
    extensions: [createSourceClipboardExtension()],
    parent: document.body,
  });
  onTestFinished(() => source.destroy());
  source.focus();
  source.contentDOM.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }),
  );
  expect(source.state.doc.toString().trimEnd()).toBe(original.trimEnd());
});

test.each([
  ['paragraphs', '\\$SRC\n\n\\$DST', '\\$SRC<br />\\$DST'],
  ['lines', '\\$SRC\n\\$DST', '\\$SRC<br />\\$DST'],
  [
    'paragraphs that look like Markdown',
    '\\*\\*rush\\*\\* and \\`code\\`\n\n\\*\\*late\\*\\* order',
    '\\*\\*rush\\*\\* and \\`code\\`<br />\\*\\*late\\*\\* order',
  ],
])('a literal copy of two %s fills every selected cell', async (_what, original, inCell) => {
  const editor = await mountClipboardEditor(original);
  editor.view.focus();
  editor.commands.selectAll();
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, 'copy', clipboard);

  const page = (first: string, second: string, third: string, fourth: string) =>
    `| Crop | Month |\n| - | - |\n| ${first} | ${second} |\n| ${third} | ${fourth} |\n| corn | July |\n`;
  const table = await mountClipboardEditor(page('peas', 'May', 'kale', 'June'));
  table.view.focus();
  selectCells(table, 2, 5);
  dispatchClipboardEvent(table, 'paste', clipboard);

  expect(markdown.serialize(table.getJSON())).toBe(page(inCell, inCell, inCell, inCell));
});

test('an ordinary paste of our own copy keeps its formatting when only its text arrives', async () => {
  const editor = await mountClipboardEditor(PAGE);
  const copied = copyEverything(editor);
  const target = await mountClipboardEditor('');
  target.view.focus();

  pasteInto(target, copied);

  expect(target.getJSON()).toEqual(editor.getJSON());
});

describe('Paste without formatting, for text copied from the visual editor', () => {
  test('a command with Markdown punctuation keeps the space in front of it and leaves its backticks behind', async () => {
    const command = 'cp *.ts src/*.js';
    const editor = await mountClipboardEditor('Try `cp *.ts src/*.js` first.');
    editor.view.focus();
    const from = textPosition(editor, command) - 1;
    editor.commands.setTextSelection({ from, to: from + command.length + 2 });
    const clipboard = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboard);

    expect(await pastedWithoutFormatting(clipboard.getData('text/plain'))).toEqual([
      ' cp *.ts src/*.js',
    ]);
  });

  test.each([
    [
      'formatted words and links',
      'Plain **bold** _italic_ <u>under</u> ~~struck~~ `code` ==marked== [[Page|Alias]] and a [link](https://example.com).',
      'Plain bold italic under struck code marked Alias and a link.',
    ],
    [
      'equations, as their formulas',
      'Energy $E=mc^2$ and $$a$b$$ here.\n\n$$\na^2+b^2=c^2\n$$',
      'Energy $E=mc^2$ and $$a$b$$ here.\n\n$$\na^2+b^2=c^2\n$$',
    ],
    [
      'HTML blocks and link definitions, as the text they show',
      'Before.\n\n<div>\nhi there\n</div>\n\n[x]: https://example.com\n\nAfter.',
      'Before.\n\n<div>\nhi there\n</div>\n\n[x]: https://example.com\n\nAfter.',
    ],
  ])('pastes what the reader saw: %s', async (_what, source, seen) => {
    const editor = await mountClipboardEditor(source);

    expect(await pastedWithoutFormatting(copyEverything(editor))).toEqual(seen.split('\n\n'));
  });

  test('pastes copied table cells as their text, as another app gets it', async () => {
    const editor = await mountClipboardEditor(
      '| 1. Milk | *two* [liters](https://example.com) for [[plan\\|the trip]], #food, $a+b$ |\n| - | - |',
    );
    const { doc, tr } = editor.state;
    const cellOf = (text: string) => doc.resolve(textPosition(editor, text)).before(-1);
    editor.view.focus();
    editor.view.dispatch(tr.setSelection(CellSelection.create(doc, cellOf('Milk'), cellOf('two'))));
    const clipboard = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboard);

    const pasted = await pastedWithoutFormatting(
      clipboard.getData('text/plain'),
      clipboard.getData('text/html'),
    );

    expect(pasted).toEqual(['1. Milk\ttwo liters for the trip, #food, $a+b$']);
  });

  test('copied cells show their formulas to another app', async () => {
    const editor = await mountClipboardEditor('| Cabin | $4 \\times 6$ | $$a+b$$ |\n| - | - | - |');
    editor.view.focus();
    selectCells(editor, 0, 2);
    const clipboard = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboard);

    const { body } = new DOMParser().parseFromString(clipboard.getData('text/html'), 'text/html');
    const cells = [...body.querySelectorAll('td, th')].map((cell) => cell.textContent);
    expect(cells).toEqual(['Cabin', '$4 \\times 6$', '$$a+b$$']);
  });

  test('puts copied cells into other cells by row and column', async () => {
    const editor = await mountClipboardEditor(
      '| Count | Cost |\n| - | - |\n| 40<br />hens | **13** |\n| 60 | 15 |\n| w | x |\n| y | z |\n| 1 | 2 |',
    );
    const select = (first: string, last: string) => {
      const { doc, tr } = editor.state;
      const cellOf = (text: string) => doc.resolve(textPosition(editor, text)).before(-1);
      editor.view.dispatch(tr.setSelection(CellSelection.create(doc, cellOf(first), cellOf(last))));
    };
    editor.view.focus();
    select('hens', '15');
    const clipboard = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboard);
    select('w', 'z');

    await userEvent.keyboard('{Shift>}');
    pasteInto(editor, clipboard.getData('text/plain'), clipboard.getData('text/html'));
    await userEvent.keyboard('{/Shift}');

    expect(markdown.serialize(editor.getJSON())).toBe(
      '| Count | Cost |\n| - | - |\n| 40<br />hens | **13** |\n| 60 | 15 |\n| 40<br />hens | 13 |\n| 60 | 15 |\n| 1 | 2 |\n',
    );
  });

  const TARGET =
    '| Crop | Month |\n| - | - |\n| peas | May |\n| kale | June |\n| corn | July |\n| beet | Aug |\n';

  async function pastedOverCells(copied: string, first: number, last: number): Promise<string> {
    const editor = await mountClipboardEditor(TARGET);
    editor.view.focus();
    selectCells(editor, first, last);
    await userEvent.keyboard('{Shift>}');
    pasteInto(editor, copied);
    await userEvent.keyboard('{/Shift}');
    return markdown.serialize(editor.getJSON());
  }

  test.each<[string, string, [number, number], string]>([
    [
      'the items of a list, one in each cell',
      '- one\n- **two**\n- three',
      [2, 6],
      TARGET.replace('peas', 'one').replace('kale', 'two').replace('corn', 'three'),
    ],
    [
      'paragraphs, one in each cell',
      'one\n\ntwo',
      [2, 4],
      TARGET.replace('peas', 'one').replace('kale', 'two'),
    ],
    [
      'paragraphs above an empty last line, one in each cell',
      'one\n\ntwo\n\n',
      [2, 4],
      TARGET.replace('peas', 'one').replace('kale', 'two'),
    ],
    [
      'a whole table, by row and column',
      '| a1 | b1 |\n| - | - |\n| a2 | b2 |',
      [2, 5],
      TARGET.replace('peas | May', 'a1 | b1').replace('kale | June', 'a2 | b2'),
    ],
    [
      'a list with more items than cells, whole into the one that is selected',
      '- one\n- **two**\n- three',
      [2, 2],
      TARGET.replace('peas', 'one<br /><br />two<br /><br />three'),
    ],
    [
      'a whole table, also over what stands beside and below',
      '| a1 | b1 |\n| - | - |\n| a2 | b2 |',
      [2, 2],
      TARGET.replace('peas | May', 'a1 | b1').replace('kale | June', 'a2 | b2'),
    ],
    ['quotation marks as they were shown', '`""""`', [2, 2], TARGET.replace('peas', '""""')],
    ['nothing for a divider', '---', [2, 5], TARGET],
    [
      'blank values from a blank table',
      '|  |  |\n| - | - |\n|  |  |',
      [2, 5],
      TARGET.replace('| peas | May |', '|  |  |').replace('| kale | June |', '|  |  |'),
    ],
  ])('over selected cells, puts in %s', async (_what, source, [first, last], filled) => {
    const editor = await mountClipboardEditor(source);

    expect(await pastedOverCells(copyEverything(editor), first, last)).toBe(filled);
  });

  test('over selected cells, signs from another app stay as they were copied', async () => {
    expect(await pastedOverCells('**a1**\tb1', 2, 3)).toBe(
      TARGET.replace('peas | May', '\\*\\*a1\\*\\* | b1'),
    );
  });

  test('over fewer selected cells than lines, notes from another app go into one of them whole', async () => {
    expect(await pastedOverCells('one\ntwo\nthree', 2, 2)).toBe(
      TARGET.replace('peas', 'one<br />two<br />three'),
    );
  });

  test.each([
    ['as many', 4, TARGET.replace('peas', 'one').replace('kale', '')],
    ['more', 6, TARGET.replace('peas', 'one').replace('kale', '').replace('corn', 'one')],
  ])('keeps a copied blank last cell blank over %s cells', async (_many, last, filled) => {
    const editor = await mountClipboardEditor('| Name |\n| - |\n| one |\n|  |');
    editor.view.focus();
    selectCells(editor, 1, 2);
    const clipboard = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboard);

    const pasted = await pastedOverCells(clipboard.getData('text/plain'), 2, last);
    expect(pasted.replace(/ +/g, ' ')).toBe(filled.replace(/ +/g, ' '));
  });

  test.each([
    ['two empty lines', 'Dec 29: confirm catering\n\n\nCall Yuki at 09:45.\nBring 2 trays.'],
    ['an empty last line', 'Call Yuki at 09:45.\nBring 2 trays.\n\n'],
  ])('keeps %s, however often a note is pasted and copied again', async (_what, note) => {
    const first = copyEverything(await pageWithoutFormatting(note));
    const second = copyEverything(await pageWithoutFormatting(first));
    const third = copyEverything(await pageWithoutFormatting(second));

    expect([first, second, third]).toEqual([note, note, note]);
  });

  test('does the same after a cut', async () => {
    const editor = await mountClipboardEditor(PAGE);

    const cut = copyEverything(editor, 'cut');

    expect(cut).toContain('**bold**');
    expect(await pastedWithoutFormatting(cut)).toEqual([AS_READ]);
  });

  test('knows its own text when the system hands it back with Windows line endings', async () => {
    const editor = await mountClipboardEditor('First **bold** line.\n\nSecond line.');

    const copied = copyEverything(editor).replaceAll('\n', '\r\n');

    expect(await pastedWithoutFormatting(copied)).toEqual(['First bold line.', 'Second line.']);
  });

  test.each<[string, (editor: Editor) => Promise<void> | void]>([
    [
      'Copy at a caret in the visual editor',
      async (editor) => {
        editor.commands.setTextSelection(textPosition(editor, 'words'));
        await pressCopyWithNothingSelected();
      },
    ],
    [
      'Copy at a caret in the Markdown editor',
      async () => {
        const source = new SourceView({
          doc: PAGE,
          extensions: [createSourceClipboardExtension()],
          parent: document.body.appendChild(document.createElement('div')),
        });
        onTestFinished(() => source.destroy());
        source.focus();
        await pressCopyWithNothingSelected();
      },
    ],
    [
      'Copy at a caret in a text field',
      async () => {
        textField('a name').setSelectionRange(1, 1);
        await pressCopyWithNothingSelected();
      },
    ],
    [
      'a drag of other words',
      (editor) => {
        editor.commands.setTextSelection({ from: 1, to: 4 });
        editor.view.dom.dispatchEvent(
          new DragEvent('dragstart', { dataTransfer: new DataTransfer(), bubbles: true }),
        );
      },
    ],
  ])('still knows the copied text after %s', async (_what, meanwhile) => {
    const editor = await mountClipboardEditor(PAGE);
    const copied = copyEverything(editor);

    await meanwhile(editor);

    expect(await pastedWithoutFormatting(copied)).toEqual([AS_READ]);
  });

  test.each<[string, (copied: string, editor: Editor) => void]>([
    ['elsewhere on the page', (copied) => copyHere(document.body, copied)],
    ['in a text field', copyInTextField],
    [
      'in the text field it was dragged to',
      (copied, editor) => {
        expect(dragEverything(editor)).toBe(copied);
        copyInTextField(copied);
      },
    ],
  ])('keeps every character once the same text was copied %s', async (_where, copyAgain) => {
    const editor = await mountClipboardEditor(PAGE);
    const copied = copyEverything(editor);
    expect(copied).toContain('**bold**');
    document.getSelection()?.selectAllChildren(editor.view.dom);

    copyAgain(copied, editor);

    expect(await pastedWithoutFormatting(copied)).toEqual([copied]);
  });
});

interface OtherWindow extends Window {
  readonly copies: typeof import('./own-clipboard-text');
  readonly heard: { kind: string }[];
  readonly ClipboardEvent: typeof ClipboardEvent;
  readonly DataTransfer: typeof DataTransfer;
}

async function openAnotherWindow(): Promise<OtherWindow> {
  const moduleUrl = new URL('./own-clipboard-text.ts', import.meta.url).href;
  const frame = document.createElement('iframe');
  frame.srcdoc = `<script>
    window.heard = [];
    const Channel = window.BroadcastChannel;
    window.BroadcastChannel = class extends Channel {
      constructor(name) {
        super(name);
        this.addEventListener('message', ({ data }) => window.heard.push(data));
      }
    };
  </script>
  <script type="module">
    import * as copies from ${JSON.stringify(moduleUrl)};
    window.copies = copies;
  </script>`;
  onTestFinished(() => frame.remove());
  await new Promise((resolve) => {
    frame.addEventListener('load', resolve, { once: true });
    document.body.append(frame);
  });
  return frame.contentWindow as OtherWindow;
}

async function copyPageIn(other: OtherWindow, copied: string | CopiedCommand): Promise<void> {
  const editor = await mountClipboardEditor(typeof copied === 'string' ? copied : copied.markdown);
  editor.commands.selectAll();
  const { state } = editor;
  const clipboardData = new other.DataTransfer();
  const event = new other.ClipboardEvent('copy', {
    clipboardData,
    bubbles: true,
    cancelable: true,
  });
  other.addEventListener(
    'copy',
    () => {
      clipboardData.setData(
        'text/plain',
        other.copies.offerCopiedMarkdown(copied, state.selection.content(), state),
      );
      event.preventDefault();
    },
    { capture: true, once: true },
  );
  other.document.body.dispatchEvent(event);
}

const copyNews = (other: OtherWindow) => other.heard.filter(({ kind }) => kind === 'copied').length;

describe('text copied in one window and pasted in another', () => {
  test('is known to a window that was already open', async () => {
    const editor = await mountClipboardEditor(PAGE);
    const other = await openAnotherWindow();
    other.copies.watchClipboardCopies();
    const copied = copyEverything(editor);

    await expect.poll(() => other.copies.isLastCopiedMarkdown(copied)).toBe(true);

    await copyPageIn(other, 'Copied **over there**.');
    await expect.poll(() => isLastCopiedMarkdown('Copied **over there**.')).toBe(true);
    expect(await pastedWithoutFormatting('Copied **over there**.')).toEqual(['Copied over there.']);
  });

  test('is pasted there without formatting as the command it was, with the space in front', async () => {
    const other = await openAnotherWindow();
    other.copies.watchClipboardCopies();
    const command = { words: ' cp *.ts src/*.js', markdown: ' `cp *.ts src/*.js`' };
    await copyPageIn(other, command);

    await expect.poll(() => isLastCopiedMarkdown(command.markdown)).toBe(true);
    expect(await pastedWithoutFormatting(command.markdown)).toEqual([command.words]);
  });

  test('is known to a window opened after the copy', async () => {
    const editor = await mountClipboardEditor(PAGE);
    const copied = copyEverything(editor);

    const other = await openAnotherWindow();
    other.copies.watchClipboardCopies();

    await expect.poll(() => other.copies.isLastCopiedMarkdown(copied)).toBe(true);
  });

  test('is replaced there by a newer copy, though the clock moved back', async () => {
    const editor = await mountClipboardEditor(PAGE);
    copyEverything(editor);
    const other = await openAnotherWindow();
    other.copies.watchClipboardCopies();
    await expect.poll(() => copyNews(other)).toBe(1);

    const anHourAgo = Date.now() - 3_600_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(anHourAgo);
    onTestFinished(() => clock.mockRestore());
    editor.commands.setContent(markdown.parse('Newer _italic_ words.'));
    const newer = copyEverything(editor);
    clock.mockRestore();

    await expect.poll(() => copyNews(other)).toBe(2);
    expect(other.copies.isLastCopiedMarkdown(newer)).toBe(true);
  });

  test('does not come back over a newer copy when its window answers late', async () => {
    const editor = await mountClipboardEditor(PAGE);
    const older = copyEverything(editor);
    const other = await openAnotherWindow();

    other.copies.watchClipboardCopies();
    await copyPageIn(other, 'Copied **over there**.');
    await expect.poll(() => copyNews(other)).toBe(1);

    expect(other.copies.isLastCopiedMarkdown(older)).toBe(false);
    expect(other.copies.isLastCopiedMarkdown('Copied **over there**.')).toBe(true);
  });
});

describe('the words a copy gives to a box for one line', () => {
  const copied = async (page: string, first: string, last: string) => {
    const editor = await mountClipboardEditor(page);
    editor.view.focus();
    const to = textPosition(editor, last) + last.length;
    editor.commands.setTextSelection({ from: textPosition(editor, first), to });
    const clipboard = new DataTransfer();
    dispatchClipboardEvent(editor, 'copy', clipboard);
    return shownWordsOfCopy(clipboard);
  };

  test.each([
    ['bold and highlighted words', 'By **noon** ==in June==.', 'noon', 'June', 'noon in June'],
    ['a path', 'See /places/{id}/map today', '/places', 'map', '/places/{id}/map'],
    ['a greeting', 'Write **Hello {{name}}** here', 'Hello', '}}', 'Hello {{name}}'],
    ['part of a heading', '# Plan *one* here', 'one', 'here', 'one here'],
    ['part of a list item', '- Red\n- Call **Ada** now', 'Call', 'now', 'Call Ada now'],
    ['a whole to-do', '- [ ] Call **Ada**', 'Call', 'Ada', 'Call Ada'],
    ['a command without the hidden note behind it', 'Run `ls`%%soon%%', 'ls', 'soon', 'ls'],
    ['part of a cell', '| A |\n| - |\n| Call **Ada** |', 'Call', 'Ada', 'Call Ada'],
    ['a link whose title has two lines', '[the plan](/a "one\ntwo")', 'the', 'plan', 'the plan'],
  ])('are those the page shows: %s', async (_what, page, first, last, shown) => {
    expect(await copied(page, first, last)).toBe(shown);
  });

  test.each([
    ['a line break', 'first\\\nsecond'],
    ['a line break in a cell', '| A |\n| - |\n| first<br />second |'],
    ['a line break in a heading', '# first<br />second'],
    ['two paragraphs', 'first\n\nsecond'],
    ['two list items', '- first\n- second'],
    ['an item and the one under it', '- first\n  - second'],
    ['two lines of code', '```\nfirst\nsecond\n```'],
  ])('are left as they are across %s', async (_what, page) => {
    expect(await copied(page, 'first', 'second')).toBeUndefined();
  });
});
