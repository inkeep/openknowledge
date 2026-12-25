import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { textPosition, untilLaidOut } from '../editor-rig.test-helper';
import { sharedExtensions } from './shared';

const markdown = new MarkdownManager({ extensions: sharedExtensions });

const COLUMN_TOLERANCE_PX = 8;

const PAGE = `Para alpha.\\
\\
Para gamma.\\
\\
Para done.

column stays\\
\\
The next text line is long.

single\\
Another longer text line.

Ends in a tag #topic\\
Line after the tag is longer.

| Topic | Decision |
| - | - |
| Blank lines | Cell alpha.<br><br>Cell gamma.<br><br>Cell done. |
| Leading break | <br>After the leading break. |

Trailing paragraph after the table.
`;

async function openPage(): Promise<Editor> {
  const host = document.body.appendChild(document.createElement('div'));
  const editor = new Editor({
    element: host,
    extensions: sharedExtensions,
    content: markdown.parse(PAGE),
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  editor.view.focus();
  expect(editor.view.hasFocus()).toBe(true);
  await untilLaidOut(editor);
  return editor;
}

function placeCaretAfter(editor: Editor, text: string): void {
  editor.commands.setTextSelection(textPosition(editor, text) + text.length);
}

interface Caret {
  readonly block: string;
  readonly line: number;
  readonly lineBeforeCaret: string;
  readonly collapsed: boolean;
}

function caret(editor: Editor): Caret {
  const { $head, empty } = editor.state.selection;
  let line = 0;
  let lineStart = 0;
  $head.parent.forEach((child, offset) => {
    if (child.type.name !== 'hardBreak' || offset >= $head.parentOffset) return;
    line++;
    lineStart = offset + child.nodeSize;
  });
  return {
    block: $head.parent.textContent,
    line,
    lineBeforeCaret: $head.parent.textBetween(lineStart, $head.parentOffset),
    collapsed: empty,
  };
}

function column(editor: Editor): number {
  return editor.view.coordsAtPos(editor.state.selection.head).left;
}

async function press(editor: Editor, keys: string, lands: Partial<Caret>): Promise<void> {
  await userEvent.keyboard(keys);
  await expect.poll(() => caret(editor)).toMatchObject(lands);
}

const DOWN = '{ArrowDown}';
const SHIFT_DOWN = '{Shift>}{ArrowDown}{/Shift}';

async function expectColumnKeptOverABlankLine(editor: Editor): Promise<void> {
  placeCaretAfter(editor, 'column');
  const start = column(editor);
  await press(editor, DOWN, { line: 1, lineBeforeCaret: '' });
  await press(editor, DOWN, { line: 2, collapsed: true });
  expect(Math.abs(column(editor) - start)).toBeLessThan(COLUMN_TOLERANCE_PX);
}

test.each([
  ['a paragraph', 'Para alpha.', 'Para alpha.Para gamma.Para done.'],
  ['a table cell', 'Cell alpha.', 'Cell alpha.Cell gamma.Cell done.'],
])(
  'Arrow Down goes one line at a time over the blank lines of %s',
  async (_where, first, block) => {
    const editor = await openPage();
    placeCaretAfter(editor, first);

    for (const line of [1, 2, 3, 4]) await press(editor, DOWN, { block, line, collapsed: true });
  },
);

test('Shift+Arrow Down selects one line at a time over a blank line and keeps its column', async () => {
  const editor = await openPage();
  placeCaretAfter(editor, 'column');
  const { anchor } = editor.state.selection;
  const start = column(editor);

  await press(editor, SHIFT_DOWN, { line: 1, collapsed: false });
  await press(editor, SHIFT_DOWN, { line: 2, collapsed: false });

  expect(editor.state.selection.anchor).toBe(anchor);
  expect(Math.abs(column(editor) - start)).toBeLessThan(COLUMN_TOLERANCE_PX);
});

test('Arrow Down keeps its column over a blank line', async () => {
  await expectColumnKeptOverABlankLine(await openPage());
});

test('Arrow Down takes its column from where the caret was put, not from an earlier press', async () => {
  const editor = await openPage();
  placeCaretAfter(editor, 'The next text line is long.');
  await press(editor, DOWN, { block: 'singleAnother longer text line.' });

  await expectColumnKeptOverABlankLine(editor);
});

test('Arrow Down takes its column from where the caret was put after a press that moved nothing', async () => {
  const editor = await openPage();
  placeCaretAfter(editor, 'Trailing paragraph after the table.');
  const unmoved = caret(editor);
  await press(editor, DOWN, unmoved);

  await expectColumnKeptOverABlankLine(editor);
});

test('Arrow Down goes to the next line from the end of a line that ends in a tag', async () => {
  const editor = await openPage();
  placeCaretAfter(editor, 'Ends in a tag ');
  await press(editor, '{ArrowRight}', { collapsed: false });
  await press(editor, '{ArrowRight}', { collapsed: true });
  expect(editor.state.selection.$head.nodeBefore?.type.name).toBe('tag');
  const start = column(editor);

  await press(editor, DOWN, {
    block: 'Ends in a tag Line after the tag is longer.',
    line: 1,
    collapsed: true,
  });

  expect(Math.abs(column(editor) - start)).toBeLessThan(COLUMN_TOLERANCE_PX);
});

test('Arrow Down goes to the text below a line break that starts a table cell', async () => {
  const editor = await openPage();
  const block = 'After the leading break.';
  placeCaretAfter(editor, 'Leading break');
  await press(editor, '{ArrowRight}', { block, line: 0, lineBeforeCaret: '' });

  await press(editor, DOWN, { block, line: 1, collapsed: true });
});
