import { NodeSelection, Plugin, Selection, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { lastInputWasTouch, trackInputModality } from '@/lib/input-modality';
import { isRenderedElement } from '../utils/rendered-element.ts';

export function isComponentChromeTarget(
  editorDom: HTMLElement,
  target: EventTarget | null,
): boolean {
  if (!(target instanceof Element)) return false;
  const island = target.closest('[contenteditable="false"]');
  if (!island || island === editorDom || !editorDom.contains(island)) return false;
  if (island.hasAttribute('data-self-closing-block')) return true;
  const wrapper = island.closest('.jsx-component-wrapper');
  if (!wrapper) return false;
  const content = wrapper.querySelector('[data-node-view-content]');
  if (!content || content.getAttribute('contenteditable') === 'false') return true;
  return !content.contains(island);
}

function selectTextInsteadOfDraggingComponent(view: EditorView, event: MouseEvent): void {
  if (lastInputWasTouch()) return;
  if (event.button !== 0 || event.metaKey || event.ctrlKey) return;
  const { target } = event;
  if (!(target instanceof Element) || !target.closest('.jsx-component-wrapper')) return;
  if (target.closest('[contenteditable]') !== view.dom) return;
  const isInPadding = target
    .closest('.jsx-component-wrapper, [data-node-view-content]')
    ?.matches('.jsx-component-wrapper');
  const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!hit || hit.inside < 0) return;
  const { doc, selection, tr } = view.state;
  const pressed = doc.nodeAt(hit.inside);
  const isBesideText = isInPadding || pressed?.type.name === 'jsxComponent';
  const isInSelectedComponent =
    selection instanceof NodeSelection &&
    selection.node.type.name === 'jsxComponent' &&
    selection.from <= hit.pos &&
    hit.pos <= selection.to;
  if (!pressed || (!isBesideText && !isInSelectedComponent)) return;
  const $pos = doc.resolve(hit.pos);
  const side = hit.affinity || 1;
  const caret = [side, -side]
    .map((direction) => Selection.findFrom($pos, direction, true))
    .find((found) => found && found.from > hit.inside && found.to < hit.inside + pressed.nodeSize);
  if (!caret) return;
  const linePos = caret.$head.before();
  const line = view.nodeDOM(linePos);
  if (!(line instanceof HTMLElement) || !isRenderedElement(line)) return;
  if (!selection.empty && !event.shiftKey) {
    view.dispatch(tr.setSelection(caret).setMeta('pointer', true));
  }
  if (!isBesideText) return;
  const text = view.coordsAtPos(caret.head, side);
  const clientY = (text.top + text.bottom) / 2;
  const besidePointer = view.posAtCoords({ left: event.clientX, top: clientY });
  const keepsCaret = besidePointer?.pos === caret.head && besidePointer.inside === linePos;
  event.preventDefault();
  view.dom.dispatchEvent(
    new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
      clientX: keepsCaret ? event.clientX : text.left,
      clientY,
      button: event.button,
      buttons: event.buttons,
      detail: event.detail,
      shiftKey: event.shiftKey,
      altKey: event.altKey,
    }),
  );
}

export function componentChromePressPlugin(): Plugin {
  return new Plugin({
    view(view) {
      trackInputModality();
      const onMouseDown = (event: MouseEvent) => selectTextInsteadOfDraggingComponent(view, event);
      view.dom.addEventListener('mousedown', onMouseDown, true);
      return { destroy: () => view.dom.removeEventListener('mousedown', onMouseDown, true) };
    },
    props: {
      handleDOMEvents: {
        mousedown: (view, event) => {
          if (isComponentChromeTarget(view.dom, event.target)) return true;
          if (view.editable && !view.hasFocus()) view.focus();
          return false;
        },
      },
      handleClickOn(view, pos, node, _nodePos, _event, direct) {
        const { selection } = view.state;
        if (
          !direct &&
          node.type.name === 'jsxComponent' &&
          view.editable &&
          view.hasFocus() &&
          selection instanceof TextSelection &&
          selection.empty &&
          selection.head === pos &&
          view.dom.ownerDocument.getSelection()?.rangeCount === 0
        ) {
          view.focus();
        }
        return false;
      },
    },
  });
}
