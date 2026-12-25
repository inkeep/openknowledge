import { commentMentionToken } from '@inkeep/openknowledge-core/comments-api';
import { cellAround } from '@tiptap/pm/tables';
import { assert, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { setCommentsAvailable } from '@/comments/provider';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { __resetMentionDirectoryForTests } from '../mentions/mention-discovery';
import { openTableEditor, type TableEditor } from './table-editor.test-helper';

const TALL_CELL = ['Tall', 'cell', 'with', 'five', 'lines'].join('<br>');
const ALEX = 'usr_tablecell001';

const MARKDOWN = `Paragraph before the table.

| Pattern | Decision | Owner |
| - | - | - |
| First ${TALL_CELL} | Middle of first | End of first |
| Second ${TALL_CELL} | | <@${ALEX}> |
| Third ${TALL_CELL} |  | End of third |
| Last ${TALL_CELL} | Middle of last | End of last |

Paragraph after the table.
`;

beforeEach(() => page.viewport(1000, 900));

async function clickBelowContent(cell: HTMLTableCellElement) {
  const content = cell.lastElementChild;
  assert(content, 'the cell shows its content');
  const box = cell.getBoundingClientRect();
  const bottom = content.getBoundingClientRect().bottom;
  expect(box.bottom - bottom).toBeGreaterThan(24);
  await userEvent.click(cell, {
    position: { x: box.width / 2 - cell.clientLeft, y: bottom - box.top - cell.clientTop + 12 },
  });
}

function caret({ editor, rows }: TableEditor) {
  const { $head, empty } = editor.state.selection;
  const $cell = cellAround($head);
  assert($cell?.nodeAfter, 'the caret is in a cell');
  const dom = editor.view.nodeDOM($cell.pos);
  const row = rows().findIndex((candidate) => candidate.contains(dom));
  let atEnd = $head.parentOffset === $head.parent.content.size;
  for (let depth = $head.depth; depth > $cell.depth + 1; depth--)
    atEnd &&= $head.index(depth - 1) === $head.node(depth - 1).childCount - 1;
  return { row, column: $cell.index(), atEnd, empty };
}

test('text typed after a click below the content of a cell lands at the end of that cell', async () => {
  const table = await openTableEditor(MARKDOWN, { width: 900, height: 800 });
  for (const { row, column, reads } of [
    { row: 1, column: 1, reads: 'Middle of first typed' },
    { row: 1, column: 2, reads: 'End of first typed' },
    { row: 3, column: 1, reads: ' typed' },
    { row: 4, column: 2, reads: 'End of last typed' },
  ]) {
    await clickBelowContent(table.cell(row, column));
    await userEvent.keyboard(' typed');
    await expect.poll(() => table.cell(row, column).textContent).toBe(reads);
  }
});

test('a click below a list or a mention that ends a cell puts the caret after it', async ({
  onTestFinished,
}) => {
  setBrowserBrainId('project-table-mentions');
  setCommentsAvailable(true);
  onTestFinished(() => {
    vi.unstubAllGlobals();
    setBrowserBrainId(null);
    setCommentsAvailable(false);
    __resetMentionDirectoryForTests();
  });
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input instanceof Request ? input.url : input).endsWith('/comments/mention-candidates')
      ? Response.json({
          candidates: [
            {
              userId: ALEX,
              displayName: 'Alex Example',
              email: null,
              mentionToken: commentMentionToken(ALEX),
            },
          ],
          people: [{ userId: ALEX, displayName: 'Alex Example', removed: false }],
        })
      : beneath(input, init),
  );
  const table = await openTableEditor(MARKDOWN, { width: 900, height: 800 });
  await expect.poll(() => table.cell(2, 2).textContent).toBe('Alex Example');
  await clickBelowContent(table.cell(2, 2));
  expect(caret(table)).toEqual({ row: 2, column: 2, atEnd: true, empty: true });

  await userEvent.click(table.cell(1, 2));
  expect(table.editor.commands.toggleBulletList()).toBe(true);
  expect(table.cell(1, 2).querySelector('ul > li')?.textContent).toBe('End of first');
  table.editor.commands.setTextSelection(1);
  await clickBelowContent(table.cell(1, 2));
  expect(caret(table)).toEqual({ row: 1, column: 2, atEnd: true, empty: true });
});
