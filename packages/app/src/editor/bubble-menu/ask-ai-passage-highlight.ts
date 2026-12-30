import type { Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { isYSyncTransaction } from '../ysync-positions';

const askAiPassageKey = new PluginKey<DecorationSet>('okAskAiPassage');

const PASSAGE_ATTRIBUTES = {
  'data-ask-ai-passage': '',
  style: 'background-color:var(--selection-soft);border-radius:2px',
};

export function highlightAskAiPassage(
  editor: Editor,
  ranges: readonly { readonly from: number; readonly to: number }[],
): () => void {
  editor.registerPlugin(
    new Plugin<DecorationSet>({
      key: askAiPassageKey,
      state: {
        init: (_config, state) =>
          DecorationSet.create(
            state.doc,
            ranges.map((range) => Decoration.inline(range.from, range.to, PASSAGE_ATTRIBUTES)),
          ),
        apply: (tr, decorations) =>
          tr.docChanged && isYSyncTransaction(tr)
            ? DecorationSet.empty
            : decorations.map(tr.mapping, tr.doc),
      },
      props: {
        decorations: (state) => askAiPassageKey.getState(state),
      },
    }),
  );
  return () => {
    editor.unregisterPlugin(askAiPassageKey);
  };
}
