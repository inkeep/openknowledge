import { type EditorState, TextSelection, type Transaction } from '@tiptap/pm/state';
import type { CellSelection } from '@tiptap/pm/tables';

export const CELL_NODES: ReadonlySet<string> = new Set(['tableCell', 'tableHeader']);

export function isSelectionInTableCell(state: EditorState): boolean {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth--) {
    if (CELL_NODES.has($from.node(depth).type.name)) return true;
  }
  return false;
}

export function firstCellOf({ ranges }: CellSelection): number {
  return ranges.reduce((first, { $from }) => Math.min(first, $from.pos), ranges[0].$from.pos);
}

export function caretInFirstClearedCell(cells: CellSelection, tr: Transaction, start: number) {
  return TextSelection.near(tr.doc.resolve(tr.mapping.slice(start).map(firstCellOf(cells))));
}
