import { type Editor, Extension, isiOS, isMacOS } from '@tiptap/core';
import { Fragment, type Node as PmNode, type ResolvedPos } from '@tiptap/pm/model';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { NodeSelection, PluginKey, Selection, TextSelection } from '@tiptap/pm/state';
import { ReplaceAroundStep, ReplaceStep, StepMap } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { rememberAsMove, runAsMove } from '../move-history.ts';
import { isSomebodyElseIn, lastWrittenByOthers, noteWritingOfOthers } from '../others-on-page.ts';
import { writeBeforeDispatch, writeToSharedPage } from '../ysync-positions.ts';
import { listItemIntersectsSelection, normalizeList } from './list-editing-helpers.ts';
import { isInTabs } from './tab-selection.ts';

export const blockMoveAnnouncementKey = new PluginKey<'up' | 'down'>('blockMoveAnnouncement');

interface Swap {
  readonly start: number;
  readonly middle: number;
  readonly end: number;
}

type DispatchMove = (tr: Transaction, swap: Swap | null) => void;

function moveListItems(
  state: EditorState,
  dispatch: DispatchMove | undefined,
  direction: -1 | 1,
): boolean | null {
  const { selection, doc } = state;
  const { $from } = selection;
  let depth = $from.depth;
  while (depth > 0 && $from.node(depth).type.name !== 'list') depth--;
  if (depth === 0 || selection.to > $from.end(depth)) return null;
  const list = $from.node(depth);
  const listPos = $from.before(depth);
  let from = -1;
  let to = -1;
  list.forEach((item, offset) => {
    const pos = listPos + 1 + offset;
    const intersects = selection.empty
      ? pos <= selection.from && selection.from < pos + item.nodeSize
      : listItemIntersectsSelection(selection, pos, item.nodeSize);
    if (intersects) {
      if (from < 0) from = pos;
      to = pos + item.nodeSize;
    }
  });
  if (from < 0) return null;
  const adjacent = direction === -1 ? doc.resolve(from).nodeBefore : doc.resolve(to).nodeAfter;
  let target: number;
  let wrap = false;
  if (adjacent) {
    target = direction === -1 ? from - adjacent.nodeSize : to + adjacent.nodeSize;
  } else if (depth > 1 && $from.node(depth - 1).type.name === 'listItem') {
    target = direction === -1 ? $from.before(depth - 1) : $from.after(depth - 1);
  } else if (depth === 1) {
    const $edge = doc.resolve(direction === -1 ? listPos : listPos + list.nodeSize);
    const block = direction === -1 ? $edge.nodeBefore : $edge.nodeAfter;
    if (!block) return false;
    target = direction === -1 ? listPos - block.nodeSize : listPos + list.nodeSize + block.nodeSize;
    wrap = true;
  } else {
    return null;
  }
  if (!dispatch) return true;
  const moved = doc.slice(from, to).content;
  const content = wrap ? Fragment.from(list.copy(moved)) : moved;
  const tr = state.tr.deleteRange(from, to);
  const insertAt = tr.mapping.map(target);
  tr.insert(insertAt, content);
  const movedWholeList = to - from === list.content.size;
  if (!movedWholeList) normalizeList(tr, tr.mapping.map(listPos));
  if (!(wrap && movedWholeList)) {
    const $insert = tr.doc.resolve(insertAt);
    normalizeList(tr, wrap ? insertAt : $insert.before());
  }
  const offset = insertAt + (wrap ? 1 : 0) - from;
  tr.setSelection(
    selection instanceof NodeSelection
      ? NodeSelection.create(tr.doc, selection.from + offset)
      : TextSelection.create(tr.doc, selection.anchor + offset, selection.head + offset),
  );
  const isWholeBlock = wrap && movedWholeList;
  const [first, last] = isWholeBlock ? [listPos, listPos + list.nodeSize] : [from, to];
  const [start, middle, end] = direction === -1 ? [target, first, last] : [first, last, target];
  dispatch(tr.scrollIntoView(), adjacent || isWholeBlock ? { start, middle, end } : null);
  return true;
}

function markedBlocks({ doc, selection }: EditorState): { from: number; to: number } | null {
  const { $from, $to, to } = selection;
  if ($from.depth === 0) return selection instanceof NodeSelection ? selection : null;
  const first = { from: $from.before(1), to: $from.after(1) };
  if ($to.depth === 0 || to <= first.to) return first;
  const last = $to.before(1);
  const marksNothingInLast = Selection.findFrom(doc.resolve(last + 1), 1, true)?.from === to;
  return { from: first.from, to: marksNothingInLast ? last : $to.after(1) };
}

function endOfMovedText($behind: ResolvedPos): number | null {
  const { pos, nodeBefore, nodeAfter } = $behind;
  const text = Selection.findFrom($behind, -1, true);
  const endsInTab = text !== null && isInTabs(text.$to);
  if ((nodeBefore?.isLeaf || endsInTab) && nodeAfter?.type.name === 'paragraph') return pos + 1;
  return text === null || endsInTab ? null : text.to;
}

function moveSelection(
  { doc, selection }: EditorState,
  tr: Transaction,
  { from, to }: { from: number; to: number },
  offset: number,
): void {
  if (!(selection instanceof TextSelection)) {
    tr.setSelection(selection.map(tr.doc, StepMap.offset(offset)));
    return;
  }
  const isOneBlock = doc.nodeAt(from)?.nodeSize === to - from;
  const end =
    selection.to < to ? selection.to + offset : endOfMovedText(tr.doc.resolve(to + offset));
  const $start = tr.doc.resolve(selection.from + offset);
  if (isOneBlock || end === null) {
    tr.setSelection(TextSelection.near($start));
    return;
  }
  const $end = tr.doc.resolve(end);
  const isForward = selection.anchor < selection.head;
  tr.setSelection(TextSelection.between(isForward ? $start : $end, isForward ? $end : $start));
}

