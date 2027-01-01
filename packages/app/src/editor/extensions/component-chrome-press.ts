import { GapCursor } from '@tiptap/pm/gapcursor';
import { NodeSelection, Plugin, Selection, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { lastInputWasTouch, trackInputModality } from '@/lib/input-modality';
import { DOCUMENT_SCROLL_HOST_SELECTOR, focusPageForReading } from '../document-scrollports';
import { isRenderedElement } from '../utils/rendered-element.ts';
import { positionsAt, type SelectionPlace, selectionPlace } from '../ysync-positions';
import { isSelfClosingComponent } from './self-closing-component-selection.ts';
import { caretBetweenBlocks } from './tab-selection.ts';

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

const CLICK_REACH_PX = 8;

interface PressBetweenBlocks {
  readonly clientX: number;
  readonly clientY: number;
  readonly caret: SelectionPlace | undefined;
}

function pressBetweenBlocks(view: EditorView, event: MouseEvent): PressBetweenBlocks | undefined {
  if (lastInputWasTouch() || event.button !== 0 || event.detail !== 1) return undefined;
  if (event.shiftKey || event.metaKey || event.ctrlKey) return undefined;
  const { target, clientX, clientY } = event;
  if (!(target instanceof Element)) return undefined;
  const component = target.closest('.jsx-component-wrapper');
  if (!component) return undefined;
  const isAboveComponent = target === component && clientY < component.getBoundingClientRect().top;
  if (!isAboveComponent && target.closest('[contenteditable]') !== view.dom) return undefined;
  const hit = view.posAtCoords({ left: clientX, top: clientY });
  const caret = hit && caretBetweenBlocks(view, view.state.doc.resolve(hit.pos), clientY);
  if (!caret || (!isAboveComponent && !(caret instanceof GapCursor))) return undefined;
  return { clientX, clientY, caret: selectionPlace(view.state, caret) };
}

function finishClickBetweenBlocks(
  view: EditorView,
  press: PressBetweenBlocks,
  event: MouseEvent,
): void {
  const moved = Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY);
  const caret = positionsAt(view.state, press.caret);
  if (moved > CLICK_REACH_PX || !caret) return;
  event.preventDefault();
  const { doc, tr } = view.state;
  const $caret = doc.resolve(caret.head);
  const selection = $caret.parent.inlineContent ? new TextSelection($caret) : new GapCursor($caret);
  view.dispatch(tr.setSelection(selection).setMeta('pointer', true).scrollIntoView());
  view.focus();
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

function letGoOfMark(view: EditorView, place: SelectionPlace | undefined): boolean {
  if (view.isDestroyed || !view.hasFocus()) return false;
  const { selection } = view.state;
  const marked = positionsAt(view.state, place);
  if (selection.empty || selection.anchor !== marked?.anchor || selection.head !== marked.head)
    return false;
  view.dom.blur();
  focusPageForReading(view.dom.closest(DOCUMENT_SCROLL_HOST_SELECTOR));
  const { $head } = view.state.selection;
  const caret = Selection.findFrom($head, 1, true) ?? Selection.findFrom($head, -1, true);
  if (caret) view.dispatch(view.state.tr.setSelection(caret));
  return true;
}

export function componentChromePressPlugin(): Plugin {
  let pressed: SelectionPlace | undefined;
  let clicked: SelectionPlace | undefined;
  let pressedBetweenBlocks: PressBetweenBlocks | undefined;
  const finishClick = (view: EditorView): boolean => {
    const place = clicked;
    clicked = undefined;
    return letGoOfMark(view, place);
  };
  return new Plugin({
    view(view) {
      trackInputModality();
      const onPointerDown = () => {
        pressed = selectionPlace(view.state);
      };
      const onMouseDown = (event: MouseEvent) => {
        const press = pressBetweenBlocks(view, event);
        selectTextInsteadOfDraggingComponent(view, event);
        pressedBetweenBlocks = press;
      };
      const onClick = (event: MouseEvent) => {
        if (pressedBetweenBlocks) finishClickBetweenBlocks(view, pressedBetweenBlocks, event);
        pressedBetweenBlocks = undefined;
        if (event.detail === 0 || event.button !== 0 || lastInputWasTouch()) return;
        const { selection } = view.state;
        const { target } = event;
        if (event.shiftKey || !view.editable || !(target instanceof Element)) return;
        if (target.closest('[contenteditable]')?.getAttribute('contenteditable') !== 'false')
          return;
        if (
          selection instanceof NodeSelection &&
          (selection.node.isInline ||
            selection.node.isAtom ||
            isSelfClosingComponent(selection.node)) &&
          view.nodeDOM(selection.from)?.contains(target)
        )
          return;
        clicked = pressed;
        setTimeout(() => requestAnimationFrame(() => finishClick(view)));
      };
      view.dom.addEventListener('pointerdown', onPointerDown, true);
      view.dom.addEventListener('mousedown', onMouseDown, true);
      view.dom.addEventListener('click', onClick, true);
      return {
        destroy() {
          view.dom.removeEventListener('pointerdown', onPointerDown, true);
          view.dom.removeEventListener('mousedown', onMouseDown, true);
          view.dom.removeEventListener('click', onClick, true);
        },
      };
    },
    props: {
      handleDOMEvents: {
        keydown: finishClick,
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
