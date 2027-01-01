import Highlight from '@tiptap/extension-highlight';
import { delimiterInputRule } from './typed-marks.ts';

export const HighlightFidelity = Highlight.extend({
  addInputRules() {
    return [delimiterInputRule(this.editor, this.type, '==')];
  },
});
