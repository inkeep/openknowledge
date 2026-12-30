import { commentLeafText, isCommentMediaNode } from '@inkeep/openknowledge-core/comments/leaf-text';
import { commentThreadStatusOf } from '@inkeep/openknowledge-core/comments-api';
import { type EditorState, Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { type Editor, Extension } from '@tiptap/react';
import { useEffect } from 'react';
import { buildAnchorSegments, type PlacedAnchor } from './anchor-layers';
import { type AnchoredRange, anchorRange, moveAnchoredRange } from './anchored-range';
import { cutComments } from './cut-comments';
import {
  emitOpenThread,
  getActiveThread,
  getOpenThread,
  subscribeActiveThread,
  toggleThread,
} from './thread-bus';
import {
  locateCommentThreadRanges,
  pendingCommentAnchors,
  pendingCommentAnchorsChanged,
} from './v1-lifecycle';
import {
  currentCommentsScope,
  getCommentsSnapshot,
  retainCommentThreads,
  subscribeToComments,
} from './v1-store';

interface DraftRange {
  from: number;
  to: number;
}

interface AnchorPluginState {
  docId: string;
  draft: AnchoredRange | null;
  decorations: DecorationSet;
}

const v1AnchorKey = new PluginKey<AnchorPluginState | null>('okCommentAnchorsV1');

export function v1CommentDraftRange(editor: Editor): DraftRange | null {
  if (editor.isDestroyed) return null;
  const draft = v1AnchorKey.getState(editor.state)?.draft ?? null;
  return draft === null ? null : { from: draft.from, to: draft.to };
}

export function setV1CommentDraftRange(editor: Editor, range: DraftRange | null): void {
  if (editor.isDestroyed) return;
  editor.view.dispatch(editor.state.tr.setMeta(v1AnchorKey, { draft: range }));
}

function visibleAnchors(
  docId: string,
  state: EditorState,
  draft: DraftRange | null,
): PlacedAnchor[] {
  const listed = getCommentsSnapshot(currentCommentsScope(docId)).threads;
  const openThreads = listed.filter((thread) => commentThreadStatusOf(thread) === 'open');
  const placed: PlacedAnchor[] = locateCommentThreadRanges(state.doc, openThreads).map((range) => ({
    id: range.threadId,
    from: range.from,
    to: range.to,
  }));
  if (draft !== null && draft.from < draft.to)
    placed.push({ id: null, from: draft.from, to: draft.to });
  for (const pending of pendingCommentAnchors(state)) {
    const { threadId } = pending;
    if (threadId !== null && listed.some((thread) => thread.id === threadId)) continue;
    placed.push({ id: null, from: pending.from, to: pending.to });
  }
  return placed;
}

function decorations(docId: string, state: EditorState, draft: DraftRange | null): DecorationSet {
  const { doc } = state;
  const anchors = visibleAnchors(docId, state, draft);
  if (anchors.length === 0) return DecorationSet.empty;
  return DecorationSet.create(
    doc,
    buildAnchorSegments(anchors, getActiveThread()).flatMap((segment) => {
      const mark = {
        'data-comment-anchor': segment.active ? 'active' : 'resting',
        ...(segment.threadId === null ? {} : { 'data-comment-thread': segment.threadId }),
      };
      const segmentDecorations = [
        Decoration.inline(segment.from, segment.to, {
          style: segment.style,
          'data-comment-text': '',
          ...mark,
        }),
      ];
      doc.nodesBetween(segment.from, segment.to, (node, pos) => {
        if (node.isInline) return false;
        if (commentLeafText(node).length === 0) return true;
        segmentDecorations.push(
          Decoration.node(
            pos,
            pos + node.nodeSize,
            isCommentMediaNode(node)
              ? {
                  style: segment.mediaStyle,
                  'data-comment-media': '',
                  ...mark,
                }
              : { style: segment.blockStyle, ...mark },
          ),
        );
        return false;
      });
      return segmentDecorations;
    }),
  );
}

export const V1CommentAnchors = Extension.create({
  name: 'v1CommentAnchors',
  addProseMirrorPlugins: () => [createPlugin()],
});

function createPlugin() {
  return new Plugin<AnchorPluginState | null>({
    key: v1AnchorKey,
    ...cutComments(v1AnchorKey),
    state: {
      init: () => null,
      apply(tr, previous, oldState, newState) {
        const meta: { docId?: string; draft?: DraftRange | null } | null | undefined =
          tr.getMeta(v1AnchorKey);
        if (meta === null) return null;
        if (!tr.docChanged && meta === undefined && !pendingCommentAnchorsChanged(tr))
          return previous;
        const docId = meta?.docId ?? previous?.docId;
        if (docId === undefined) return null;
        const range = meta?.draft;
        let draft: AnchoredRange | null = null;
        if (range) draft = anchorRange(oldState, range.from, range.to);
        else if (range === undefined && previous?.draft)
          draft = moveAnchoredRange(previous.draft, tr, oldState);
        return { docId, draft, decorations: decorations(docId, newState, draft) };
      },
    },
    props: {
      decorations(state) {
        return v1AnchorKey.getState(state)?.decorations;
      },
      handleClick(view, pos) {
        const state = v1AnchorKey.getState(view.state);
        if (!state) return false;
        let hit: PlacedAnchor | null = null;
        for (const anchor of visibleAnchors(state.docId, view.state, null)) {
          if (anchor.id === null || pos < anchor.from || pos > anchor.to) continue;
          if (hit === null || anchor.to - anchor.from < hit.to - hit.from) hit = anchor;
        }
        if (hit?.id === null || hit === null) {
          if (getOpenThread() !== null) emitOpenThread(null);
          return false;
        }
        toggleThread(hit.id);
        return false;
      },
    },
  });
}

export function V1CommentAnchorLayer({ editor, docId }: { editor: Editor; docId: string | null }) {
  useEffect(() => {
    if (docId === null) return;
    const release = retainCommentThreads(currentCommentsScope(docId));
    const redraw = () => {
      if (!editor.isDestroyed)
        editor.view.dispatch(editor.state.tr.setMeta(v1AnchorKey, { docId }));
    };
    redraw();
    const unsubscribe = subscribeToComments(redraw);
    const unsubscribeActive = subscribeActiveThread(redraw);
    return () => {
      unsubscribe();
      unsubscribeActive();
      release();
      if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(v1AnchorKey, null));
    };
  }, [docId, editor]);
  return null;
}
