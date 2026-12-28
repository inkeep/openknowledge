import { buildTextIndex } from '@inkeep/openknowledge-core/comments/anchor-search';
import { commentThreadStatusOf } from '@inkeep/openknowledge-core/comments-api';
import {
  COMMENT_THREAD_MARK_NAME,
  findCommentThreadRanges,
} from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import { combineTransactionSteps, getChangedRanges } from '@tiptap/core';
import type { EditorState, PluginKey, PluginSpec } from '@tiptap/pm/state';
import type { Transform } from '@tiptap/pm/transform';
import { pastesCut } from '@/editor/clipboard/own-clipboard-text';
import { currentCommentsScope, getCommentsSnapshot } from './v1-store';

function cutPassage({ doc, selection }: EditorState, event: ClipboardEvent, docId: string) {
  const selected = doc.copy(selection.content().content);
  const ranges = findCommentThreadRanges(selected);
  if (!ranges.length) return;
  const { text, positions } = buildTextIndex(selected);
  return {
    event,
    docId,
    text,
    ranges: ranges.map(({ threadId, from, to }) => ({
      threadId,
      start: positions.findIndex((position) => position >= from),
      end: positions.findLastIndex((position) => position < to),
    })),
  };
}

function insertedText(transform: Transform) {
  const positions: number[] = [];
  let text = '';
  const inserted = getChangedRanges(transform).map(({ newRange }) => newRange);
  for (const { from, to } of inserted.sort((a, b) => a.from - b.from)) {
    const slice = transform.doc.slice(from, to);
    const index = buildTextIndex(transform.doc.copy(slice.content));
    text += index.text;
    for (const pos of index.positions) positions.push(from - slice.openStart + pos);
  }
  return { positions, text };
}

export function cutComments(
  anchors: Pick<PluginKey<{ docId: string } | null>, 'getState'>,
): Pick<PluginSpec<unknown>, 'view' | 'appendTransaction'> {
  let cut: ReturnType<typeof cutPassage>;
  let paste: ClipboardEvent | undefined;
  return {
    view(view) {
      const controller = new AbortController();
      const options = { capture: true, signal: controller.signal };
      const remember = (event: ClipboardEvent) => {
        const { state } = view;
        const anchor = anchors.getState(state);
        cut =
          anchor && view.editable && !state.selection.empty
            ? cutPassage(state, event, anchor.docId)
            : undefined;
      };
      const match = (event: ClipboardEvent) => {
        paste =
          cut && event.clipboardData && pastesCut(cut.event, event.clipboardData)
            ? event
            : undefined;
      };
      view.dom.addEventListener('cut', remember, options);
      view.dom.addEventListener('paste', match, options);
      return { destroy: () => controller.abort() };
    },
    appendTransaction(transactions, before, after) {
      if (
        !cut ||
        !paste ||
        paste.eventPhase === Event.NONE ||
        !transactions.some((tr) => tr.docChanged)
      )
        return null;
      paste = undefined;
      const passage = cut;
      if (anchors.getState(after)?.docId !== passage.docId) return null;
      const snapshot = getCommentsSnapshot(currentCommentsScope(passage.docId));
      if (snapshot.status !== 'ready') return null;
      const open = new Set(
        snapshot.threads
          .filter((thread) => commentThreadStatusOf(thread) === 'open')
          .map((thread) => thread.id),
      );
      for (const { threadId } of findCommentThreadRanges(after.doc)) open.delete(threadId);
      if (!passage.ranges.some(({ threadId }) => open.has(threadId))) return null;
      const { text, positions } = insertedText(
        combineTransactionSteps(before.doc, [...transactions]),
      );
      const offset = text.indexOf(passage.text);
      if (offset === -1 || offset !== text.lastIndexOf(passage.text)) return null;
      const { tr } = after;
      for (const { threadId, start, end } of passage.ranges) {
        if (!open.has(threadId) || start < 0 || end < start) continue;
        const mark = after.schema.marks[COMMENT_THREAD_MARK_NAME].create({ threadId });
        tr.addMark(positions[offset + start], positions[offset + end] + 1, mark);
      }
      return tr.docChanged ? tr : null;
    },
  };
}
