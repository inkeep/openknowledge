import { Extension } from '@tiptap/core';
import type { EditorState } from '@tiptap/pm/state';
import { focusBubbleMenu } from './missing-wiki-link-bubble-menu';

const BLOCKS_THAT_USE_TAB = new Set(['list', 'table', 'codeBlock']);

function tabReachesBubbleMenu({ doc, selection }: EditorState): boolean {
  if (selection.empty) return false;
  let usesTab = false;
  doc.nodesBetween(selection.from, selection.to, (node) => {
    usesTab ||= BLOCKS_THAT_USE_TAB.has(node.type.name);
    return !usesTab;
  });
  return !usesTab;
}

export const TabFocusTrap = Extension.create({
  name: 'tabFocusTrap',
  priority: 1,

  addKeyboardShortcuts() {
    return {
      Tab: () => {
        if (tabReachesBubbleMenu(this.editor.state)) focusBubbleMenu(this.editor);
        return true;
      },
      'Shift-Tab': () => true,
    };
  },
});
