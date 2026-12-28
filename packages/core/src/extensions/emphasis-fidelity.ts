import { type Editor, InputRule, markInputRule } from '@tiptap/core';
import Bold, {
  starInputRegex as boldStarRe,
  underscoreInputRegex as boldUnderRe,
} from '@tiptap/extension-bold';
import Italic, {
  starInputRegex as italicStarRe,
  underscoreInputRegex as italicUnderRe,
} from '@tiptap/extension-italic';
import type { MarkType } from '@tiptap/pm/model';
import {
  keepingSignsAroundBlanks,
  keepingUnderscoresInsideWords,
  startsWithWord,
} from './typed-marks.ts';

export const EMPHASIS_STAR_INPUT_RE = italicStarRe;
export const EMPHASIS_UNDERSCORE_INPUT_RE = italicUnderRe;
export const STRONG_STAR_INPUT_RE = boldStarRe;
export const STRONG_UNDERSCORE_INPUT_RE = boldUnderRe;

const DELIMITER_INPUT_RE = {
  '*': italicStarRe,
  _: italicUnderRe,
  '**': boldStarRe,
  __: boldUnderRe,
};

function delimiterInputRule(
  editor: Editor,
  type: MarkType,
  sourceDelimiter: keyof typeof DELIMITER_INPUT_RE,
) {
  const rule = keepingSignsAroundBlanks(
    markInputRule({
      find: DELIMITER_INPUT_RE[sourceDelimiter],
      type,
      getAttributes: { sourceDelimiter },
    }),
  );
  const width = sourceDelimiter.length;

  return new InputRule({
    find: rule.find,
    undoable: rule.undoable,
    handler(props) {
      const { state, range, match } = props;
      const { selection, doc } = editor.state;
      const to = range.to - (state.doc.content.size - doc.content.size);
      const prefixEnd = !selection.empty && selection.to === to ? selection.from : to;
      const isUnderscore = sourceDelimiter === '_' || sourceDelimiter === '__';
      if (isUnderscore && startsWithWord(doc.resolve(to).nodeAfter?.text)) return null;
      const matchEnd = range.from + match[0].length;
      const opening = matchEnd - match[1].length;
      const closing = matchEnd - width;

      for (const start of [opening, closing]) {
        if (start >= prefixEnd) continue;
        let escaped = false;
        doc.nodesBetween(start, Math.min(start + width, prefixEnd), (node) => {
          if (node.isText && node.marks.some((mark) => mark.type.name === 'escapeMark')) {
            escaped = true;
          }
        });
        if (escaped) return null;
      }
      return rule.handler(props);
    },
  });
}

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
