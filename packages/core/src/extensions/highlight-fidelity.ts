import Highlight from '@tiptap/extension-highlight';
import { keepingSignsAroundBlanks } from './typed-marks.ts';

export const HighlightFidelity = Highlight.extend({
  addInputRules() {
    return (this.parent?.() ?? []).map(keepingSignsAroundBlanks);
  },
});
