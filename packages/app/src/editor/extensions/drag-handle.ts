import { offset, type VirtualElement } from '@floating-ui/dom';
import { incrementBlockGripClickSelectFailed } from '@inkeep/openknowledge-core/metrics/parse-health';
import { t } from '@lingui/core/macro';
import { type Editor, Extension } from '@tiptap/core';
import { DragHandlePlugin, normalizeNestedOptions } from '@tiptap/extension-drag-handle';
import type { Node as PmNode } from '@tiptap/pm/model';
import {
  type EditorState,
  NodeSelection,
  Plugin,
  PluginKey,
  type Selection,
  TextSelection,
  type Transaction,
} from '@tiptap/pm/state';
import type { XmlElement } from 'yjs';
import { createDragMenuLifecycle } from '../bubble-menu/drag-menu-lifecycle.ts';
import { OPT_OUT_ATTR } from '../clipboard/index.ts';
import { pieceFor, withoutTouchedHeadings } from '../clipboard/touched-headings.ts';
import { getDescriptor } from '../registry/index.ts';
import { getEntryLabel } from '../selection/entry-label.ts';
import {
  canAddChild,
  createChildNode,
  focusInsertedComponent,
} from '../slash-command/component-items.tsx';
import { isYSyncTransaction } from '../ysync-positions.ts';
import { getEditorPath } from './doc-context.ts';
import { GUTTER_PLUS_SVG } from './gutter-plus-icon.ts';
import { createListItemDragController } from './list-item-drag.ts';
import { copyPiecesFromOtherPages, type DraggedPiece } from './piece-from-other-page.ts';
import { posOfYElement, yElementAtPos } from './y-element-identity.ts';

const HANDLE_HEIGHT = 20;
const MAX_SINGLE_LINE_HEIGHT = 44;
const BODY_LINE_HEIGHT = 28;

export const blockDragHoverKey = new PluginKey('blockDragHover');

function describeBlockForGrip(node: PmNode | null): string {
  switch (node?.type.name) {
    case 'jsxComponent': {
      const componentName = (node.attrs.componentName as string | undefined) ?? '';
      if (!componentName) return t`Select block`;
      const name = getEntryLabel({ componentName });
      return t`Select ${name}`;
    }
    case 'listItem':
      return t`Select list item`;
    case 'paragraph':
      return t`Select paragraph`;
    case 'heading':
      return t`Select heading`;
    case 'codeBlock':
      return t`Select code block`;
    case 'table':
      return t`Select table`;
    case 'blockquote':
      return t`Select quote`;
    case 'thematicBreak':
      return t`Select separator`;
    default:
      return t`Select block`;
  }
}

function createBlockControlsElement(): {
  container: HTMLElement;
  addBtn: HTMLButtonElement;
  grip: HTMLButtonElement;
} {
  const container = document.createElement('div');
  container.className = 'ok-block-controls';
  container.setAttribute(OPT_OUT_ATTR, 'true');
  container.style.visibility = 'hidden';

  const addBtn = document.createElement('button');
  addBtn.className = 'ok-add-block-btn';
  addBtn.setAttribute('aria-label', t`Add block below`);
  addBtn.setAttribute('type', 'button');
  addBtn.innerHTML = GUTTER_PLUS_SVG;

  addBtn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });

  const grip = document.createElement('button');
  grip.className = 'ok-drag-grip';
  grip.setAttribute('type', 'button');
  grip.setAttribute('aria-label', t`Select block`);
  grip.setAttribute('tabindex', '-1');
  grip.innerHTML = `<svg aria-hidden="true" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-grip-vertical-icon lucide-grip-vertical"><circle cx="9" cy="12" r="1"/><circle cx="9" cy="5" r="1"/><circle cx="9" cy="19" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="5" r="1"/><circle cx="15" cy="19" r="1"/></svg>`;

  container.appendChild(addBtn);
  container.appendChild(grip);

  return { container, addBtn, grip };
}

