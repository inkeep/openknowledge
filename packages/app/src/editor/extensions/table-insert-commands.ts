import { type EditorState, TextSelection, type Transaction } from '@tiptap/pm/state';
import { addColumn, addRow, findTable, TableMap } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';

function tableRectAt(state: EditorState, tablePos: number) {
  const table = state.doc.nodeAt(tablePos);
  if (table?.type.name !== 'table') return null;
  const map = TableMap.get(table);
  return {
    map,
    tableStart: tablePos + 1,
    table,
    left: 0,
    top: 0,
    right: map.width,
    bottom: map.height,
  };
}

export function putCursorInNewCells(
  tr: Transaction,
  tableStart: number,
  axis: 'column' | 'row',
  at: number,
): Transaction {
  const map = TableMap.get(tr.doc.resolve(tableStart).parent);
  const added =
    axis === 'row'
      ? { left: 0, top: at, right: map.width, bottom: at + 1 }
      : { left: at, top: 0, right: at + 1, bottom: map.height };
  const firstCell = map.cellsInRect(added).at(0);
  if (firstCell === undefined) return tr;
  return tr.setSelection(TextSelection.near(tr.doc.resolve(tableStart + firstCell + 1)));
}

export function appendTableColumn(state: EditorState, tablePos: number): Transaction | null {
  const rect = tableRectAt(state, tablePos);
  if (!rect) return null;
  const { width } = rect.map;
  return putCursorInNewCells(addColumn(state.tr, rect, width), rect.tableStart, 'column', width);
}

export function appendTableRow(state: EditorState, tablePos: number): Transaction | null {
  const rect = tableRectAt(state, tablePos);
  if (!rect) return null;
  const { height } = rect.map;
  return putCursorInNewCells(addRow(state.tr, rect, height), rect.tableStart, 'row', height);
}

export function findTablePosFromDom(view: EditorView, tableDom: HTMLElement): number | null {
  if (!view.dom.contains(tableDom)) return null;
  let pos: number;
  try {
    pos = view.posAtDOM(tableDom, 0);
  } catch {
    return null;
  }
  if (pos < 0) return null;
  return findTable(view.state.doc.resolve(pos))?.pos ?? null;
}
