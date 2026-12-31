import { Extension } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { NodeSelection, Plugin, TextSelection, type Transaction } from '@tiptap/pm/state';
import { ReplaceStep } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { shownTextCaretFrom } from '../block-ux/keyboard-nav';
import { gapCursorAt, isShown, isShownAt, isShownSelection } from '../selection/place-caret';
import { isYSyncTransaction } from '../ysync-positions';

function isTabPanel(view: EditorView, pos: number): boolean {
  const { parent } = view.state.doc.resolve(pos);
  const dom = view.nodeDOM(pos);
  const isDrawnAsPanel = dom instanceof Element && dom.matches('.react-renderer');
  return parent.attrs.componentName === 'Tabs' && isDrawnAsPanel;
}

function startOfDeletedBlocks({ doc, steps }: Transaction): number | null {
  const deletions = steps
    .filter((step) => step instanceof ReplaceStep)
    .filter(({ slice }) => slice.size === 0);
  if (!deletions.length || deletions.length < steps.length) return null;
  const start = Math.min(...deletions.map(({ from }) => from));
  return doc.resolve(start).parent.inlineContent ? null : start;
}

function takesTabOrHiddenBlock(view: EditorView, { steps }: Transaction): boolean {
  let takesOne = false;
  steps[0]?.getMap().forEach((from, to) => {
    view.state.doc.nodesBetween(from, to, (block, pos) => {
      const isWhole = block.isBlock && from <= pos && pos + block.nodeSize <= to;
      takesOne ||= isWhole && (isTabPanel(view, pos) || !isShown(view, view.nodeDOM(pos)));
      return !takesOne && !block.inlineContent;
    });
  });
  return takesOne;
}

export const CursorStaysShown = Extension.create({
  name: 'cursorStaysShown',

  addProseMirrorPlugins() {
    let view: EditorView | undefined;
    let isHeldDeletion = false;
    return [
      new Plugin({
        view(shown) {
          view = shown;
          return {
            destroy() {
              view = undefined;
            },
          };
        },
        props: {
          handleDOMEvents: {
            keydown(_view, { key, repeat }) {
              isHeldDeletion = repeat && (key === 'Backspace' || key === 'Delete');
              queueMicrotask(() => {
                isHeldDeletion = false;
              });
              return false;
            },
          },
          handleKeyDown({ state }) {
            const isBlockSelected = state.selection instanceof NodeSelection;
            if (!isHeldDeletion || !isBlockSelected || !view) return false;
            return takesTabOrHiddenBlock(view, state.tr.deleteSelection());
          },
        },
        filterTransaction(transaction) {
          if (!isHeldDeletion || !view || isYSyncTransaction(transaction)) return true;
          return !takesTabOrHiddenBlock(view, transaction);
        },
        appendTransaction([deleted], before, { doc, selection, tr }) {
          if (view?.state !== before || isYSyncTransaction(deleted)) return null;
          const start = startOfDeletedBlocks(deleted);
          const isMarking = selection instanceof TextSelection && !selection.empty;
          if (start === null || isMarking || isTabPanel(view, start)) return null;
          const toBefore = deleted.mapping.invert();
          const isInSight =
            isShownSelection(view, before.selection) || isShown(view, view.nodeDOM(start));
          if (!isInSight || isShownAt(view, toBefore.map(selection.from))) return null;
          const $start = doc.resolve(start);
          const caret =
            shownTextCaretFrom(view, before.doc.resolve(start), -1) ??
            shownTextCaretFrom(view, before.doc.resolve(toBefore.map(start)), 1);
          const inWords = caret && TextSelection.create(doc, deleted.mapping.map(caret.from));
          return tr.setSelection(gapCursorAt($start) ?? inWords ?? new GapCursor($start));
        },
      }),
    ];
  },
});
