import { LIFECYCLE_ROOT, LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { onTestFinished } from 'vitest';
import * as Y from 'yjs';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { setEditorDocument } from '@/editor/extensions/doc-context';
import {
  claimRenameFocus,
  clearRenameFocusIdentity,
  publishRenameFocusIdentity,
} from '@/editor/rename-focus-intent';

export function openPageOnScreen(path: string, pageId?: string): Editor {
  const element = document.createElement('div');
  document.body.append(element);
  const editor = new Editor({ element, extensions: [StarterKit] });
  registerEditor(path, editor);
  if (pageId !== undefined) {
    const page = new Y.Doc();
    page.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, pageId);
    setEditorDocument(editor, page);
  }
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
