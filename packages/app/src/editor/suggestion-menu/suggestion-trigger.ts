import type { Editor } from '@tiptap/core';
import { isChangeOrigin } from '@tiptap/extension-collaboration';
import { isHistoryTransaction } from '@tiptap/pm/history';
import type { ResolvedPos } from '@tiptap/pm/model';
import { type EditorState, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { ReplaceAroundStep, ReplaceStep, type Step } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import Suggestion, { exitSuggestion, type SuggestionOptions } from '@tiptap/suggestion';
import { bringsSomebodyElsesChange } from '../extensions/switched-on-marks';
import { PREVENT_AUTOLINK_META } from '../gfm-autolink-plugin';

export interface SuggestionTriggerOptions<Item>
  extends Omit<
    SuggestionOptions<Item>,
    'char' | 'findSuggestionMatch' | 'shouldShow' | 'shouldResetDismissed'
  > {
  readonly editor: Editor;
  readonly pluginKey: PluginKey;
  readonly match: NonNullable<SuggestionOptions['findSuggestionMatch']>;
  readonly allowedPrefixes: string[] | null;
}

export const ARRIVED_WHOLE_META = 'suggestionTextArrivedWhole';
const CLOSE_SUGGESTIONS_META = 'closeSuggestions';

export function closeSuggestions(view: EditorView): void {
  view.dispatch(view.state.tr.setMeta(CLOSE_SUGGESTIONS_META, true));
}

interface HeldClosed {
  readonly triggerAt: number;
  readonly untilTyping: boolean;
}

export function arrivedWhole(transaction: Transaction): boolean {
  return (
    isChangeOrigin(transaction) ||
    isHistoryTransaction(transaction) ||
    transaction.getMeta('uiEvent') === 'paste' ||
    transaction.getMeta(PREVENT_AUTOLINK_META) === true ||
    transaction.getMeta(ARRIVED_WHOLE_META) === true
  );
}

function insertsText(step: Step, { selection }: EditorState): boolean {
  if (!(step instanceof ReplaceStep || step instanceof ReplaceAroundStep)) return false;
  const { content } = step.slice;
  if (content.firstChild?.isText) return true;
  const replacedTo = step instanceof ReplaceAroundStep ? step.gapFrom : step.to;
  const isInLine = selection.empty && selection.$from.parent.inlineContent;
  const replacesSelection = step.from === selection.from && replacedTo === selection.to;
  return !isInLine && replacesSelection && content.textBetween(0, content.size) !== '';
}

export function suggestionTrigger<Item>({
  match,
  allow,
  ...options
}: SuggestionTriggerOptions<Item>): Plugin[] {
  const { pluginKey, allowedPrefixes } = options;
  const heldClosedKey = new PluginKey<HeldClosed | null>('suggestionHeldClosed');

  const isOpen = (state: EditorState): boolean => pluginKey.getState(state)?.active === true;
  const triggerAt = ($position: ResolvedPos): number | null =>
    match({
      char: '',
      allowSpaces: false,
      allowToIncludeChar: false,
      allowedPrefixes,
      startOfLine: false,
      $position,
    })?.range.from ?? null;
  const takesLettersOut = (step: Step, index: number, transaction: Transaction): boolean => {
    if (!(step instanceof ReplaceStep)) return false;
    const before = transaction.docs[index];
    const nameAt = triggerAt(before.resolve(step.to));
    return (
      nameAt !== null &&
      nameAt < step.from &&
      /[\p{L}\p{M}\p{N}]/u.test(before.textBetween(step.from, step.to)) &&
      transaction.mapping.slice(index).map(step.to) === transaction.selection.from
    );
  };

  return [
    new Plugin<HeldClosed | null>({
      key: heldClosedKey,
      state: {
        init: () => null,
        apply(transaction, held, before, state) {
          const at = triggerAt(state.selection.$from);
          if (at === null) return null;
          const closesAll = transaction.getMeta(CLOSE_SUGGESTIONS_META) === true;
          if ((closesAll && held === null) || transaction.getMeta(pluginKey)?.exit) {
            return { triggerAt: at, untilTyping: transaction.getMeta(heldClosedKey) !== 'escape' };
          }
          if (!transaction.docChanged && !transaction.selectionSet) return held;
          const typedOn =
            !arrivedWhole(transaction) &&
            transaction.steps.some(
              (step, index) =>
                insertsText(step, before) || takesLettersOut(step, index, transaction),
            );
          const word = held?.triggerAt ?? triggerAt(before.selection.$from);
          const sameWord =
            word !== null &&
            (word === at ||
              transaction.mapping.map(word) === at ||
              bringsSomebodyElsesChange(transaction));
          if (held && sameWord) {
            return held.untilTyping && typedOn ? null : { ...held, triggerAt: at };
          }
          return typedOn || sameWord ? null : { triggerAt: at, untilTyping: true };
        },
      },
      props: {
        handleKeyDown(view, event) {
          if (event.key !== 'Escape' || !isOpen(view.state)) return false;
          const { tr } = view.state;
          view.dispatch(tr.setMeta(pluginKey, { exit: true }).setMeta(heldClosedKey, 'escape'));
          event.stopPropagation();
          return true;
        },
        handleDOMEvents: {
          blur(view) {
            if (view.dom.ownerDocument.hasFocus() && isOpen(view.state)) {
              exitSuggestion(view, pluginKey);
            }
            return false;
          },
        },
      },
    }),
    Suggestion<Item>({
      ...options,
      findSuggestionMatch: match,
      shouldResetDismissed: () => true,
      allow: (props) => heldClosedKey.getState(props.state) === null && (allow?.(props) ?? true),
    }),
  ];
}
