import { Extension } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import type { Node } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { bringsSomebodyElsesChange } from './switched-on-marks';
import { isTagWithoutName } from './tags-to-name';

const HOLDS_LINES = new Set(['doc', 'list', 'listItem', 'blockquote']);

const isBlank = ({ type, isTextblock, content, children }: Node): boolean =>
  isTextblock ? content.size === 0 : HOLDS_LINES.has(type.name) && children.every(isBlank);

export const ArrivalsInAnEmptyPage = Extension.create({
  name: 'arrivalsInAnEmptyPage',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction(transactions, before, { doc, selection, tr }) {
          if (!transactions.some(bringsSomebodyElsesChange)) return null;
          if (!isBlank(before.doc) || isBlank(doc)) return null;
          const { $from, empty } = selection;
          if (empty && $from.parent.children.every(isTagWithoutName)) return null;
          return tr.setSelection(new GapCursor(doc.resolve($from.before(1))));
        },
      }),
    ];
  },
});
