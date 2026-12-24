import type { Editor } from '@tiptap/core';
import { getEditorView } from './get-editor-view';

type ContentBoundEditor = Editor & { contentComponent?: unknown };

export function replaceNodeViewsWithPlaceholders(editor: ContentBoundEditor): void {
  editor.contentComponent = null;
  if (getEditorView(editor)) editor.createNodeViews();
}