function addBlockBelow(editor: Editor, hoveredNodePos: number, hoveredNode: PmNode): void {
  const { state, view } = editor;

  if (hoveredNode.type.name === 'listItem') {
    const $pos = state.doc.resolve(hoveredNodePos);
    addBlockBelow(editor, $pos.before(1), $pos.node(1));
    return;
  }

  if (hoveredNode.type.name === 'jsxComponent') {
    const componentName = (hoveredNode.attrs.componentName as string | undefined) ?? '';
    if (componentName) {
      const childName = getDescriptor(componentName).emptyChildName;
      if (childName && canAddChild(hoveredNode, childName)) {
        const insertPos = hoveredNodePos + 1 + hoveredNode.content.size;
        if (insertPos > state.doc.content.size) return;
        editor.chain().focus().insertContentAt(insertPos, createChildNode(childName)).run();
        focusInsertedComponent(editor, insertPos, getDescriptor(childName));
        return;
      }
    }
  }

  const insertAt = hoveredNodePos + hoveredNode.nodeSize;
  if (insertAt > state.doc.content.size) return;

  const { tr } = state;
  const paragraph = state.schema.nodes.paragraph?.create();
  if (!paragraph) return;

  tr.insert(insertAt, paragraph);
  const sel = TextSelection.near(tr.doc.resolve(insertAt + 1));
  tr.setSelection(sel).scrollIntoView();
  view.dispatch(tr);
  view.focus();

  editor.commands.insertContent('/');
}

function posAfterOwnEdits(
  block: PmNode,
  pos: number,
  transactions: readonly Transaction[],
): number | null {
  let from = pos;
  let to = pos + block.nodeSize;
  for (const transaction of transactions) {
    if (!transaction.docChanged) continue;
    if (isYSyncTransaction(transaction)) return null;
    const start = transaction.mapping.mapResult(from, 1);
    const end = transaction.mapping.mapResult(to, -1);
    if (start.deletedAcross || end.deletedAcross || start.pos >= end.pos) return null;
    from = start.pos;
    to = end.pos;
  }
  return from;
}

type Dragging = DraggedPiece & { readonly node?: NodeSelection };

function wholeNodesIn(state: EditorState, selection: Selection): XmlElement[] {
  const nodes: XmlElement[] = [];
  const { content, openStart, openEnd } = selection.content();
  const isWhole = selection instanceof NodeSelection || content.firstChild?.isBlock;
  if (openStart > 0 || openEnd > 0 || !isWhole) return nodes;
  state.doc.nodesBetween(selection.from, selection.to, (_node, pos) => {
    if (pos < selection.from) return true;
    const element = yElementAtPos(state, pos);
    if (element) nodes.push(element);
    return false;
  });
  return nodes;
}

function keepDraggedPieceCurrent(isListItemDrag: (state: EditorState) => boolean): Plugin {
  let taken: XmlElement[] = [];
  return new Plugin({
    view(editorView) {
      const { ownerDocument } = editorView.dom;
      const take = ({ target }: DragEvent) => {
        const { state } = editorView;
        const dragged: Dragging | null = editorView.dragging;
        if (!dragged) return;
        taken = wholeNodesIn(state, dragged.node ?? state.selection);
        target?.addEventListener('dragend', letGo, { once: true });
      };
      const letGo = () => {
        taken = [];
        editorView.dragging = null;
      };
      ownerDocument.addEventListener('dragstart', take);
      return {
        update(view, previous) {
          const { state } = view;
          const dragged: Dragging | null = view.dragging;
          if (!dragged || dragged.isFromOtherPage) return;
          if (state.doc === previous.doc || isListItemDrag(state)) return;
          if (taken.length === 0 && dragged.node) return;
          const pos = taken.length === 1 ? posOfYElement(state, taken[0]) : null;
          const node = pos === null ? undefined : NodeSelection.create(state.doc, pos);
          const current: Dragging = {
            slice: withoutTouchedHeadings((node ?? state.selection).content()),
            move: dragged.move,
            node,
          };
          view.dragging = current;
        },
        destroy() {
          ownerDocument.removeEventListener('dragstart', take);
        },
      };
    },
    props: {
      handleDOMEvents: {
        drop(view, event) {
          const isGone = taken.every((element) => posOfYElement(view.state, element) === null);
          if (taken.length > 0 && isGone) {
            event.preventDefault();
            return true;
          }
          const dragged: Dragging | null = view.dragging;
          const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
          if (dragged && !dragged.isFromOtherPage && at)
            view.dragging = {
              ...dragged,
              slice: pieceFor(view.state.doc.resolve(at.pos), dragged.slice),
            };
          return false;
        },
      },
    },
  });
}

