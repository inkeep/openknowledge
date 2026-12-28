import type { Editor, Range } from '@tiptap/core';
import { type EditorState, PluginKey } from '@tiptap/pm/state';
import { isInLiteralTextContext } from '../literal-text-context';
import { getEditorSourceMode } from './editor-mode-context';
import { allowOutsideComposition } from './suggestion-ime';

export const wikiLinkSuggestionKey = new PluginKey<{ active: boolean }>('wikiLinkSuggestion');

export function suggestionAllow({
  editor,
  state,
  range,
  isActive,
}: {
  editor: Editor;
  state: EditorState;
  range: Range;
  isActive?: boolean;
}): boolean {
  if (getEditorSourceMode(editor)) return false;
  if (!allowOutsideComposition({ editor, isActive })) return false;
  if (
    wikiLinkSuggestionKey.getState(state)?.active ||
    (!isActive && wikiLinkSuggestionKey.getState(editor.state)?.active)
  )
    return false;
  return !isInLiteralTextContext(state, range.from, range.to);
}
