import { incrementJsxArrowNodeSelectFailed } from '@inkeep/openknowledge-core/metrics/parse-health';
import type { Editor } from '@tiptap/core';
import { Extension, isiOS, isMacOS } from '@tiptap/core';
import type { Node as PMNode, ResolvedPos } from '@tiptap/pm/model';
import { NodeSelection, Selection, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { DOCUMENT_SCROLL_HOST_SELECTOR } from '../document-scrollports.ts';
import { isLocalUserActivityOrigin } from '../extensions/autonomous-fragment-edit.ts';
import {
  isSelfClosingComponent,
  positionOutsideSelfClosingComponent,
} from '../extensions/self-closing-component-selection.ts';
import { gapCursorAt, isShownSelection } from '../selection/place-caret.ts';

type ArrowDirection = 'up' | 'down' | 'left' | 'right';

function isBlockWithoutContentAt(doc: PMNode, pos: number): boolean {
  const node = doc.nodeAt(pos);
  return node?.isBlock === true && !node.isTextblock && node.childCount === 0;
}

function tryL0NodeSelect(editor: Editor, dir: ArrowDirection): boolean {
  const { state, view } = editor;
  if (!state.selection.empty) return false;
  if (!view.endOfTextblock(dir)) return false;

  const $head = state.selection.$head;
  const isForward = dir === 'down' || dir === 'right';

  let adj: ReturnType<typeof state.doc.nodeAt> | null = null;
  let adjPos = -1;
  if (isForward) {
    const afterPos = $head.after();
    if (afterPos >= state.doc.content.size) return false;
    adj = state.doc.nodeAt(afterPos);
    adjPos = afterPos;
  } else {
    const beforePos = $head.before();
    if (beforePos <= 0) return false;
    const $beforePos = state.doc.resolve(beforePos);
    adj = $beforePos.nodeBefore;
    if (!adj) return false;
    adjPos = beforePos - adj.nodeSize;
  }

  if (!adj) return false;
  if (adj.type.name !== 'jsxComponent') return false;
  if (adj.childCount !== 0) return false;
  if (!NodeSelection.isSelectable(adj)) return false;

  try {
    const sel = NodeSelection.create(state.doc, adjPos);
    editor.view.dispatch(state.tr.setSelection(sel).scrollIntoView());
    return true;
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    incrementJsxArrowNodeSelectFailed(dir);
    console.warn(
      JSON.stringify({
        event: 'jsx-component-arrow-node-select-failed',
        direction: dir,
        tier: 'L0',
        reason: err.message.slice(0, 500),
      }),
    );
    return true;
  }
}

function tryExitCompoundJsxUp(editor: Editor): boolean {
  const { state, view } = editor;
  if (!(state.selection instanceof TextSelection)) return false;
  if (!state.selection.empty) return false;
  if (!view.endOfTextblock('up')) return false;

  const $head = state.selection.$head;

  let jsxDepth = -1;
  for (let d = $head.depth - 1; d >= 1; d--) {
    if ($head.node(d).type.name === 'jsxComponent') {
      jsxDepth = d;
      break;
    }
  }
  if (jsxDepth < 0) return false;

  for (let d = $head.depth; d > jsxDepth; d--) {
    if ($head.index(d - 1) !== 0) return false;
  }

  const exitPos = $head.before(jsxDepth);

  try {
    const $exitPos = state.doc.resolve(exitPos);
    const found = Selection.findFrom($exitPos, -1, true);
    if (!found || !(found instanceof TextSelection)) return false;
    editor.view.dispatch(state.tr.setSelection(found).scrollIntoView());
    return true;
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    incrementJsxArrowNodeSelectFailed('up');
    console.warn(
      JSON.stringify({
        event: 'jsx-component-arrow-node-select-failed',
        direction: 'up',
        tier: 'L2c',
        reason: err.message.slice(0, 500),
      }),
    );
    return true;
  }
}

function tryEnterCompoundJsx(editor: Editor, dir: ArrowDirection): boolean {
  const { state, view } = editor;
  if (!(state.selection instanceof TextSelection)) return false;
  if (!state.selection.empty) return false;
  if (!view.endOfTextblock(dir)) return false;

  const $head = state.selection.$head;
  const isForward = dir === 'down' || dir === 'right';

  let adj: ReturnType<typeof state.doc.nodeAt> | null = null;
  let adjPos = -1;
  if (isForward) {
    const afterPos = $head.after();
    if (afterPos >= state.doc.content.size) return false;
    adj = state.doc.nodeAt(afterPos);
    adjPos = afterPos;
  } else {
    const beforePos = $head.before();
    if (beforePos <= 0) return false;
    const $beforePos = state.doc.resolve(beforePos);
    adj = $beforePos.nodeBefore;
    if (!adj) return false;
    adjPos = beforePos - adj.nodeSize;
  }

  if (!adj) return false;
  if (adj.type.name !== 'jsxComponent') return false;
  if (adj.childCount === 0) return false;

  const adjEnd = adjPos + adj.nodeSize;

  try {
    const fromPos = isForward ? adjPos + 1 : adjEnd - 1;
    const found = Selection.findFrom(state.doc.resolve(fromPos), isForward ? 1 : -1, true);
    if (!found || !(found instanceof TextSelection)) return false;
    if (found.$head.pos <= adjPos || found.$head.pos >= adjEnd) return false;
    editor.view.dispatch(state.tr.setSelection(found).scrollIntoView());
    return true;
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    incrementJsxArrowNodeSelectFailed(dir);
    console.warn(
      JSON.stringify({
        event: 'jsx-component-arrow-node-select-failed',
        direction: dir,
        tier: 'L2d',
        reason: err.message.slice(0, 500),
      }),
    );
    return true;
  }
}

function tryLeaveSelfClosingComponentUp(editor: Editor): boolean {
  const { state } = editor;
  const { selection } = state;
  if (!(selection instanceof NodeSelection) || !isSelfClosingComponent(selection.node)) {
    return false;
  }
  const above = Selection.findFrom(state.doc.resolve(selection.from), -1);
  if (!above) return false;
  editor.view.dispatch(state.tr.setSelection(above).scrollIntoView());
  return true;
}

const CALLOUTS: ReadonlySet<unknown> = new Set(['Callout', 'GFMCallout']);

function takeOutEmptyCallout({ state, view }: Editor): boolean {
  const { $from, empty } = state.selection;
  const { isTextblock, content } = $from.parent;
  if (!empty || $from.depth < 2 || !isTextblock || content.size > 0) return false;
  const { attrs, childCount } = $from.node(-1);
  if (!CALLOUTS.has(attrs.componentName) || attrs.props.title || childCount > 1) return false;
  const start = $from.before(-1);
  const line = state.schema.nodes.paragraph.create();
  const tr = state.tr.replaceWith(start, $from.after(-1), line);
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, start + 1)).scrollIntoView());
  return true;
}

