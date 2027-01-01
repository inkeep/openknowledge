import type { Node as TiptapNode } from '@tiptap/core';
import {
  type EditorState,
  Plugin,
  type Selection,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state';
import {
  CellSelection,
  cellAround,
  inSameTable,
  TableMap,
  tableEditingKey,
} from '@tiptap/pm/tables';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import type { RelativePosition, UndoManager } from 'yjs';
import { pastedCellsKey, rectOfPastedCells } from '../clipboard/pasted-cells';
import { caretAfterBlock } from '../selection/place-caret';
import { firstCellOf } from '../table-cell-context';
import { undoManagerOf } from '../undo-isolation';
import {
  type SelectionPlace,
  toAbsolutePosition,
  toRelativePosition,
  ySyncPositions,
} from '../ysync-positions';
import { coversWholeTable } from './cross-block-native-edit';

type HistoryStep = UndoManager['undoStack'][number];

interface CellsPlace extends SelectionPlace {
  readonly size: string;
  readonly wholeTable: RelativePosition | null;
  readonly isByMenu: boolean;
}

export const MARKED_BY_MENU = 'tableCellsMarkedByMenu';

function sizeOf({ $anchorCell, $headCell }: CellSelection): string {
  const start = $anchorCell.start(-1);
  const { left, right, top, bottom } = TableMap.get($anchorCell.node(-1)).rectBetween(
    $anchorCell.pos - start,
    $headCell.pos - start,
  );
  return `${right - left} x ${bottom - top}`;
}

function placeOf(
  state: EditorState,
  selection: Selection | null,
  isByMenu = false,
): CellsPlace | undefined {
  const sync = ySyncPositions(state);
  if (!sync || !(selection instanceof CellSelection)) return undefined;
  const { $anchorCell, $headCell } = selection;
  return {
    anchor: toRelativePosition(sync, $anchorCell.pos + 1),
    head: toRelativePosition(sync, $headCell.pos + 1),
    size: sizeOf(selection),
    wholeTable: coversWholeTable(selection)
      ? toRelativePosition(sync, $anchorCell.start(-1))
      : null,
    isByMenu,
  };
}

function pastedCellsIn(state: EditorState): CellSelection | null {
  const rows = pastedCellsKey.getState(state);
  const rect = rows && rectOfPastedCells(state, rows);
  if (!rect) return null;
  const { map, tableStart, top, left, bottom, right } = rect;
  const cellAt = (row: number, column: number) => tableStart + map.map[row * map.width + column];
  return CellSelection.create(state.doc, cellAt(top, left), cellAt(bottom - 1, right - 1));
}

function wholeTableAt({ doc }: EditorState, pos: number | null): CellSelection | null {
  const $start = pos === null ? null : doc.resolve(pos);
  if ($start?.parent.type.spec.tableRole !== 'table') return null;
  const { map } = TableMap.get($start.parent);
  return CellSelection.create(doc, $start.start() + map[0], $start.start() + map[map.length - 1]);
}

function selectionAt(state: EditorState, place: CellsPlace): Selection | null {
  const { doc, selection } = state;
  const sync = ySyncPositions(state);
  if (!sync) return null;
  const anchorPos = toAbsolutePosition(sync, place.anchor);
  const headPos = toAbsolutePosition(sync, place.head);
  const anchor = anchorPos === null ? null : cellAround(doc.resolve(anchorPos));
  const head = headPos === null ? null : cellAround(doc.resolve(headPos));
  const cells =
    anchor && head && inSameTable(anchor, head) ? new CellSelection(anchor, head) : null;
  if (place.wholeTable && !(cells && coversWholeTable(cells))) {
    return wholeTableAt(state, toAbsolutePosition(sync, place.wholeTable));
  }
  if (!place.wholeTable && cells && sizeOf(cells) !== place.size)
    return TextSelection.near(doc.resolve(firstCellOf(cells)));
  if (cells || (anchorPos !== null && headPos !== null)) return cells;
  const cell = cellAround(selection.$head);
  if (headPos === null && cell) return caretAfterBlock(doc.resolve(cell.after(-1)));
  return selection.empty ? null : TextSelection.near(selection.$head);
}

function firstOf(state: EditorState, cells: CellSelection): Selection {
  return TextSelection.near(state.doc.resolve(cells.$anchorCell.pos + 1));
}

function syncedCellSelection(): Plugin {
  const saved = new WeakMap<HistoryStep, CellsPlace>();
  let marked: CellsPlace | undefined;
  let pasted: CellsPlace | undefined;
  let beforeEdit: CellsPlace | undefined;
  let isByMenu = false;
  return new Plugin({
    view(view) {
      const history = undoManagerOf(view.state);
      const remember = ({ stackItem, origin }: { stackItem: HistoryStep; origin: unknown }) => {
        if (beforeEdit && (origin === ySyncPluginKey || origin === history))
          saved.set(stackItem, beforeEdit);
      };
      history?.on('stack-item-added', remember);
      return {
        update({ state }, previous) {
          const wasMarked = marked ?? pasted;
          if (state.selection !== previous.selection)
            marked = placeOf(state, state.selection, isByMenu);
          if (pastedCellsKey.getState(state) !== pastedCellsKey.getState(previous))
            pasted = wasMarked && placeOf(state, pastedCellsIn(state));
        },
        destroy() {
          history?.off('stack-item-added', remember);
        },
      };
    },
    appendTransaction([tr], _, state) {
      if (tr.getMeta('appendedTransaction')) return null;
      if (!tr.getMeta(ySyncPluginKey)?.isChangeOrigin) {
        if (tr.selectionSet) isByMenu = tr.getMeta(MARKED_BY_MENU) === true;
        beforeEdit = (tr.getMeta(pastedCellsKey) && pasted) || marked;
        return null;
      }
      const step = undoManagerOf(state)?.currStackItem;
      const place = step ? saved.get(step) : marked;
      beforeEdit = (step && place && pasted) || marked;
      const selection = place && selectionAt(state, place);
      if (!selection) return null;
      if (step) isByMenu = false;
      const isMenuUndone = step && place.isByMenu && selection instanceof CellSelection;
      return state.tr.setSelection(isMenuUndone ? firstOf(state, selection) : selection);
    },
  });
}

function roundStartedBySync(transactions: readonly Transaction[]): boolean {
  const first = transactions[0];
  if (first === undefined) return false;
  const root: Transaction = first.getMeta('appendedTransaction') ?? first;
  return root.getMeta(ySyncPluginKey)?.isChangeOrigin === true;
}

function squaringOnlyLocalEdits(plugin: Plugin): Plugin {
  const appendTransaction = plugin.spec.appendTransaction;
  if (plugin.spec.key !== tableEditingKey || appendTransaction === undefined) return plugin;
  return new Plugin({
    ...plugin.spec,
    appendTransaction: (transactions, oldState, newState) =>
      roundStartedBySync(transactions)
        ? null
        : appendTransaction.call(plugin, transactions, oldState, newState),
  });
}

export function keepingSyncedTableShape(table: TiptapNode): TiptapNode {
  return table.extend({
    addProseMirrorPlugins() {
      return [...(this.parent?.() ?? []).map(squaringOnlyLocalEdits), syncedCellSelection()];
    },
  });
}
