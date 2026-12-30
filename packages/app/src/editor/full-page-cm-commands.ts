import { foldedRanges, indentUnit, unfoldEffect } from '@codemirror/language';
import { openSearchPanel } from '@codemirror/search';
import { EditorView, runScopeHandlers } from '@codemirror/view';
import {
  sourcePositionsAt,
  sourceSelectionPlace,
  sourceTextOf,
  sourceUndoManager,
} from '@/components/text-source-collab';
import { jsonFormattingEdits } from '@/lib/format-json';
import { documentLineageId } from './extensions/doc-context';
import type { FullPageCmCommands } from './full-page-cm-views';
import { markSearchHit } from './plugins/landing-flash-source';
import { type HeldInput, keyboardEventFor, pasteEventFor } from './rename-focus-held-input';
import { runAsOwnUndoStep } from './undo-isolation';

function replayHeldInput(view: EditorView, input: readonly HeldInput[]): void {
  if (view.state.readOnly || !view.state.facet(EditorView.editable)) return;
  for (const item of input) {
    if (item.kind === 'key') {
      runScopeHandlers(view, keyboardEventFor(item), 'editor');
      continue;
    }
    if (item.kind === 'paste') {
      runAsOwnUndoStep(sourceUndoManager(view), () =>
        view.contentDOM.dispatchEvent(pasteEventFor(item)),
      );
      continue;
    }
    const { from, to } = view.state.selection.main;
    const insert = () =>
      view.state.update(view.state.replaceSelection(item.text), {
        userEvent: 'input.type',
        scrollIntoView: true,
      });
    const handled = view.state
      .facet(EditorView.inputHandler)
      .some((handler) => handler(view, from, to, item.text, insert));
    if (!handled) view.dispatch(insert());
  }
}

function revealRange(view: EditorView, range: { from: number; to: number } | null): void {
  view.dispatch(
    range === null
      ? { effects: EditorView.scrollIntoView(0, { y: 'start' }) }
      : {
          selection: { anchor: range.from, head: range.to },
          effects: EditorView.scrollIntoView(range.from, { y: 'center' }),
        },
  );
}

function showPosition(view: EditorView, position: number): void {
  const effects = [EditorView.scrollIntoView(position, { y: 'center' })];
  foldedRanges(view.state).between(position, position, (from, to) => {
    effects.push(unfoldEffect.of({ from, to }));
  });
  view.dispatch({ effects });
}

function formatJson(view: EditorView): 'formatted' | 'invalid' {
  const edits = jsonFormattingEdits(view.state.doc.toString(), view.state.facet(indentUnit));
  if (edits === null) return 'invalid';
  if (edits.length > 0) view.dispatch({ changes: edits });
  view.focus();
  return 'formatted';
}

export const fullPageCmCommands: FullPageCmCommands = {
  pageId(view) {
    const document = sourceUndoManager(view)?.doc;
    return document === undefined ? null : documentLineageId(document);
  },
  replayHeldInput,
  selectionPlace: sourceSelectionPlace,
  positionsAt: sourcePositionsAt,
  markSearchHit,
  revealRange,
  sourceTextOf,
  showPosition,
  formatJson,
  openFind: openSearchPanel,
  hasEditHistory(view) {
    const history = sourceUndoManager(view);
    return history !== undefined && (history.canUndo() || history.canRedo());
  },
};