export function lastShownCaret(view: EditorView, $end: ResolvedPos): Selection | null {
  const { doc } = $end;
  let caret = Selection.findFrom($end, -1, true);
  while (caret) {
    const isInText = positionOutsideSelfClosingComponent(doc, caret.from) === caret.from;
    if (isInText && isShownSelection(view, caret)) return caret;
    caret = Selection.findFrom(doc.resolve(caret.$from.before()), -1, true);
  }
  return null;
}

function isBlockShownFrom(view: EditorView, start: number): boolean {
  const { doc } = view.state;
  let isShown = false;
  doc.nodesBetween(start, doc.content.size, (_node, pos) => {
    if (pos < start) return true;
    const dom = view.nodeDOM(pos);
    isShown ||= dom instanceof Element && dom.checkVisibility();
    return false;
  });
  return isShown;
}

function caretEndingPage(view: EditorView): Selection | null {
  const { doc } = view.state;
  const caret = lastShownCaret(view, doc.resolve(doc.content.size));
  return caret && !isBlockShownFrom(view, caret.$head.after()) ? caret : null;
}

function scrollToLastBlock(view: EditorView): void {
  const { doc } = view.state;
  const block = view.nodeDOM(doc.content.size - (doc.lastChild?.nodeSize ?? 0));
  const pane = view.dom.closest(DOCUMENT_SCROLL_HOST_SELECTOR);
  if (!(block instanceof Element) || !pane) return;
  const { top, bottom } = pane.getBoundingClientRect();
  const coveredHeight = Number.parseFloat(getComputedStyle(pane).scrollPaddingBottom);
  const end = block.getBoundingClientRect().bottom;
  if (end < top || end > bottom - coveredHeight) block.scrollIntoView({ block: 'end' });
}

