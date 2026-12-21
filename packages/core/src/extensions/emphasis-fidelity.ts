import { InputRule, markInputRule } from '@tiptap/core';
import Bold, {
  starInputRegex as boldStarRe,
  underscoreInputRegex as boldUnderRe,
} from '@tiptap/extension-bold';
import Italic, {
  starInputRegex as italicStarRe,
  underscoreInputRegex as italicUnderRe,
} from '@tiptap/extension-italic';
import type { MarkType } from '@tiptap/pm/model';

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

function delimiterInputRule(type: MarkType, sourceDelimiter: keyof typeof DELIMITER_INPUT_RE) {
  const rule = markInputRule({
    find: DELIMITER_INPUT_RE[sourceDelimiter],
    type,
    getAttributes: { sourceDelimiter },
  });
  const width = sourceDelimiter.length;

  return new InputRule({
    find: rule.find,
    undoable: rule.undoable,
    handler(props) {
      const { state, range, match } = props;
      const { selection, doc } = state;
      const prefixEnd = !selection.empty && selection.to === range.to ? selection.from : range.to;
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
    return [delimiterInputRule(this.type, '*'), delimiterInputRule(this.type, '_')];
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
    return [delimiterInputRule(this.type, '**'), delimiterInputRule(this.type, '__')];
  },
});
