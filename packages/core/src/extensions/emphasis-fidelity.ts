import Bold from '@tiptap/extension-bold';
import Italic from '@tiptap/extension-italic';
import { delimiterInputRule, keepingUnderscoresInsideWords, typedMarks } from './typed-marks.ts';

export const EMPHASIS_STAR_INPUT_RE = typedMarks['*'];
export const EMPHASIS_UNDERSCORE_INPUT_RE = typedMarks._;
export const STRONG_STAR_INPUT_RE = typedMarks['**'];
export const STRONG_UNDERSCORE_INPUT_RE = typedMarks.__;

export const EmphasisFidelity = Italic.extend({
  name: 'emphasis',
  priority: 60,

  addAttributes() {
    return {
      ...this.parent?.(),
      sourceDelimiter: { default: '*' },
    };
  },

  addInputRules() {
    return [
      delimiterInputRule(this.editor, this.type, '*'),
      delimiterInputRule(this.editor, this.type, '_'),
    ];
  },

  addProseMirrorPlugins() {
    return [...(this.parent?.() ?? []), keepingUnderscoresInsideWords(this.editor)];
  },
});

export const StrongFidelity = Bold.extend({
  name: 'strong',
  priority: 60,

  addAttributes() {
    return {
      ...this.parent?.(),
      sourceDelimiter: { default: '**' },
    };
  },

  addInputRules() {
    return [
      delimiterInputRule(this.editor, this.type, '**'),
      delimiterInputRule(this.editor, this.type, '__'),
    ];
  },
});
