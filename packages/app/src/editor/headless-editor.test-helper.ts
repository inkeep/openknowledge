import { type AnyExtension, Editor, type JSONContent } from '@tiptap/core';
import { onTestFinished } from 'vitest';

export function headlessEditor(options: {
  readonly content: JSONContent;
  readonly extensions: readonly AnyExtension[];
  readonly editable?: boolean;
}): Editor {
  const editor = new Editor({
    ...options,
    extensions: [...options.extensions],
    element: null,
  });
  onTestFinished(() => editor.destroy());
  editor.view.updateState(editor.state.reconfigure({ plugins: editor.extensionManager.plugins }));
  return editor;
}