export function moveBlockUp(state: EditorState, dispatch: DispatchMove | undefined): boolean {
  const movedItems = moveListItems(state, dispatch, -1);
  if (movedItems !== null) return movedItems;
  const block = markedBlocks(state);
  if (!block) return false;

  const { from, to } = block;
  const above = state.doc.resolve(from).nodeBefore;
  if (!above) return false;
  if (!dispatch) return true;

  const moving = state.doc.slice(from, to).content;
  const tr = state.tr.replaceWith(from - above.nodeSize, to, moving.addToEnd(above));
  moveSelection(state, tr, block, -above.nodeSize);
  dispatch(tr.scrollIntoView(), { start: from - above.nodeSize, middle: from, end: to });
  return true;
}

export function moveBlockDown(state: EditorState, dispatch: DispatchMove | undefined): boolean {
  const movedItems = moveListItems(state, dispatch, 1);
  if (movedItems !== null) return movedItems;
  const block = markedBlocks(state);
  if (!block) return false;

  const { from, to } = block;
  const below = state.doc.resolve(to).nodeAfter;
  if (!below) return false;
  if (!dispatch) return true;

  const moving = state.doc.slice(from, to).content;
  const tr = state.tr.replaceWith(from, to + below.nodeSize, moving.addToStart(below));
  moveSelection(state, tr, block, below.nodeSize);
  dispatch(tr.scrollIntoView(), { start: from, middle: to, end: to + below.nodeSize });
  return true;
}

function setBrowserSelectionAnew({ dom }: EditorView): void {
  const selection = dom.ownerDocument.getSelection();
  if (!selection?.anchorNode || !selection.focusNode || !dom.contains(selection.focusNode)) return;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
}

const CURSOR = Number.POSITIVE_INFINITY;

function claimOfOthers(state: EditorState, from: number, to: number): number {
  return isSomebodyElseIn(state, from, to) ? CURSOR : lastWrittenByOthers(state, from, to);
}

function pageWithOnlyTheKeptSide(state: EditorState, { start, middle, end }: Swap): PmNode | null {
  const upper = claimOfOthers(state, start, middle);
  const lower = claimOfOthers(state, middle, end);
  if (upper === CURSOR && lower === CURSOR) return null;
  const [from, to] = upper > lower ? [middle, end] : [start, middle];
  return state.tr.delete(from, to).doc;
}

function dispatchKeepingWriters({ view }: Editor, direction: 'up' | 'down'): DispatchMove {
  return (tr, swap) => {
    const { state } = view;
    const between = swap && pageWithOnlyTheKeptSide(state, swap);
    runAsMove(state, () => {
      if (between) writeToSharedPage(state, [between, tr.doc]);
      view.dispatch(tr.setMeta(blockMoveAnnouncementKey, direction));
    });
    setBrowserSelectionAnew(view);
  };
}

function pageBetweenDrop(state: EditorState, transaction: Transaction): PmNode | null {
  const [taken, put] = transaction.steps;
  if (!(taken instanceof ReplaceStep && put instanceof ReplaceStep)) return null;
  const { from, to, slice } = taken;
  const $from = state.doc.resolve(from);
  const isMove = slice.size === 0 && put.from === put.to && put.from !== from;
  if ($from.parent.inlineContent || !isMove) return null;
  const isMovedUp = put.from < from;
  const target = isMovedUp ? put.from : put.from + to - from;
  const passed = isMovedUp ? { start: target, end: from } : { start: to, end: target };
  const passesOneBlock = state.doc.nodeAt(passed.start)?.nodeSize === passed.end - passed.start;
  const isAmongItsSiblings = $from.sameParent(state.doc.resolve(target));
  if (!passesOneBlock || !isAmongItsSiblings) return transaction.docs[1];
  const swap = isMovedUp
    ? { start: target, middle: from, end: to }
    : { start: from, middle: to, end: target };
  return pageWithOnlyTheKeptSide(state, swap);
}

function holdsKeyAtPageEdge({ state }: Editor): boolean {
  return !isMacOS() && !isiOS() && markedBlocks(state) !== null;
}

export const BlockMover = Extension.create({
  name: 'blockMover',

  dispatchTransaction({ transaction, next }) {
    const { state } = this.editor;
    if (transaction.getMeta('uiEvent') !== 'drop') {
      const keepsContent = transaction.steps.some((step) => step instanceof ReplaceAroundStep);
      if (keepsContent) rememberAsMove(state, () => next(transaction));
      else next(transaction);
      return;
    }
    runAsMove(state, () => {
      const between = pageBetweenDrop(state, transaction);
      if (between) writeBeforeDispatch(state, transaction, between);
      next(transaction);
    });
  },

  onTransaction: ({ transaction }) => noteWritingOfOthers(transaction),

  addKeyboardShortcuts() {
    return {
      'Mod-Shift-ArrowUp': ({ editor }) =>
        moveBlockUp(editor.state, dispatchKeepingWriters(editor, 'up')) ||
        holdsKeyAtPageEdge(editor),
      'Mod-Shift-ArrowDown': ({ editor }) =>
        moveBlockDown(editor.state, dispatchKeepingWriters(editor, 'down')) ||
        holdsKeyAtPageEdge(editor),
    };
  },
});
