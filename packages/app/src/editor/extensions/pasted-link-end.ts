import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';

export const PastedLinkEnd = Extension.create({
  name: 'pastedLinkEnd',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction(transactions, _oldState, newState) {
          if (!transactions.some((tr) => tr.getMeta('paste'))) return null;
          const { $from } = newState.selection;
          const { link, code } = newState.schema.marks;
          const pasted = link.isInSet($from.marks());
          if (!pasted || pasted.isInSet($from.nodeAfter?.marks ?? [])) return null;
          return newState.tr.removeStoredMark(link).removeStoredMark(code);
        },
      }),
    ];
  },
});
