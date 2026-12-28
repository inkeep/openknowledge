import { Extension } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { type EditorState, Plugin, PluginKey, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

interface MarkedWords {
  readonly from: number;
  readonly to: number;
}

const searchHitMarkKey = new PluginKey<MarkedWords | null>('okSearchHitMark');

export const SEARCH_HIT_MARK_SELECTOR = '[data-search-hit]';

const MARK_ATTRIBUTES = {
  class: 'ok-find-match ok-find-match-active',
  'data-search-hit': '',
};

export function setSearchHitMark(tr: Transaction, words: MarkedWords | null): Transaction {
  return tr.setMeta(searchHitMarkKey, words);
}

function wordsAfterChange(
  words: MarkedWords,
  before: ProseMirrorNode,
  after: ProseMirrorNode,
): MarkedWords | null {
  const start = before.content.findDiffStart(after.content);
  const end = before.content.findDiffEnd(after.content);
  if (start === null || end === null || words.to <= start) return words;
  const overlap = Math.max(0, start - Math.min(end.a, end.b));
  if (words.from < end.a + overlap) return null;
  const shift = end.b - end.a;
  return { from: words.from + shift, to: words.to + shift };
}

export const SearchHitMark = Extension.create({
  name: 'searchHitMark',
  addProseMirrorPlugins() {
    return [
      new Plugin<MarkedWords | null>({
        key: searchHitMarkKey,
        state: {
          init: () => null,
          apply(tr, words) {
            const next: MarkedWords | null | undefined = tr.getMeta(searchHitMarkKey);
            if (next !== undefined) return next;
            return words && tr.docChanged ? wordsAfterChange(words, tr.before, tr.doc) : words;
          },
        },
        props: {
          decorations(state: EditorState) {
            const words = searchHitMarkKey.getState(state);
            return words
              ? DecorationSet.create(state.doc, [
                  Decoration.inline(words.from, words.to, MARK_ATTRIBUTES),
                ])
              : null;
          },
        },
      }),
    ];
  },
});
