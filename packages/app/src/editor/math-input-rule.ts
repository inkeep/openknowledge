import { isProseAfterAmount } from '@inkeep/openknowledge-core/markdown';
import { Extension, InputRule } from '@tiptap/core';
import { Mark } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { SPELLING_MARKS } from './clipboard/pasted-cells';
import { hiddenNoteAround } from './extensions/hidden-note';
import { linkGoingOn } from './extensions/link-end';
import { dispatchAsOwnUndoStep } from './undo-isolation';

const MATH_INLINE = 'mathInline';
const TEXTS_OF_THEIR_OWN: ReadonlySet<string> = new Set(['comment', 'link']);

const ownTextsOf = (marks: readonly Mark[]): Mark[] =>
  marks.filter(({ type }) => TEXTS_OF_THEIR_OWN.has(type.name));

const DOUBLE_DOLLAR_RE = /\$\$([^$\n]+)\$\$$/;

const SINGLE_DOLLAR_RE = /(?<![\w$])\$([^\s$\n](?:[^$\n]*[^\s$\n])?)\$$/;

type MatchedDelimiter = '$' | '$$';

interface MatchedMath {
  readonly formula: string;
  readonly delimiter: MatchedDelimiter;
  readonly literalLength: number;
}

function tryMatch(text: string, re: RegExp, delimiter: MatchedDelimiter): MatchedMath | null {
  const m = re.exec(text);
  if (!m) return null;
  const formula = m[1];
  if (!formula) return null;
  return {
    formula,
    delimiter,
    literalLength: m[0].length,
  };
}

const isNextAmount = (delimiter: MatchedDelimiter, formula: string, next: string) =>
  delimiter === '$' && /^\d/.test(formula) && /^\d/.test(next);

const isNextVariable = (delimiter: MatchedDelimiter, formula: string, next: string) =>
  delimiter === '$' &&
  /^(?![A-Z]_)[A-Z_][A-Z0-9_]*(?:\/[\w.-]+)*:$/.test(formula) &&
  /^[A-Z_]/.test(next);

const justMadeKey = new PluginKey<number | null>('formulaJustMade');

function collapseToMath(view: EditorView, from: number, match: MatchedMath): void {
  if (view.isDestroyed || view.composing) return;
  const { state } = view;
  const nodeType = state.schema.nodes[MATH_INLINE];
  if (!nodeType) return;

  const to = from + match.literalLength;
  if (from < 0 || to > state.doc.content.size) return;
  const literal = `${match.delimiter}${match.formula}${match.delimiter}`;
  const typed = state.doc.slice(from, to).content;
  const marks = typed.firstChild?.marks;
  if (!marks || typed.textBetween(0, typed.size) !== literal) return;
  if (!typed.firstChild?.text?.startsWith(match.delimiter)) return;
  for (const node of typed.content) {
    const format = node.marks.filter(({ type }) => !SPELLING_MARKS.has(type.name));
    if (!node.isText || !Mark.sameSet(marks, format)) return;
  }
  const isInEmbedLabel = marks.some(({ attrs }) => attrs.sourceForm === 'wikiembed');
  if (isInEmbedLabel) return;
  const next = state.doc.resolve(to).nodeAfter?.text ?? '';
  if (isNextAmount(match.delimiter, match.formula, next)) return;
  if (isNextVariable(match.delimiter, match.formula, next)) return;

  const attrs = { formula: match.formula, sourceDelimiter: match.delimiter };
  const atom = nodeType.create(attrs, null, marks);

  try {
    const tr = state.tr.replaceRangeWith(from, to, atom).setMeta(justMadeKey, from);
    dispatchAsOwnUndoStep(view, tr);
  } catch (err) {
    console.warn(
      '[math-input-rule] collapse dispatch failed',
      { from, formula: match.formula, delimiter: match.delimiter },
      err,
    );
  }
}

function makeInputRule(editor: { view: EditorView }, re: RegExp, delimiter: MatchedDelimiter) {
  return new InputRule({
    find: re,
    handler: ({ state, range, match }) => {
      const parsed = tryMatch(match[0], re, delimiter);
      if (!parsed) return null;
      if (delimiter === '$' && isProseAfterAmount(parsed.formula)) return null;
      if (!state.schema.nodes[MATH_INLINE]) return null;

      const from = range.from;
      const view = editor.view;
      queueMicrotask(() => collapseToMath(view, from, parsed));
      return null;
    },
  });
}

function restoreLiteralDollars(view: EditorView, from: number, to: number, typed: string) {
  const $from = view.state.doc.resolve(from);
  const math = $from.nodeBefore;
  if (from !== to || math?.type.name !== MATH_INLINE) return false;
  const { formula, sourceDelimiter } = math.attrs;
  const start = from - math.nodeSize;
  const wasJustMade = justMadeKey.getState(view.state) === start;
  const startsAnother =
    isNextAmount(sourceDelimiter, formula, typed) ||
    (wasJustMade && isNextVariable(sourceDelimiter, formula, typed));
  const { schema, storedMarks, tr } = view.state;
  const goingOn = [linkGoingOn(view.state), hiddenNoteAround($from, $from)];
  const behind = goingOn.reduce<readonly Mark[]>(
    (marks, mark) => mark?.addToSet(marks) ?? marks,
    storedMarks ?? $from.marks(),
  );
  const isInSameText = Mark.sameSet(ownTextsOf(math.marks), ownTextsOf(behind));
  if (!startsAnother || !isInSameText) return false;
  const words = schema.text(`$${formula}`, math.marks);
  const next = schema.text(`$${typed}`, storedMarks ?? math.marks);
  view.dispatch(tr.replaceWith(start, to, [words, next]));
  return true;
}

export const MathInputRule = Extension.create({
  name: 'mathInputRule',

  addInputRules() {
    return [
      makeInputRule(this.editor, DOUBLE_DOLLAR_RE, '$$'),
      makeInputRule(this.editor, SINGLE_DOLLAR_RE, '$'),
    ];
  },

  addProseMirrorPlugins() {
    return [
      new Plugin<number | null>({
        key: justMadeKey,
        state: {
          init: () => null,
          apply(tr, made) {
            const now: number | undefined = tr.getMeta(justMadeKey);
            if (now !== undefined) return now;
            if (made === null || (tr.selectionSet && !tr.docChanged)) return null;
            return tr.mapping.map(made);
          },
        },
        props: { handleTextInput: restoreLiteralDollars },
      }),
    ];
  },
});
