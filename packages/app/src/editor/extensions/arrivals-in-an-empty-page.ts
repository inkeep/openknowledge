import { Extension } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import type { Node } from '@tiptap/pm/model';
import { AllSelection, Plugin } from '@tiptap/pm/state';
import { bringsSomebodyElsesChange } from './switched-on-marks';

const isBlank = (page: Node): boolean =>
  page.children.every(({ type, content }) => type.name === 'paragraph' && content.size === 0);

export const ArrivalsInAnEmptyPage = Extension.create({
  name: 'arrivalsInAnEmptyPage',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        appendTransaction(transactions, before, { doc, selection, tr }) {
          if (!(selection instanceof AllSelection)) return null;
          if (!transactions.some(bringsSomebodyElsesChange)) return null;
          if (!isBlank(before.doc) || isBlank(doc)) return null;
          return tr.setSelection(new GapCursor(doc.resolve(0)));
        },
      }),
    ];
  },
});
