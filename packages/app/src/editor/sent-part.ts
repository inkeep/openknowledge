import type { Editor, EditorEvents } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import type { Node } from '@tiptap/pm/model';
import { type EditorState, Selection, type Transaction } from '@tiptap/pm/state';

export const SENT_PART_TAKEN_OUT = 'sentPartTakenOut';

function changesBefore(position: number, transactions: readonly Transaction[]): boolean {
  let changed = false;
  for (const { mapping } of transactions)
    for (const map of mapping.maps)
      map.forEach((from) => {
        if (from < position) changed = true;
      });
  return changed;
}

const WORD_OR_INDENTED_LINE = /(?<=\n)[^\S\n]*\S|\S/;

function firstWordAfter(position: number, doc: Node): number | null {
  let found: number | null = null;
  doc.nodesBetween(position, doc.content.size, (node, start) => {
    if (found !== null) return false;
    if (node.isText) {
      const skipped = Math.max(position - start, 0);
      const word = node.text?.slice(skipped).search(WORD_OR_INDENTED_LINE) ?? -1;
      if (word !== -1) found = start + skipped + word;
    } else if (node.isInline && node.type.name !== 'hardBreak') found = start;
    return true;
  });
  return found;
}

function onlyAfter(position: number, state: EditorState): Transaction | null {
  const transaction = state.tr.setMeta('addToHistory', false).setMeta(SENT_PART_TAKEN_OUT, true);
  const start = firstWordAfter(position, state.doc);
  if (start === null) return transaction.delete(0, state.doc.content.size);
  const $start = state.doc.resolve(start);
  transaction.delete($start.start(), start);
  for (let depth = $start.depth - 1; depth >= 0; depth -= 1) {
    if (!$start.node(depth).canReplace(0, $start.index(depth))) return null;
    transaction.delete($start.start(depth), $start.before(depth + 1));
  }
  return transaction;
}

export function followSentPart(editor: Editor, beforeTakingOut?: () => void) {
  let end = Selection.atEnd(editor.state.doc).to;
  editor.commands.setTextSelection(end);
  editor.view.dispatch(closeHistory(editor.state.tr));
  let intact = true;
  let due = false;
  const takeOut = (): boolean => {
    if (editor.isDestroyed) return false;
    due = intact && editor.view.composing;
    if (due) return false;
    stop();
    const transaction = intact ? onlyAfter(end, editor.state) : null;
    if (transaction !== null) {
      beforeTakingOut?.();
      editor.view.dispatch(transaction);
    }
    return true;
  };
  const follow = ({ transaction, appendedTransactions }: EditorEvents['transaction']) => {
    if (transaction.getMeta(SENT_PART_TAKEN_OUT)) end = transaction.mapping.map(end);
    else if (changesBefore(end, [transaction, ...appendedTransactions])) intact = false;
    if (due) takeOut();
  };
  const stop = () => {
    editor.off('transaction', follow);
  };
  editor.on('transaction', follow);
  return { takeOut, stop };
}
