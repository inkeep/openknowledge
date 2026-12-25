import { beforeEach, expect, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { centerOf, openTableEditor, type TableEditor } from './table-editor.test-helper';

const TASKS = `| Task | Owner | Status |
| --- | --- | --- |
| Prep | Ada |
| Plan | Dima | First |
| Break |
| Build | Dima | Second |
| Review | Dima | Third |
| Total |
`;

beforeEach(() => page.viewport(1000, 700));

const openTasks = () => openTableEditor(TASKS, { width: 900, height: 600 });
const textOf = (table: TableEditor) =>
  table.rows().map((row) => Array.from(row.cells, (cell) => cell.textContent));
const selectedText = (table: TableEditor) => table.selected().map((cell) => cell.textContent);

function dragAcross(from: Element, to: Element) {
  return commands.mouse([{ to: centerOf(from) }, 'down', { to: centerOf(to), steps: 6 }, 'up']);
}

function moveClipboard(table: TableEditor, type: 'cut' | 'copy' | 'paste', data: DataTransfer) {
  table.editor.view.dom.dispatchEvent(
    new ClipboardEvent(type, { clipboardData: data, bubbles: true, cancelable: true }),
  );
}

test('Tab from the last cell of a short last row starts a full new row', async () => {
  const table = await openTasks();
  await userEvent.click(table.cell(6));
  await userEvent.keyboard('{Tab}Next');
  expect(textOf(table).slice(-2)).toEqual([
    ['Total', '', ''],
    ['Next', '', ''],
  ]);
});

test('Shift with an arrow key steps over missing cells, and Cut then empties only the selected ones', async () => {
  const table = await openTasks();
  await dragAcross(table.cell(2, 1), table.cell(2, 2));
  await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}');
  expect(selectedText(table)).toEqual(['Dima', 'First', 'Dima', 'Second']);
  await userEvent.keyboard('{Shift>}{ArrowDown}{ArrowDown}{/Shift}');
  moveClipboard(table, 'cut', new DataTransfer());
  await expect
    .poll(() => textOf(table))
    .toEqual([
      ['Task', 'Owner', 'Status'],
      ['Prep', 'Ada', ''],
      ['Plan', '', ''],
      ['Break', '', ''],
      ['Build', '', ''],
      ['Review', '', ''],
      ['Total', '', ''],
    ]);
});

test('Shift with an arrow key toward a missing cell keeps the selection', async () => {
  const table = await openTasks();
  await dragAcross(table.cell(2), table.cell(3));
  await userEvent.keyboard('{Shift>}{ArrowRight}{/Shift}');
  expect(selectedText(table)).toEqual(['Plan', 'Break']);
});

test('cells cut across a short row come back in place when pasted', async () => {
  const table = await openTasks();
  const clipboard = new DataTransfer();
  await dragAcross(table.cell(2, 1), table.cell(5, 2));
  moveClipboard(table, 'cut', clipboard);
  expect(clipboard.getData('text/plain')).toBe('Dima\tFirst\n\t\nDima\tSecond\nDima\tThird');
  expect(clipboard.getData('text/html')).not.toContain('Owner');
  expect(textOf(table)).toEqual([
    ['Task', 'Owner', 'Status'],
    ['Prep', 'Ada', ''],
    ['Plan', '', ''],
    ['Break', '', ''],
    ['Build', '', ''],
    ['Review', '', ''],
    ['Total', '', ''],
  ]);

  await dragAcross(table.cell(2, 1), table.cell(5, 2));
  moveClipboard(table, 'paste', clipboard);
  await expect
    .poll(() => textOf(table))
    .toEqual([
      ['Task', 'Owner', 'Status'],
      ['Prep', 'Ada', ''],
      ['Plan', 'Dima', 'First'],
      ['Break', '', ''],
      ['Build', 'Dima', 'Second'],
      ['Review', 'Dima', 'Third'],
      ['Total', '', ''],
    ]);
});

test('cells pasted across a short row leave the columns beside them alone', async () => {
  const table = await openTasks();
  const clipboard = new DataTransfer();
  await dragAcross(table.cell(4, 1), table.cell(5, 2));
  moveClipboard(table, 'copy', clipboard);
  await dragAcross(table.cell(2, 0), table.cell(4, 1));
  moveClipboard(table, 'paste', clipboard);
  await expect
    .poll(() => textOf(table))
    .toEqual([
      ['Task', 'Owner', 'Status'],
      ['Prep', 'Ada', ''],
      ['Dima', 'Second', 'First'],
      ['Dima', 'Third', ''],
      ['Dima', 'Second', 'Second'],
      ['Review', 'Dima', 'Third'],
      ['Total', '', ''],
    ]);
});
