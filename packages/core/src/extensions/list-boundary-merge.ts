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

function lineBelow($line: ResolvedPos): ResolvedPos | undefined {
  return Selection.findFrom($line.doc.resolve($line.after()), 1, true)?.$from;
}

function pullUpNextLine(state: EditorState): Transaction | null {
  const $cursor = cursorOf(state);
  if (!$cursor || listItemDepth($cursor) === null || !joinTextblockForward(state)) return null;
  const $next = lineBelow($cursor);
  if (!$next || $next.parent.type.spec.isolating) return null;
  if ($cursor.parent.content.size === 0 && $next.parent.content.size > 0) return null;
  const { schema, tr } = state;
  if ($next.parent.type.spec.code && !$cursor.parent.type.spec.code)
    tr.setBlockType($next.pos, $next.pos, schema.nodes.paragraph);
  const item = listItemDepth($next);
  const startsList = item !== null && $next.before(item - 1) > $cursor.pos;
  if (startsList && $next.node(item - 1).childCount > 1) tr.split($next.after(item));
  tr.delete($cursor.pos, $next.pos);
  const $joined = tr.doc.resolve($cursor.pos);
  return lineBelow($joined)?.parent === lineBelow($next)?.parent ? tr.scrollIntoView() : null;
}

interface Range {
  readonly from: number;
  readonly to: number;
}

function isEmptyItem(item: PmNode): boolean {
  return item.childCount === 1 && item.child(0).content.size === 0;
}

function removable($pos: ResolvedPos, depth: number): Range | null {
  const index = $pos.index(depth - 1);
  return $pos.node(depth - 1).canReplace(index, index + 1)
    ? { from: $pos.before(depth), to: $pos.after(depth) }
    : null;
}

function emptyItemAround($pos: ResolvedPos): Range | null {
  const item = listItemDepth($pos);
  if (item === null || !isEmptyItem($pos.node(item))) return null;
  return removable($pos, $pos.node(item - 1).childCount > 1 ? item : item - 1);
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
  if (!above?.isTextblock) return null;
  const $above = state.doc.resolve(end - 1);
  return typeof $above.node(-1).attrs.checked === 'boolean' ? emptyItemAround($above) : null;
}

function emptyLineAtCursor(state: EditorState): Range | null {
  const $cursor = cursorOf(state);
  if (!$cursor || listItemDepth($cursor) === null || $cursor.parent.content.size > 0) return null;
  const line = emptyItemAround($cursor) ?? removable($cursor, $cursor.depth);
  const next = line && Selection.findFrom(state.doc.resolve(line.to), 1);
  return next?.$from.parent.content.size ? line : null;
}

function endOfWordsAbove($block: ResolvedPos): number {
  let index = $block.index() - 1;
  while (!$block.parent.child(index).isTextblock) index -= 1;
  return $block.posAtIndex(index + 1) - 1;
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
  if (!isEmptyLine) return tr.setSelection(NodeSelection.create(tr.doc, block)).scrollIntoView();
  tr.delete($cursor.before(depth), $cursor.after(depth));
  const wordsOfItem = TextSelection.create(tr.doc, endOfWordsAbove(tr.doc.resolve(block)));
  return tr.setSelection(wordsOfItem).scrollIntoView();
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
    const takeOut = (empty: Range | null) =>
      empty !== null &&
      this.editor.commands.command(({ tr }) => {
        tr.delete(empty.from, empty.to).scrollIntoView();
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
      if (takeOut(emptyLineAtCursor(editor.state))) return true;
      const pulledUp = pullUpNextLine(editor.state);
      if (pulledUp) editor.view.dispatch(pulledUp);
      return pulledUp !== null;
    };
    return {
      Backspace: backspace,
      'Mod-Backspace': backspace,
      Delete: forwardDelete,
      'Mod-Delete': forwardDelete,
    };
  },
});
