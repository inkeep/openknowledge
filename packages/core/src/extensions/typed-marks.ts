import { type Editor, InputRule, markInputRule } from '@tiptap/core';
import { Mark, type MarkType } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';

export const typedMarks = {
  '*': /(?<!\*)(\*)([^*]+)\1$/,
  '**': /(?<!\*)(\*{2,3})([^*]+)\1$/,
  _: /(?<!_)(_)([^_]+)\1$/,
  __: /(?<!_)(_{2,3})([^_]+)\1$/,
  '~~': /(?<!~)(~~)([^~]+)\1$/,
  '==': /(?<!=)(==)([^=]+)\1$/,
};

const UNFINISHED_LINK = /\[\[[^\]]*$|\]\((?:[^)]*|<[^>]*)$|(?:https?:\/\/|www\.)\S*$/;
const UNFINISHED_FORMULA = /(?<![\w$\\])\$\$?[^$]*$/;
const SCRIPT_WITHOUT_BLANKS = /[\p{scx=Hani}\p{scx=Hira}\p{scx=Kana}\uff01-\uff65]$/u;

function canOpen(signs: string, before: string, inside: string): boolean {
  const isBehindBlank = /(?:^|\s)$/.test(before);
  if (isBehindBlank && signs.length < 3) return true;
  if (UNFINISHED_LINK.test(before) || UNFINISHED_FORMULA.test(before)) return false;
  if (!(signs.length < 3 ? /[\p{L}\p{N}]/u : /\p{L}/u).test(inside)) return false;
  if (isBehindBlank) return true;
  if (/(?:^|\s)\($|（$/.test(before)) return signs !== '__' && !inside.startsWith('{');
  return /^(?:\*\*|~~)/.test(signs) && SCRIPT_WITHOUT_BLANKS.test(before);
}

function isPattern(signs: string, before: string, inside: string): boolean {
  if (/^\s|\s$|(?:^|\s)[(（]$/.test(inside)) return true;
  if (/[(（]$/.test(before) && /^[-_./]|,$|^[^(（]*[)）]/.test(inside)) return true;
  if (signs === '*') return /\($|^(?!\.\.)(?:([-_./])(?:\S*\1)?|[./]\S*[,;|/])$/.test(inside);
  return signs.startsWith('**') && /^\/(?:.*\/)?$/.test(inside);
}

export function delimiterInputRule(editor: Editor, type: MarkType, sign: keyof typeof typedMarks) {
  const rule = markInputRule({
    find: typedMarks[sign],
    type,
    getAttributes: { sourceDelimiter: sign },
  });
  return new InputRule({
    find(text) {
      const match = text.endsWith(sign) ? typedMarks[sign].exec(text) : null;
      return match && { index: match.index, text: match[0], data: { match } };
    },
    handler(props) {
      const { state, range } = props;
      const match: RegExpExecArray = props.match.data?.match;
      const before = match.input.slice(0, match.index);
      const [, signs, inside] = match;
      if (!canOpen(signs, before, inside) || isPattern(signs, before, inside)) return null;
      const width = signs.length;
      const { selection, doc } = editor.state;
      const to = range.to - (state.doc.content.size - doc.content.size);
      const prefixEnd = !selection.empty && selection.to === to ? selection.from : to;
      const isUnderscore = sign.startsWith('_');
      if (isUnderscore && startsWithWord(doc.resolve(to).nodeAfter?.text)) return null;
      const matchEnd = range.from + match[0].length;
      const opening = range.from;
      const closing = matchEnd - width;

      for (const start of [opening, closing]) {
        if (start >= prefixEnd) continue;
        let isLiteral = false;
        doc.nodesBetween(start, Math.min(start + width, prefixEnd), ({ marks }) => {
          if (marks.some(({ type }) => type.name === 'escapeMark' || type.spec.code)) {
            isLiteral = true;
          }
        });
        if (isLiteral) return null;
      }
      const stored = state.storedMarks ?? state.selection.$from.marks();
      if (rule.handler({ ...props, match }) === null) return null;
      const isBoldItalic = width === 3;
      const italic = state.schema.marks.emphasis;
      if (isBoldItalic)
        state.tr.addMark(opening, closing - width, italic.create({ sourceDelimiter: sign[0] }));
      const goesOn = ({ type: other }: Mark) =>
        other !== type && !(isBoldItalic && other === italic);
      state.tr.setStoredMarks(stored.filter(goesOn));
    },
  });
}

function startsWithWord(text: string | undefined): boolean {
  return text !== undefined && /^[\p{L}\p{N}]/u.test(text);
}

export function keepingUnderscoresInsideWords(editor: Editor): Plugin {
  return new Plugin({
    props: {
      handleTextInput({ composing, state }, from, to, typed) {
        if (composing || from !== to || !startsWithWord(typed)) return false;
        const wasJustFormattedByUnderscore = state.plugins.some((plugin) => {
          const input = plugin.spec.isInputRules ? plugin.getState(state) : null;
          const marks = input?.transform.storedMarks ?? [];
          const now = state.storedMarks ?? [];
          return input?.text === '_' && (now.length === 0 || Mark.sameSet(marks, now));
        });
        if (!wasJustFormattedByUnderscore) return false;
        return editor
          .chain()
          .undoInputRule()
          .command(({ tr }) => {
            tr.insertText(typed).scrollIntoView();
            return true;
          })
          .run();
      },
    },
  });
}
