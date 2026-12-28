import { Extension } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { Mapping } from '@tiptap/pm/transform';
import { isYSyncTransaction } from '../ysync-positions';

export const EmptiedHeading = Extension.create({
  name: 'emptiedHeading',

  addProseMirrorPlugins() {
    let isStartingToCompose = false;
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            // UPSTREAM(prosemirror-view@1.44.3): composing over several blocks first deletes them in its own transaction, before view.composing is true
            compositionstart() {
              isStartingToCompose = true;
              queueMicrotask(() => {
                isStartingToCompose = false;
              });
              return false;
            },
          },
        },
        appendTransaction(transactions, { selection: { $from, $to } }, state) {
          const wasSection =
            $from.parent.type.name === 'heading' &&
            $from.parentOffset === 0 &&
            !$from.sameParent($to) &&
            $to.parent.isTextblock &&
            $to.pos === $to.end();
          if (!wasSection || isStartingToCompose || transactions.some(isYSyncTransaction))
            return null;
          const change = new Mapping(transactions.flatMap(({ mapping }) => mapping.maps));
          const left = change.map($from.pos);
          const { parent } = state.doc.resolve(left);
          const isTakenOut = left === change.map($to.pos) && parent.content.size === 0;
          if (!isTakenOut || parent.type.name !== 'heading') return null;
          return state.tr.setBlockType(left, left, state.schema.nodes.paragraph);
        },
      }),
    ];
  },
});
