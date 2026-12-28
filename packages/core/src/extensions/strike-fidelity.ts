import Strike from '@tiptap/extension-strike';
import { keepingSignsAroundBlanks } from './typed-marks.ts';

export const StrikeFidelity = Strike.extend({
  priority: 60,

  addAttributes() {
    return {
      ...this.parent?.(),
      sourceDelimiter: { default: '~~', rendered: false },
    };
  },

  addInputRules() {
    return (this.parent?.() ?? []).map(keepingSignsAroundBlanks);
  },
});
