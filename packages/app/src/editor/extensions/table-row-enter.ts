import { Extension } from '@tiptap/core';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { TextSelection } from '@tiptap/pm/state';
import { addRow, cellAround, fixTables, TableMap } from '@tiptap/pm/tables';

export function tableEnterDown(
  state: EditorState,
  key: 'Enter' | 'Tab' = 'Enter',
): Transaction | null {
  const { selection } = state;
  if (!(selection instanceof TextSelection)) return null;
  const $cell = cellAround(selection.$from);
  if (!$cell) return null;

  const table = $cell.node(-1);
  const tableStart = $cell.start(-1);
  const map = TableMap.get(table);
  const rect = map.findCell($cell.pos - tableStart);

  if (key === 'Tab') {
    const lastCell = rect.bottom === map.height && $cell.index() === $cell.parent.childCount - 1;
    if (!lastCell || rect.right === map.width) return null;
  }

  if (rect.bottom === map.height) {
    const tr = addRow(
      state.tr,
      { map, tableStart, table, left: 0, top: 0, right: map.width, bottom: map.height },
      map.height,
    );
    const tableAfter = tr.doc.nodeAt(tableStart - 1);
    if (!tableAfter) return null;
    const mapAfter = TableMap.get(tableAfter);
    const column = key === 'Tab' ? 0 : rect.left;
    const newCellPos = tableStart + mapAfter.positionAt(map.height, column, tableAfter);
    tr.setSelection(TextSelection.near(tr.doc.resolve(newCellPos + 1)));
    return tr.scrollIntoView();
  }

  const belowOffset = map.positionAt(rect.bottom, rect.left, table);
  const belowCell = table.nodeAt(belowOffset);
  if (!belowCell) return squaredThenDown(state);
  const belowPos = tableStart + belowOffset;
  const tr = state.tr;
  tr.setSelection(TextSelection.near(tr.doc.resolve(belowPos + belowCell.nodeSize - 1), -1));
  return tr.scrollIntoView();
}

function squaredThenDown(state: EditorState): Transaction | null {
  const squared = fixTables(state);
  if (!squared) return null;
  const moved = tableEnterDown(state.apply(squared));
  if (!moved) return squared;
  for (const step of moved.steps) squared.step(step);
  squared.setSelection(
    TextSelection.create(squared.doc, moved.selection.anchor, moved.selection.head),
  );
  return squared.scrollIntoView();
}

export const TableRowEnter = Extension.create({
  name: 'tableRowEnter',

  addKeyboardShortcuts() {
    const moveDown = (key: 'Enter' | 'Tab') => {
      const tr = tableEnterDown(this.editor.state, key);
      if (!tr) return false;
      this.editor.view.dispatch(tr);
      return true;
    };
    return {
      Enter: () => moveDown('Enter'),
      Tab: () => moveDown('Tab'),
    };
  },
});
