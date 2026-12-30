import { GapCursor } from '@tiptap/pm/gapcursor';
import type { Selection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { shownTextCaretFrom } from '../block-ux/keyboard-nav';
import { isInHiddenPart } from '../selection/place-caret';

export function caretOutsidePreview(view: EditorView, { $head }: Selection): Selection | null {
  if (
    $head.parent.type.name !== 'codeBlock' ||
    !isInHiddenPart(view, view.domAtPos($head.pos).node)
  )
    return null;
  const after = $head.doc.resolve($head.after());
  return (
    shownTextCaretFrom(view, after, 1) ??
    shownTextCaretFrom(view, $head.doc.resolve($head.before()), -1) ??
    new GapCursor(after)
  );
}
