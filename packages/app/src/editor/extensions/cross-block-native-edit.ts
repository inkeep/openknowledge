import { Extension } from '@tiptap/core';
import { NodeSelection, Plugin, type Selection, TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import { shownTextCaretFrom } from '../block-ux/keyboard-nav';
import { type HeldInput, replayIntoProseMirror } from '../rename-focus-held-input';
import { letGoOfNextBlock, startsLine } from '../selection/marked-lines';
import { emptyBodyCaret, insertParagraphAt } from '../selection/place-caret';
import { undoManagerOf } from '../undo-isolation';
import { chunkWrapperDecorationKey } from './chunk-wrapper-decoration';

function isLeftToTheBrowser(selection: Selection): boolean {
  if (selection.empty) return true;
  const { $from, $to } = selection;
  const coversTheLineAfterABreak =
    $from.nodeBefore !== null && startsLine($from) && $to.pos === $to.end();
  return selection instanceof TextSelection && $from.sameParent($to) && !coversTheLineAfterABreak;
}

const BACKSPACE: HeldInput = {
  kind: 'key',
  key: 'Backspace',
  code: 'Backspace',
  shiftKey: false,
  altKey: false,
};

function editorInputFor({ inputType, data }: InputEvent): HeldInput | null {
  if (inputType.startsWith('delete')) return BACKSPACE;
  return inputType === 'insertText' && data ? { kind: 'text', text: data } : null;
}

export function endsOnMissingCell(selection: CellSelection): boolean {
  return selection.$headCell.parent.type.name === 'table';
}

export function coversWholeTable(selection: CellSelection): boolean {
  return endsOnMissingCell(selection) || (selection.isRowSelection() && selection.isColSelection());
}

function deleteAcrossTabs(view: EditorView): void {
  const { selection, tr } = view.state;
  if (!(selection instanceof TextSelection) || selection.ranges.length === 1) return;
  tr.deleteSelection().setMeta(chunkWrapperDecorationKey, { releaseFresh: true });
  view.dispatch(tr);
  if (selection.$from.parent.inlineContent) return;
  const start = tr.mapping.map(selection.from, -1);
  const { doc } = view.state;
  const isAtEmptyLine = doc.nodeAt(start)?.isTextblock && doc.nodeAt(start)?.content.size === 0;
  if (isAtEmptyLine)
    view.dispatch(view.state.tr.setSelection(TextSelection.create(doc, start + 1)));
  else insertParagraphAt(view, start);
}

function placeCaretForTyping(view: EditorView): false {
  const { state } = view;
  const { selection, doc } = state;
  if (!view.editable || selection.empty) return false;
  if (selection instanceof TextSelection) {
    deleteAcrossTabs(view);
    const markedLines = letGoOfNextBlock(view.state);
    if (markedLines)
      view.dispatch(markedLines.setMeta(chunkWrapperDecorationKey, { releaseFresh: true }));
    return false;
  }
  let below = selection.to;
  let caret: Selection | null = null;
  if (selection instanceof CellSelection) {
    if (!coversWholeTable(selection)) return false;
    below = selection.$anchorCell.after(-1);
  } else if (selection instanceof NodeSelection && selection.node.isBlock) {
    const { node, from, to } = selection;
    const end = node.type.name === 'listItem' ? from + node.child(0).nodeSize : to - 1;
    const isWritable = !node.isLeaf && node.type.spec.tableRole !== 'table';
    if (node.type.name === 'jsxComponent') caret = emptyBodyCaret(view, from);
    if (!caret && isWritable) caret = shownTextCaretFrom(view, doc.resolve(end), -1);
  } else if (selection.toJSON().type !== 'nodeRange') return false;
  undoManagerOf(state)?.stopCapturing();
  if (caret && caret.from > selection.from) view.dispatch(state.tr.setSelection(caret));
  else insertParagraphAt(view, below);
  return false;
}

function clearMarkedLines(view: EditorView): boolean {
  const markedLines = letGoOfNextBlock(view.state);
  if (!markedLines) return false;
  markedLines.deleteSelection().setMeta(chunkWrapperDecorationKey, { releaseFresh: true });
  view.dispatch(markedLines.scrollIntoView());
  return true;
}

export const CrossBlockNativeEdit = Extension.create({
  name: 'crossBlockNativeEdit',

  addKeyboardShortcuts() {
    const beforeLineBreak = () => {
      const { view } = this.editor;
      if (clearMarkedLines(view)) return false;
      const { doc, selection } = view.state;
      placeCaretForTyping(view);
      const hasOpenedLine = view.state.doc !== doc;
      return hasOpenedLine && !(selection instanceof TextSelection);
    };
    return {
      Enter: ({ editor }) => clearMarkedLines(editor.view),
      'Shift-Enter': beforeLineBreak,
      'Mod-Enter': beforeLineBreak,
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleKeyPress: placeCaretForTyping,
          handleDOMEvents: {
            compositionstart: placeCaretForTyping,
            beforeinput: (view, event) => {
              if (!event.cancelable || isLeftToTheBrowser(view.state.selection)) return false;
              const input = editorInputFor(event);
              if (input === null) return false;
              event.preventDefault();
              replayIntoProseMirror(view, [input]);
              return true;
            },
          },
        },
      }),
    ];
  },
});
