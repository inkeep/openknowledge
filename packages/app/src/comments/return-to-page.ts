import type { Editor } from '@tiptap/react';

export function returnKeyboardToPage(editor: Editor, box: HTMLElement | null): boolean {
  const { activeElement } = document;
  const free = activeElement === document.body || box?.contains(activeElement) === true;
  if (!free || editor.isDestroyed) return false;
  editor.commands.focus(null, { scrollIntoView: false });
  return true;
}
