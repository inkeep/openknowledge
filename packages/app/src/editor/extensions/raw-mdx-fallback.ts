/**
 * Direct PM dispatch pattern (Precedent #direct-dispatch-for-nested-editors), NOT y-codemirror.next. The RawMdxFallbackView's
 * selectionUpdate effect (Precedent #selection-as-plugin-state) then forwards focus + caret into the nested CM.
 */
import { RawMdxFallback as BaseRawMdxFallback } from '@inkeep/openknowledge-core/extensions/raw-mdx-fallback';
import type { Editor } from '@tiptap/core';
import type { EditorState } from '@tiptap/pm/state';
import { Selection } from '@tiptap/pm/state';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { LazyRawMdxFallbackView } from '../components/lazy-code-mirror-surfaces';

const TEXT_SHOWN_BY_THE_BOX_ALONE =
  '*:data-[node-view-content-react]:invisible *:data-[node-view-content-react]:absolute *:data-[node-view-content-react]:h-0 *:data-[node-view-content-react]:overflow-clip';

export function computeArrowIntoTargetAtBoundary(
  state: EditorState,
  dir: 'up' | 'down' | 'left' | 'right',
): Selection | null {
  const { $head, empty } = state.selection;
  if (!empty || !$head.parent.isTextblock) return null;
  const side: -1 | 1 = dir === 'up' || dir === 'left' ? -1 : 1;
  const boundary = side > 0 ? $head.after() : $head.before();
  if (typeof boundary !== 'number') return null;
  const nextSel = Selection.near(state.doc.resolve(boundary), side);
  if (nextSel.$head?.parent.type.name === 'rawMdxFallback') {
    return nextSel;
  }
  return null;
}

function arrowIntoRawMdxFallback(editor: Editor, dir: 'up' | 'down' | 'left' | 'right'): boolean {
  const { state, view } = editor;
  if (!view.endOfTextblock(dir)) return false;
  const nextSel = computeArrowIntoTargetAtBoundary(state, dir);
  if (!nextSel) return false;
  view.dispatch(state.tr.setSelection(nextSel));
  return true;
}

export const RawMdxFallback = BaseRawMdxFallback.extend({
  addKeyboardShortcuts() {
    return {
      ArrowLeft: ({ editor }) => arrowIntoRawMdxFallback(editor, 'left'),
      ArrowRight: ({ editor }) => arrowIntoRawMdxFallback(editor, 'right'),
      ArrowUp: ({ editor }) => arrowIntoRawMdxFallback(editor, 'up'),
      ArrowDown: ({ editor }) => arrowIntoRawMdxFallback(editor, 'down'),
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(LazyRawMdxFallbackView, {
      attrs: ({ node }) => ({ 'data-reason': node.attrs.reason }),
      className: TEXT_SHOWN_BY_THE_BOX_ALONE,
      stopEvent: () => true,
      ignoreMutation: () => true,
    });
  },
});
