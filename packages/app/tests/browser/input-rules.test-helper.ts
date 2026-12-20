import type { Editor } from '@tiptap/core';
import { onTestFinished } from 'vitest';
import { mountAppEditor } from '../../src/editor/editor-rig.test-helper';

export function mountEditor() {
  const editor = mountAppEditor();
  const host = editor.view.dom.parentElement;
  onTestFinished(() => {
    editor.destroy();
    host?.remove();
  });
  return editor;
}

export function typeChunk(editor: Editor, text: string): boolean {
  const { view } = editor;
  const { from, to } = view.state.selection;
  return (
    view.someProp('handleTextInput', (handler) =>
      handler(view, from, to, text, () => view.state.tr.insertText(text, from, to)),
    ) ?? false
  );
}

export function typeText(editor: Editor, text: string): void {
  for (const character of text) {
    if (!typeChunk(editor, character)) editor.view.dispatch(editor.state.tr.insertText(character));
  }
}