export const BlockDragHandle = Extension.create({
  name: 'blockDragHandle',

  addProseMirrorPlugins() {
    const editor = this.editor;

    let currentNode: PmNode | null = null;
    let currentNodePos = -1;
    let press: { readonly doc: PmNode; readonly anchor: VirtualElement } | null = null;

    const hideHandle = () => {
      const { view } = editor;
      view.dispatch(view.state.tr.setMeta('hideDragHandle', true));
    };

    const endPress = () => {
      const pageChanged = press !== null && press.doc !== editor.state.doc;
      press = null;
      if (pageChanged) hideHandle();
    };

    const beginPress = (event: PointerEvent) => {
      const block = editor.view.nodeDOM(currentNodePos);
      if (event.button !== 0 || !(block instanceof HTMLElement)) return;
      const rect = (listItemAnchor() ?? block).getBoundingClientRect();
      press = { doc: editor.state.doc, anchor: { getBoundingClientRect: () => rect } };
      document.addEventListener('click', endPress, { once: true });
    };

    const { container, addBtn, grip } = createBlockControlsElement();
    const listItemDrag = createListItemDragController(() => getEditorPath(editor));
    const dragMenu = createDragMenuLifecycle(editor);
    editor.on('destroy', listItemDrag.destroy);
    editor.on('destroy', dragMenu.destroy);
    container.addEventListener(
      'dragstart',
      (event) => {
        press = null;
        if (event.dataTransfer && editor.view.editable) dragMenu.start(editor.view);
        const handled = listItemDrag.start(event, editor.view, currentNode, currentNodePos);
        if (handled || !currentNode) {
          event.stopImmediatePropagation();
        }
      },
      { capture: true },
    );

    container.addEventListener('pointerdown', beginPress);
    container.addEventListener('pointercancel', endPress);

    addBtn.addEventListener('click', () => {
      if (currentNode && currentNodePos >= 0) {
        addBlockBelow(editor, currentNodePos, currentNode);
      }
    });

    grip.addEventListener('click', () => {
      if (currentNodePos < 0) return;
      const targetNode = currentNode;
      const nodeType = targetNode?.type.name ?? 'unknown';
      try {
        const dispatched = editor.chain().focus().setNodeSelection(currentNodePos).run();
        if (dispatched) editor.view.focus();
        if (!dispatched) {
          incrementBlockGripClickSelectFailed(nodeType);
          console.warn(
            JSON.stringify({
              event: 'block-grip-click-select-failed',
              nodeType,
              componentName: String(targetNode?.attrs.componentName ?? '').slice(0, 200),
              reason: 'chain-dispatch-returned-false',
            }),
          );
        }
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
        incrementBlockGripClickSelectFailed(nodeType);
        console.warn(
          JSON.stringify({
            event: 'block-grip-click-select-failed',
            nodeType,
            componentName: String(targetNode?.attrs.componentName ?? '').slice(0, 200),
            reason: err.message.slice(0, 500),
          }),
        );
      }
    });

    function listItemAnchor() {
      if (currentNode?.type.name !== 'listItem' || currentNodePos < 0) return null;
      const item = editor.view.nodeDOM(currentNodePos);
      if (!(item instanceof HTMLElement)) return null;
      const list = item.parentElement;
      if (!list?.matches('ul, ol')) return null;
      return {
        contextElement: item,
        getBoundingClientRect() {
          const itemRect = item.getBoundingClientRect();
          const listRect = list.getBoundingClientRect();
          return new DOMRect(listRect.left, itemRect.top, listRect.width, itemRect.height);
        },
      };
    }

    function retainedListItemPoint(event: MouseEvent) {
      if (
        currentNode?.type.name !== 'listItem' ||
        currentNodePos < 0 ||
        container.style.visibility === 'hidden'
      ) {
        return null;
      }
      const item = editor.view.nodeDOM(currentNodePos);
      if (!(item instanceof HTMLElement)) return null;
      const itemRect = item.getBoundingClientRect();
      const controlsRect = container.getBoundingClientRect();
      const lineHeight = Math.min(itemRect.height, BODY_LINE_HEIGHT);
      if (
        event.clientX < controlsRect.left ||
        event.clientX > itemRect.left ||
        event.clientY < itemRect.top ||
        event.clientY > itemRect.top + lineHeight
      ) {
        return null;
      }
      return { x: itemRect.left + Math.min(2, itemRect.width / 2), y: event.clientY };
    }

    const dragHandle = DragHandlePlugin({
      element: container,
      editor,
      onElementDragEnd: hideHandle,
      onNodeChange({ node, pos }: { node: PmNode | null; pos: number }) {
        if (press && node && currentNode?.type.name === 'listItem') return;
        currentNode = node;
        currentNodePos = pos ?? -1;
        grip.setAttribute('aria-label', describeBlockForGrip(node));
        addBtn.setAttribute('aria-label', t`Add block below`);
      },
      getReferencedVirtualElement: () => press?.anchor ?? listItemAnchor(),
      computePositionConfig: {
        placement: 'left-start',
        strategy: 'absolute',
        middleware: [
          offset(({ rects }) => {
            const firstLineHeight =
              rects.reference.height <= MAX_SINGLE_LINE_HEIGHT
                ? rects.reference.height
                : BODY_LINE_HEIGHT;
            return {
              mainAxis: 10,
              crossAxis: (firstLineHeight - HANDLE_HEIGHT) / 2,
            };
          }),
        ],
      },
      nestedOptions: normalizeNestedOptions({
        edgeDetection: 'none',
        defaultRules: false,
        rules: [
          {
            id: 'list-items-and-top-level-blocks',
            evaluate: ({ node, depth }) => {
              if (node.type.name === 'listItem') {
                return 0;
              }
              return depth === 1 && node.type.name !== 'list' ? 0 : 1000;
            },
          },
        ],
      }),
    }).plugin;

    return [
      listItemDrag.plugin,
      new Plugin({
        key: blockDragHoverKey,
        appendTransaction(transactions, _oldState, state) {
          if (!currentNode || !transactions.some((transaction) => transaction.docChanged)) {
            return null;
          }
          const pos = press && posAfterOwnEdits(currentNode, currentNodePos, transactions);
          if (pos === null) return state.tr.setMeta('hideDragHandle', true);
          currentNodePos = pos;
          currentNode = state.doc.nodeAt(pos);
          return null;
        },
        props: {
          handleDOMEvents: {
            mousemove(view, event) {
              if (press && event.buttons !== 0) return true;
              endPress();
              const point = retainedListItemPoint(event);
              if (!point) return false;
              dragHandle.props.handleDOMEvents?.mousemove?.call(
                dragHandle,
                view,
                new MouseEvent('mousemove', {
                  bubbles: event.bubbles,
                  cancelable: event.cancelable,
                  clientX: point.x,
                  clientY: point.y,
                  buttons: event.buttons,
                  button: event.button,
                  altKey: event.altKey,
                  ctrlKey: event.ctrlKey,
                  metaKey: event.metaKey,
                  shiftKey: event.shiftKey,
                }),
              );
              return true;
            },
            mouseleave(_view, event) {
              return retainedListItemPoint(event) !== null;
            },
          },
        },
      }),
      dragHandle,
      copyPiecesFromOtherPages(),
      keepDraggedPieceCurrent((state) => listItemDrag.plugin.getState(state)?.status !== 'idle'),
    ];
  },
});
