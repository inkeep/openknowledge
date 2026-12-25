import { Extension } from '@tiptap/core';

export const RedoKeys = Extension.create({
  name: 'redoKeys',
  priority: 1001,

  addKeyboardShortcuts() {
    const redo = () => {
      this.editor.commands.redo();
      return true;
    };
    return { 'Mod-y': redo, 'Shift-Mod-z': redo };
  },
});