function goToPageEnd({ view }: Editor): boolean {
  const { doc, selection, tr } = view.state;
  const $end = doc.resolve(doc.content.size);
  const isBehindLastBlock = selection.empty && selection.head === $end.pos;
  const place = isBehindLastBlock
    ? selection
    : (caretEndingPage(view) ?? gapCursorAt($end) ?? lastShownCaret(view, $end));
  if (!place) return false;
  scrollToLastBlock(view);
  view.dispatch(tr.setSelection(place).scrollIntoView());
  return true;
}

function extendToPageEnd({ view }: Editor): boolean {
  const { doc, selection, tr } = view.state;
  const { $anchor, anchor, to } = selection;
  if (to < doc.content.size) {
    const caret = caretEndingPage(view);
    const endsInText = caret && (caret.$head.parentOffset > 0 || caret.$head.sameParent($anchor));
    tr.setSelection(TextSelection.create(doc, anchor, endsInText ? caret.head : doc.content.size));
  }
  scrollToLastBlock(view);
  view.dispatch(tr.scrollIntoView());
  return true;
}

export const KeyboardNav = Extension.create<object, { escapedInText: boolean }>({
  name: 'keyboardNav',
  priority: 50,

  addStorage() {
    return { escapedInText: false };
  },

  onTransaction({ transaction }) {
    if (!isLocalUserActivityOrigin(transaction)) return;
    if (transaction.selectionSet || transaction.docChanged) this.storage.escapedInText = false;
  },

  onBlur() {
    this.storage.escapedInText = false;
  },

  addKeyboardShortcuts() {
    const goToEnd = ({ editor }: { editor: Editor }) => goToPageEnd(editor);
    const extendToEnd = ({ editor }: { editor: Editor }) => extendToPageEnd(editor);
    return {
      ...(isMacOS() || isiOS()
        ? { 'Mod-ArrowDown': goToEnd, 'Shift-Mod-ArrowDown': extendToEnd, 'Shift-End': extendToEnd }
        : { 'Mod-End': goToEnd, 'Shift-Mod-End': extendToEnd }),

      Backspace: ({ editor }) => takeOutEmptyCallout(editor),
      'Mod-Backspace': ({ editor }) => takeOutEmptyCallout(editor),

      Escape: ({ editor }) => {
        const { state } = editor;

        if (state.selection instanceof NodeSelection) {
          if (state.selection.$from.depth === 0) {
            editor.commands.blur();
            return true;
          }
          const pos = state.selection.from + state.selection.node.nodeSize;
          const $pos = state.doc.resolve(Math.min(pos, state.doc.content.size));
          const sel = TextSelection.near($pos);
          editor.view.dispatch(state.tr.setSelection(sel));
          return true;
        }

        const { selection } = state;
        const caret = selection.empty ? selection : lastShownCaret(editor.view, selection.$head);
        if (this.storage.escapedInText || !caret) return editor.commands.blur();
        if (caret !== selection) editor.view.dispatch(state.tr.setSelection(caret));
        this.storage.escapedInText = true;
        return true;
      },

      ArrowUp: ({ editor }) => {
        if (tryL0NodeSelect(editor, 'up')) return true;
        if (tryExitCompoundJsxUp(editor)) return true;
        if (tryEnterCompoundJsx(editor, 'up')) return true;
        if (tryLeaveSelfClosingComponentUp(editor)) return true;

        const { state } = editor;
        if (!(state.selection instanceof NodeSelection)) return false;

        const prevNode = state.selection.$from.nodeBefore;
        if (!prevNode) return false;

        const prevNodePos = state.selection.from - prevNode.nodeSize;
        if (!isBlockWithoutContentAt(state.doc, prevNodePos)) return false;

        try {
          const sel = NodeSelection.create(state.doc, prevNodePos);
          editor.view.dispatch(state.tr.setSelection(sel).scrollIntoView());
          return true;
        } catch (err) {
          if (!(err instanceof RangeError)) throw err;
          incrementJsxArrowNodeSelectFailed('up');
          console.warn(
            JSON.stringify({
              event: 'jsx-component-arrow-node-select-failed',
              direction: 'up',
              tier: 'L2',
              reason: err.message.slice(0, 500),
            }),
          );
          return false;
        }
      },

      ArrowDown: ({ editor }) => {
        if (tryL0NodeSelect(editor, 'down')) return true;
        if (tryEnterCompoundJsx(editor, 'down')) return true;

        const { state } = editor;
        if (!(state.selection instanceof NodeSelection)) return false;

        const pos = state.selection.from;
        const nodeSize = state.selection.node.nodeSize;
        const nextPos = pos + nodeSize;

        if (nextPos >= state.doc.content.size) return false;
        if (!isBlockWithoutContentAt(state.doc, nextPos)) return false;

        try {
          const sel = NodeSelection.create(state.doc, nextPos);
          editor.view.dispatch(state.tr.setSelection(sel).scrollIntoView());
          return true;
        } catch (err) {
          if (!(err instanceof RangeError)) throw err;
          incrementJsxArrowNodeSelectFailed('down');
          console.warn(
            JSON.stringify({
              event: 'jsx-component-arrow-node-select-failed',
              direction: 'down',
              tier: 'L2',
              reason: err.message.slice(0, 500),
            }),
          );
          return false;
        }
      },

      ArrowLeft: ({ editor }) =>
        tryL0NodeSelect(editor, 'left') || tryEnterCompoundJsx(editor, 'left'),

      ArrowRight: ({ editor }) =>
        tryL0NodeSelect(editor, 'right') || tryEnterCompoundJsx(editor, 'right'),

      Enter: ({ editor }) => {
        const { state } = editor;
        if (!(state.selection instanceof TextSelection)) return false;
        if (!state.selection.empty) return false;

        const $from = state.selection.$from;

        const parentNode = $from.parent;
        if (parentNode.type.name !== 'paragraph' || parentNode.textContent !== '') return false;

        if ($from.depth < 2) return false;

        let componentDepth = -1;
        for (let d = $from.depth - 1; d >= 1; d--) {
          if ($from.node(d).type.name === 'jsxComponent') {
            componentDepth = d;
            break;
          }
        }
        if (componentDepth < 0) return false;

        const componentNode = $from.node(componentDepth);
        const paragraphIndex = $from.index(componentDepth);
        if (paragraphIndex !== componentNode.childCount - 1) return false;

        const insertPos = $from.after(componentDepth);
        if (insertPos > state.doc.content.size) return false;

        const tr = state.tr;
        const emptyParaFrom = $from.before($from.depth);
        const emptyParaTo = $from.after($from.depth);
        tr.delete(emptyParaFrom, emptyParaTo);

        const adjustedInsertPos = insertPos - (emptyParaTo - emptyParaFrom);
        const newPara = state.schema.nodes.paragraph.create();
        tr.insert(adjustedInsertPos, newPara);

        const cursorPos = adjustedInsertPos + 1;
        tr.setSelection(TextSelection.create(tr.doc, cursorPos));
        editor.view.dispatch(tr.scrollIntoView());
        return true;
      },
    };
  },
});
