import Blockquote from '@tiptap/extension-blockquote';

export const BlockquoteFidelity = Blockquote.extend({
  priority: 60,

  addAttributes() {
    return {
      ...this.parent?.(),
      sourceMarkerSpacings: { default: null, rendered: false },
    };
  },

  addKeyboardShortcuts() {
    return {
      ...this.parent?.(),
      'Mod-Shift-b': () => {
        this.editor.commands.toggleBlockquote();
        return true;
      },
    };
  },
});
