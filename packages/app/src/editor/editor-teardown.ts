import type { Editor } from '@tiptap/core';

export type EditorTeardownCause = 'closed' | 'renamed';

const teardownCauses = new WeakMap<Editor, EditorTeardownCause>();

export function recordEditorTeardownCause(editor: Editor, cause: EditorTeardownCause): void {
  teardownCauses.set(editor, cause);
}

export function destroyEditor(editor: Editor, cause: EditorTeardownCause): void {
  recordEditorTeardownCause(editor, cause);
  editor.destroy();
}

export function editorTeardownCause(editor: Editor): EditorTeardownCause {
  return teardownCauses.get(editor) ?? 'closed';
}
