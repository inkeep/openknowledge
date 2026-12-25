import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import type { Editor } from '@tiptap/core';
import { CellSelection } from '@tiptap/pm/tables';
import { expect, test } from 'vitest';
import { headlessEditor } from '../headless-editor.test-helper';
import { buildAxisSelection } from '../table-controls/table-axis-selection';

const markdownManager = new MarkdownManager({ extensions: sharedExtensions });
const TASKS = `| Task | Owner | Status |
| --- | --- | --- |
| Prep | Ada |
| Draft |
| Plan | Dima | First |
| Break |
| Review | Dima | Third |
| Total |
`;

function openTasks(): Editor {
  return headlessEditor({ content: markdownManager.parse(TASKS), extensions: sharedExtensions });
}

function cellHolding(editor: Editor, text: string): number {
  let found = -1;
  editor.state.doc.descendants((node, position) => {
    if (node.type.spec.tableRole?.endsWith('cell') && node.textContent === text) found = position;
  });
  if (found < 0) throw new Error(`no cell reads "${text}"`);
  return found;
}

function select(editor: Editor, axis: 'row' | 'column', text: string): string[] {
  const selection = buildAxisSelection(editor.state.doc, cellHolding(editor, text) + 1, axis);
  if (!selection) throw new Error(`no ${axis} at "${text}"`);
  editor.view.dispatch(editor.state.tr.setSelection(selection));
  const selected: string[] = [];
  if (editor.state.selection instanceof CellSelection)
    editor.state.selection.forEachCell((cell) => selected.push(cell.textContent));
  return selected;
}

function rowsOf(editor: Editor): string[][] {
  const rows: string[][] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.spec.tableRole === 'row')
      rows.push(node.children.map((cell) => cell.textContent));
  });
  return rows;
}

test('the row handle of a short last row selects and deletes only that row', () => {
  const editor = openTasks();
  expect(select(editor, 'row', 'Total')).toEqual(['Total']);
  expect(editor.commands.deleteRow()).toBe(true);
  expect(rowsOf(editor)).toEqual([
    ['Task', 'Owner', 'Status'],
    ['Prep', 'Ada', ''],
    ['Draft', '', ''],
    ['Plan', 'Dima', 'First'],
    ['Break', '', ''],
    ['Review', 'Dima', 'Third'],
  ]);
});

test('deleting the first of two short rows keeps the header and the next row in place', () => {
  const editor = openTasks();
  expect(select(editor, 'row', 'Prep')).toEqual(['Prep', 'Ada']);
  expect(editor.commands.deleteRow()).toBe(true);
  expect(rowsOf(editor)).toEqual([
    ['Task', 'Owner', 'Status'],
    ['Draft', '', ''],
    ['Plan', 'Dima', 'First'],
    ['Break', '', ''],
    ['Review', 'Dima', 'Third'],
    ['Total', '', ''],
  ]);
});

test('inserting a row below a short row adds one full row there', () => {
  const editor = openTasks();
  select(editor, 'row', 'Break');
  expect(editor.commands.addRowAfter()).toBe(true);
  expect(rowsOf(editor)).toEqual([
    ['Task', 'Owner', 'Status'],
    ['Prep', 'Ada', ''],
    ['Draft', '', ''],
    ['Plan', 'Dima', 'First'],
    ['Break', '', ''],
    ['', '', ''],
    ['Review', 'Dima', 'Third'],
    ['Total', '', ''],
  ]);
});

test('the column handle selects and deletes only its column when rows are short', () => {
  const editor = openTasks();
  expect(select(editor, 'column', 'Third')).toEqual(['Status', 'First', 'Third']);
  expect(editor.commands.deleteColumn()).toBe(true);
  expect(rowsOf(editor)).toEqual([
    ['Task', 'Owner'],
    ['Prep', 'Ada'],
    ['Draft', ''],
    ['Plan', 'Dima'],
    ['Break', ''],
    ['Review', 'Dima'],
    ['Total', ''],
  ]);
});

test('inserting a column moves the values below a short row with their heading', () => {
  const editor = openTasks();
  select(editor, 'column', 'Third');
  expect(editor.commands.addColumnBefore()).toBe(true);
  expect(rowsOf(editor)).toEqual([
    ['Task', 'Owner', '', 'Status'],
    ['Prep', 'Ada', '', ''],
    ['Draft', '', '', ''],
    ['Plan', 'Dima', '', 'First'],
    ['Break', '', '', ''],
    ['Review', 'Dima', '', 'Third'],
    ['Total', '', '', ''],
  ]);
});
