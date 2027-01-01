import { Extension } from '@tiptap/core';
import type { ResolvedPos } from '@tiptap/pm/model';
import { Plugin, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { selectAnew } from '../selection/place-caret';

function goesToLineEdge({ key, metaKey, ctrlKey, altKey }: KeyboardEvent): boolean {
  if (ctrlKey || altKey) return false;
  return metaKey ? key === 'ArrowLeft' || key === 'ArrowRight' : key === 'Home' || key === 'End';
}

function uneditablePartAtCaret({ dom }: EditorView): Element | null {
  const node = dom.ownerDocument.getSelection()?.focusNode;
  const element = node instanceof Element ? node : node?.parentElement;
  const part = element?.closest('[contenteditable="false"]');
  return part && dom.contains(part) ? part : null;
}

function textblockDepth($pos: ResolvedPos): number {
  let { depth } = $pos;
  while (depth > 0 && !$pos.node(depth).isTextblock) depth -= 1;
  return depth;
}

function selectionToLineEdge(
  view: EditorView,
  part: Element,
  event: KeyboardEvent,
): TextSelection | null {
  const { doc, selection } = view.state;
  const $part = doc.resolve(view.posAtDOM(part, 0));
  const depth = textblockDepth($part);
  const block = depth > 0 ? view.nodeDOM($part.before(depth)) : null;
  if (!(block instanceof HTMLElement)) return null;
  const isRightToLeft = getComputedStyle(block).direction === 'rtl';
  const goesToStart = event.metaKey
    ? (event.key === 'ArrowLeft') !== isRightToLeft
    : event.key === 'Home';
  const besideInline = (pos: number) => {
    const $pos = doc.resolve(pos);
    if (!$pos.parent.isInline) return pos;
    return goesToStart ? $pos.before() : $pos.after();
  };
  const besidePart = besideInline(
    goesToStart ? $part.pos : $part.pos + ($part.nodeAfter?.nodeSize ?? 0),
  );
  const { left, right } = block.getBoundingClientRect();
  const rowEntered = Array.from(part.getClientRects()).at(goesToStart ? -1 : 0);
  const found =
    rowEntered &&
    view.posAtCoords({
      left: goesToStart === isRightToLeft ? right - 1 : left + 1,
      top: (rowEntered.top + rowEntered.bottom) / 2,
    });
  const isInBlock = found && found.pos >= $part.start(depth) && found.pos <= $part.end(depth);
  const rowEdge = isInBlock ? besideInline(found.pos) : besidePart;
  const edge = goesToStart ? Math.min(rowEdge, besidePart) : Math.max(rowEdge, besidePart);
  return TextSelection.create(doc, event.shiftKey ? selection.anchor : edge, edge);
}

export const LineEdgeKeys = Extension.create({
  name: 'lineEdgeKeys',

  addProseMirrorPlugins() {
    let pressed: KeyboardEvent | null = null;
    const pressedSelection = (view: EditorView) => {
      const part = pressed && uneditablePartAtCaret(view);
      return pressed && part && selectionToLineEdge(view, part, pressed);
    };
    const settle = (view: EditorView) => {
      const selection = pressedSelection(view);
      pressed = null;
      if (!selection) return;
      view.dispatch(view.state.tr.setSelection(selection).scrollIntoView());
      selectAnew(view);
    };
    return [
      new Plugin({
        props: {
          adjustSelectionFromDOM: (view, selection) => {
            const isInChangedText = selection.$head.doc !== view.state.doc;
            return (!isInChangedText && pressedSelection(view)) || selection;
          },
          handleDOMEvents: {
            keydown: (view, event) => {
              settle(view);
              const isInText = view.editable && view.state.selection instanceof TextSelection;
              if (isInText && goesToLineEdge(event)) pressed = event;
              return false;
            },
            keyup: (view) => {
              settle(view);
              return false;
            },
            mousedown: () => {
              pressed = null;
              return false;
            },
          },
        },
        view: (view) => {
          const { ownerDocument } = view.dom;
          const caretMoved = () => settle(view);
          ownerDocument.addEventListener('selectionchange', caretMoved, true);
          return {
            destroy: () => ownerDocument.removeEventListener('selectionchange', caretMoved, true),
          };
        },
      }),
    ];
  },
});
