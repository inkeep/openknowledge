import { Extension } from '@tiptap/core';
import { Plugin, type Transaction } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';

export function bringsSomebodyElsesChange(transaction: Transaction): boolean {
  const root: Transaction = transaction.getMeta('appendedTransaction') ?? transaction;
  const sync = root.getMeta(ySyncPluginKey);
  return sync?.isChangeOrigin === true && !sync.isUndoRedoOperation;
}

export const SwitchedOnMarks = Extension.create({
  name: 'switchedOnMarks',

  addProseMirrorPlugins() {
    const { editor } = this;
    return [
      new Plugin({
        appendTransaction(transactions, oldState, newState) {
          const { storedMarks } = oldState;
          if (storedMarks === null || newState.storedMarks !== null) return null;
          // UPSTREAM(prosemirror-view@1.44.3): a state with stored marks ends a composition in progress
          if (editor.view.composing || !transactions.every(bringsSomebodyElsesChange)) return null;
          return newState.tr.setStoredMarks(storedMarks);
        },
      }),
    ];
  },
});
