import type { Editor } from '@tiptap/core';
import { isChangeOrigin } from '@tiptap/extension-collaboration';
import { isHistoryTransaction } from '@tiptap/pm/history';
import { type EditorState, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import Suggestion, { exitSuggestion, type SuggestionOptions } from '@tiptap/suggestion';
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

interface HeldClosed {
  readonly triggerAt: number;
  readonly untilTyping: boolean;
}

function arrivedWhole(transaction: Transaction): boolean {
  return (
    isChangeOrigin(transaction) ||
    isHistoryTransaction(transaction) ||
    transaction.getMeta('uiEvent') === 'paste' ||
    transaction.getMeta(PREVENT_AUTOLINK_META) === true ||
    transaction.getMeta(ARRIVED_WHOLE_META) === true
  );
}

export function suggestionTrigger<Item>({
  match,
  allow,
  ...options
}: SuggestionTriggerOptions<Item>): Plugin[] {
  const { pluginKey, allowedPrefixes } = options;
  const heldClosedKey = new PluginKey<HeldClosed | null>('suggestionHeldClosed');

  const isOpen = (state: EditorState): boolean => pluginKey.getState(state)?.active === true;
  const triggerAt = ({ selection }: EditorState): number | null =>
    match({
      char: '',
      allowSpaces: false,
      allowToIncludeChar: false,
      allowedPrefixes,
      startOfLine: false,
      $position: selection.$from,
    })?.range.from ?? null;

  return [
    new Plugin<HeldClosed | null>({
      key: heldClosedKey,
      state: {
        init: () => null,
        apply(transaction, held, before, state) {
          const at = triggerAt(state);
          if (at === null) return null;
          if (transaction.getMeta(pluginKey)?.exit) {
            return { triggerAt: at, untilTyping: transaction.getMeta(heldClosedKey) !== 'escape' };
          }
          const rewritten = isChangeOrigin(transaction);
          if (held && (rewritten || transaction.mapping.map(held.triggerAt) === at)) {
            const typedOn = transaction.docChanged && !arrivedWhole(transaction);
            return held.untilTyping && typedOn ? null : { ...held, triggerAt: at };
          }
          return arrivedWhole(transaction) && !isOpen(before)
            ? { triggerAt: at, untilTyping: true }
            : null;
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
