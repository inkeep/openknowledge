import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { expect, test } from 'vitest';
import { serializeWysiwygSelection } from './edit-with-ai-selection.ts';
import { headlessEditor } from './headless-editor.test-helper';

function pageWith(markdown: string) {
  return headlessEditor({
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(markdown),
    extensions: sharedExtensions,
  });
}

test.each([
  { selected: 'two paragraphs', from: 1, to: 19, markdown: 'First **one**.\n\nSecond' },
  { selected: 'part of a paragraph', from: 7, to: 10, markdown: '**one**' },
  { selected: 'nothing', from: 3, to: 3, markdown: '' },
])('a selection of $selected is handed over as Markdown', ({ from, to, markdown }) => {
  const editor = pageWith('First **one**.\n\nSecond one.\n');
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)),
  );

  expect(serializeWysiwygSelection(editor)).toBe(markdown);
});

test('a selection of table cells is handed over as a table', () => {
  const editor = pageWith('| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n');
  const cells: number[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (node.type.spec.tableRole === 'cell') cells.push(pos);
  });
  const [first, , , last] = cells;
  if (first === undefined || last === undefined) throw new Error('The table did not parse');
  editor.view.dispatch(
    editor.state.tr.setSelection(CellSelection.create(editor.state.doc, first, last)),
  );

  const rows = serializeWysiwygSelection(editor).split('\n');
  expect(rows.map((row) => row.replace(/\s/g, ''))).toEqual(['|1|2|', '|-|-|', '|3|4|']);
});
