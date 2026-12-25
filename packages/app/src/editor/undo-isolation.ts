import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { yUndoPluginKey } from '@tiptap/y-tiptap';
import type { UndoManager } from 'yjs';

export function undoManagerOf(state: EditorState): UndoManager | undefined {
  const undoState: { undoManager?: UndoManager } | undefined = yUndoPluginKey.getState(state);
  return undoState?.undoManager;
}

export function dispatchAsOwnUndoStep(view: EditorView, tr: Transaction): void {
  runAsOwnUndoStep(undoManagerOf(view.state), () => view.dispatch(tr));
}

export function runAsOwnUndoStep<Result>(
  undoManager: UndoManager | undefined,
  change: () => Result,
): Result {
  undoManager?.stopCapturing();
  try {
    return change();
  } finally {
    undoManager?.stopCapturing();
  }
}
