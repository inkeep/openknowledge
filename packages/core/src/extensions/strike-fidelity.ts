import Strike from '@tiptap/extension-strike';
import { delimiterInputRule } from './typed-marks.ts';

export const StrikeFidelity = Strike.extend({
  priority: 60,

  addAttributes() {
    return {
      ...this.parent?.(),
      sourceDelimiter: { default: '~~', rendered: false },
    };
  },

  addInputRules() {
    return [delimiterInputRule(this.editor, this.type, '~~')];
  },
});
