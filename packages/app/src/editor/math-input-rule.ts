import { isProseAfterAmount } from '@inkeep/openknowledge-core/markdown';
import { Extension, InputRule } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { dispatchAsOwnUndoStep } from './undo-isolation';

const MATH_INLINE = 'mathInline';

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

function collapseToMath(view: EditorView, from: number, match: MatchedMath): void {
  if (view.isDestroyed || view.composing) return;
  const { state } = view;
  const nodeType = state.schema.nodes[MATH_INLINE];
  if (!nodeType) return;

  const to = from + match.literalLength;
  if (from < 0 || to > state.doc.content.size) return;
  const literal = `${match.delimiter}${match.formula}${match.delimiter}`;
  if (state.doc.textBetween(from, to) !== literal) return;
  const next = state.doc.resolve(to).nodeAfter?.text ?? '';
  if (isNextAmount(match.delimiter, match.formula, next)) return;

  let hasNonText = false;
  state.doc.nodesBetween(from, to, (node) => {
    if (node.isInline && !node.isText) hasNonText = true;
    return !hasNonText;
  });
  if (hasNonText) return;

  const atom = nodeType.create({
    formula: match.formula,
    sourceDelimiter: match.delimiter,
  });

  try {
    dispatchAsOwnUndoStep(view, state.tr.replaceRangeWith(from, to, atom));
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

function turnBackIntoTwoAmounts(view: EditorView, from: number, to: number, typed: string) {
  const math = view.state.doc.resolve(from).nodeBefore;
  if (from !== to || math?.type.name !== MATH_INLINE) return false;
  const { formula, sourceDelimiter } = math.attrs;
  if (!isNextAmount(sourceDelimiter, formula, typed)) return false;
  view.dispatch(view.state.tr.insertText(`$${formula}$${typed}`, from - math.nodeSize, to));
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
    return [new Plugin({ props: { handleTextInput: turnBackIntoTwoAmounts } })];
  },
});
