import type { EditorView } from '@codemirror/view';
import type { Editor } from '@tiptap/core';

export type EditorTeardownCause = 'closed' | 'renamed';

const teardownCauses = new WeakMap<Editor | EditorView, EditorTeardownCause>();

export function recordEditorTeardownCause(
  editor: Editor | EditorView,
  cause: EditorTeardownCause,
): void {
  teardownCauses.set(editor, cause);
}

export function destroyEditor(editor: Editor, cause: EditorTeardownCause): void {
  recordEditorTeardownCause(editor, cause);
  editor.destroy();
}

export function editorTeardownCause(editor: Editor | EditorView): EditorTeardownCause {
  return teardownCauses.get(editor) ?? 'closed';
}
