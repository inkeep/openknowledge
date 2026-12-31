/**
 * At equal priority the later-registered extension's key handler runs first, which is the whole
 * delivery mechanism — no priority escalation, so suggestion-layer plugins (slash command,
 * tag/wiki-link at the 200 band, precedent #structural-keyboard-contract) keep their Enter/Tab precedence untouched.
 */

import { type Editor, Extension } from '@tiptap/core';
import { listHelpers } from '@tiptap/extension-list';
import { joinTextblockBackward, joinTextblockForward } from '@tiptap/pm/commands';
import type { Node as PmNode, ResolvedPos } from '@tiptap/pm/model';
import {
  type EditorState,
  NodeSelection,
  Selection,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state';

function listItemDepth($pos: ResolvedPos): number | null {
  for (let d = $pos.depth; d > 0; d--) {
    if ($pos.node(d).type.name === 'listItem') return d;
  }
  return null;
}

function itemContainsSublist(item: PmNode): boolean {
  let found = false;
  item.descendants((child) => {
    if (found) return false;
    if (child.type.name === 'list') found = true;
    return !found;
  });
  return found;
}

function cursorOf(state: EditorState): ResolvedPos | null {
  const { selection } = state;
  return selection instanceof TextSelection ? selection.$cursor : null;
}

function previousItemAtStart(state: EditorState): PmNode | null {
  const $cursor = cursorOf(state);
  if ($cursor?.parentOffset !== 0) return null;
  const li = listItemDepth($cursor);
  if (li === null || $cursor.depth !== li + 1 || $cursor.index(li) !== 0) return null;
  const itemIndex = $cursor.index(li - 1);
  return itemIndex === 0 ? null : $cursor.node(li - 1).child(itemIndex - 1);
}

function nextListItemDepthAfter($cursor: ResolvedPos, li: number): number | null {
  for (let d = li - 1; d >= 0; d--) {
    const parent = $cursor.node(d);
    const idx = $cursor.index(d);
    if (idx < parent.childCount - 1) {
      let node = parent.child(idx + 1);
      let depth = d + 1;
      while (node.type.name === 'list' && node.firstChild) {
        node = node.firstChild;
        depth += 1;
      }
      return node.type.name === 'listItem' ? depth : null;
    }
  }
  return null;
}

function isNestedBoundaryDelete(state: EditorState): boolean {
  const $cursor = cursorOf(state);
  if (!$cursor || $cursor.parentOffset !== $cursor.parent.content.size) return false;
  const li = listItemDepth($cursor);
  if (li === null) return false;
  for (let d = $cursor.depth; d > li; d--) {
    if ($cursor.index(d - 1) !== $cursor.node(d - 1).childCount - 1) return false;
  }
  const nextDepth = nextListItemDepthAfter($cursor, li);
  return nextDepth !== null && nextDepth < li;
}

interface Range {
  readonly from: number;
  readonly to: number;
}

function isEmptyTask(item: PmNode): boolean {
  return item.attrs.checked !== null && item.childCount === 1 && item.child(0).content.size === 0;
}

function emptyTaskAround($pos: ResolvedPos): Range | null {
  const item = listItemDepth($pos);
  if (item === null || !isEmptyTask($pos.node(item))) return null;
  const depth = $pos.node(item - 1).childCount > 1 ? item : item - 1;
  const index = $pos.index(depth - 1);
  return $pos.node(depth - 1).canReplace(index, index + 1)
    ? { from: $pos.before(depth), to: $pos.after(depth) }
    : null;
}

function emptyTaskAbove(state: EditorState): Range | null {
  const $cursor = cursorOf(state);
  if ($cursor?.parentOffset !== 0 || $cursor.parent.content.size === 0) return null;
  const startsItem = $cursor.node(-1).type.name === 'listItem' && $cursor.index(-1) === 0;
  let end = startsItem ? $cursor.before(-1) : $cursor.before();
  let above = state.doc.resolve(end).nodeBefore;
  if (above?.type.name !== 'listItem' && above?.type.name !== 'list') return null;
  while (above && !above.isTextblock && !above.type.spec.isolating) {
    above = above.lastChild;
    end -= 1;
  }
  return above?.isTextblock ? emptyTaskAround(state.doc.resolve(end - 1)) : null;
}

function emptyTaskAtCursor(state: EditorState): Range | null {
  const $cursor = cursorOf(state);
  const task = $cursor && emptyTaskAround($cursor);
  const next = task && Selection.findFrom(state.doc.resolve(task.to), 1);
  return next?.$from.parent.content.size ? task : null;
}

function goBackToItemEndingInBlock(state: EditorState): Transaction | null {
  const $cursor = cursorOf(state);
  if ($cursor?.parentOffset !== 0) return null;
  const isEmptyLine = $cursor.parent.content.size === 0;
  const holder = $cursor.node(-1);
  const isEmptyItem = isEmptyLine && holder.type.name === 'listItem' && holder.childCount === 1;
  const depth = isEmptyItem ? $cursor.depth - 1 : $cursor.depth;
  let end = $cursor.before(depth);
  let above = state.doc.resolve(end).nodeBefore;
  if (above?.type.name !== 'list' && above?.type.name !== 'listItem') return null;
  while (above?.type.name === 'list' || above?.type.name === 'listItem') {
    above = above.lastChild;
    end -= 1;
  }
  if (!above || above.isTextblock || above.type.name === 'blockquote') return null;
  const { tr } = state;
  const block = end - above.nodeSize;
  if (isEmptyLine) tr.delete($cursor.before(depth), $cursor.after(depth));
  const label = isEmptyLine ? Selection.findFrom(tr.doc.resolve(block), -1, true) : null;
  return tr.setSelection(label ?? NodeSelection.create(tr.doc, block)).scrollIntoView();
}

function takeBackInputRule(editor: Editor): boolean {
  const { state } = editor;
  const applied = state.plugins.find(({ spec }) => spec.isInputRules)?.getState(state);
  if (applied?.text !== '\n') return editor.commands.undoInputRule();
  const { from } = applied;
  return editor
    .chain()
    .undoInputRule()
    .command(({ tr }) => {
      tr.setSelection(TextSelection.create(tr.doc, from)).delete(from, from + 1);
      return true;
    })
    .run();
}

export const ListBoundaryMerge = Extension.create({
  name: 'listBoundaryMerge',

  addKeyboardShortcuts() {
    const takeOut = (emptyTask: Range | null) =>
      emptyTask !== null &&
      this.editor.commands.command(({ tr }) => {
        tr.delete(emptyTask.from, emptyTask.to).scrollIntoView();
        return true;
      });
    const backspace = () => {
      const { editor } = this;
      if (takeBackInputRule(editor)) return true;
      if (takeOut(emptyTaskAbove(editor.state))) return true;
      const backToItem = goBackToItemEndingInBlock(editor.state);
      if (backToItem) {
        editor.view.dispatch(backToItem);
        return true;
      }
      const previousItem = previousItemAtStart(editor.state);
      if (!previousItem) return listHelpers.handleBackspace(editor, 'listItem', ['list']);
      if (!itemContainsSublist(previousItem)) return editor.commands.joinItemBackward();
      return joinTextblockBackward(editor.state, editor.view.dispatch);
    };
    const forwardDelete = () => {
      const { editor } = this;
      if (!editor.state.selection.empty) return false;
      if (takeOut(emptyTaskAtCursor(editor.state))) return true;
      if (!isNestedBoundaryDelete(editor.state))
        return listHelpers.handleDelete(editor, 'listItem');
      return joinTextblockForward(editor.state, editor.view.dispatch);
    };
    return {
      Backspace: backspace,
      'Mod-Backspace': backspace,
      Delete: forwardDelete,
      'Mod-Delete': forwardDelete,
    };
  },
});
