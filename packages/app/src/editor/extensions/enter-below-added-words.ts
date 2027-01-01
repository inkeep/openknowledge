import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, type Selection, TextSelection } from '@tiptap/pm/state';
import { AUTOLINK_BEFORE_MOVE_META } from '../gfm-autolink-plugin';
import { startsLine } from '../selection/marked-lines';
import { bringsSomebodyElsesChange } from './switched-on-marks';

const caretStoodAtEndOfLine = new PluginKey<boolean>('caretStoodAtEndOfLine');

function endOfLine({ $from }: Selection): number {
  const { parent, textOffset } = $from;
  let end = $from.pos;
  for (let index = $from.index(); index < parent.childCount; index++) {
    const { type, text, nodeSize } = parent.child(index);
    if (type.name === 'hardBreak') break;
    const passed = index === $from.index() ? textOffset : 0;
    const lineEnd = text?.slice(passed).search(/\r?\n/) ?? -1;
    if (lineEnd >= 0) return end + lineEnd;
    end += nodeSize - passed;
  }
  return end;
}

function isAtEndOfLine(selection: Selection): boolean {
  const { empty, from, $from } = selection;
  return empty && $from.parent.isTextblock && endOfLine(selection) === from;
}

function isBehindWordsOfItsLine({ $from }: Selection): boolean {
  return $from.parent.isTextblock && !startsLine($from);
}

function hasTheSameBehind({ $from: before }: Selection, { $from: after }: Selection): boolean {
  return before.end() - before.pos === after.end() - after.pos;
}

export const EnterBelowAddedWords = Extension.create({
  name: 'enterBelowAddedWords',

  addProseMirrorPlugins() {
    return [
      new Plugin<boolean>({
        key: caretStoodAtEndOfLine,
        state: {
          init: (_config, { selection }) => isAtEndOfLine(selection),
          apply(transaction, stoodAtEnd, before, after) {
            if (!transaction.docChanged && !transaction.selectionSet) return stoodAtEnd;
            if (isAtEndOfLine(after.selection)) return true;
            if (!stoodAtEnd || !transaction.docChanged || !after.selection.empty) return false;
            return bringsSomebodyElsesChange(transaction)
              ? isBehindWordsOfItsLine(after.selection)
              : hasTheSameBehind(before.selection, after.selection);
          },
        },
        props: {
          handleKeyDown(view, { key, altKey }) {
            const { doc, selection, storedMarks, tr } = view.state;
            if (key !== 'Enter' || altKey) return false;
            if (!caretStoodAtEndOfLine.getState(view.state)) return false;
            if (isAtEndOfLine(selection)) return false;
            const marks = storedMarks ?? selection.$from.marks();
            const behindTheirWords = TextSelection.create(doc, endOfLine(selection));
            view.dispatch(
              tr
                .setMeta(AUTOLINK_BEFORE_MOVE_META, true)
                .setSelection(behindTheirWords)
                .setStoredMarks(marks),
            );
            return false;
          },
        },
      }),
    ];
  },
});
