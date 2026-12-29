import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { onTestFinished } from 'vitest';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import {
  claimRenameFocus,
  clearRenameFocusIdentity,
  publishRenameFocusIdentity,
} from '@/editor/rename-focus-intent';

export function openPageOnScreen(path: string): Editor {
  const element = document.createElement('div');
  document.body.append(element);
  const editor = new Editor({ element, extensions: [StarterKit] });
  registerEditor(path, editor);
  onTestFinished(() => {
    clearRenameFocusIdentity();
    unregisterEditor(path, editor);
    editor.destroy();
    element.remove();
  });
  const { view } = editor;
  publishRenameFocusIdentity({ documentPath: path, mode: 'wysiwyg' });
  claimRenameFocus(path, 'wysiwyg', true, {}, view.dom, true, () => view.focus());
  return editor;
}
