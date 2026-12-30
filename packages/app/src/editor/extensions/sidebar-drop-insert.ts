import { DROP_CURSOR_OPTIONS } from '@inkeep/openknowledge-core/extensions/shared';
import { Extension } from '@tiptap/core';
import type { NodeType, Node as ProseMirrorNode, ResolvedPos, Schema } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey, Selection } from '@tiptap/pm/state';
import { cellAround } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import { droppedThisWindowSidebarDragPayloads, hasSidebarDragType } from '@/lib/sidebar-drag';
import { existingPathInsertContent } from '../image-upload/existing-path-content';
import { caretOnLineBelow } from '../selection/place-caret.ts';
import {
  insertableCountOfThisWindowSidebarDrag,
  SIDEBAR_DROP_INSERT_ATTRIBUTE,
  sidebarDropReferences,
} from '../sidebar-drop';
import { dispatchAsOwnUndoStep } from '../undo-isolation';
import { hiddenNoteAround } from './hidden-note.ts';
import { normalizeList } from './list-editing-helpers.ts';
import { isSelfClosingComponent } from './self-closing-component-selection.ts';

const key = new PluginKey('okSidebarDropInsert');
const SIDEBAR_INSERT_DRAG_ACTIVE_ATTRIBUTE = 'data-sidebar-insert-drag-active';

type DropCoords = { left: number; top: number };
type Rect = { left: number; right: number; top: number; bottom: number };

const textOnlyTypesBySchema = new WeakMap<Schema, ReadonlySet<NodeType>>();

function textOnlyNodeTypes(schema: Schema): ReadonlySet<NodeType> {
  const cached = textOnlyTypesBySchema.get(schema);
  if (cached) return cached;
  const types = Object.values(schema.nodes);
  const inlineNodes = types.filter((type) => type.isInline && !type.isText);
  const textOnly = new Set(
    types.filter(
      (type) =>
        type.inlineContent && !inlineNodes.some((inline) => type.contentMatch.matchType(inline)),
    ),
  );
  textOnlyTypesBySchema.set(schema, textOnly);
  return textOnly;
}

function isClosedToSidebarDrop(node: ProseMirrorNode): boolean {
  return textOnlyNodeTypes(node.type.schema).has(node.type) || isSelfClosingComponent(node);
}

function isEmptyLine($pos: ResolvedPos): boolean {
  return (
    $pos.parent.type.name === 'paragraph' &&
    $pos.parent.content.size === 0 &&
    (!isListItemLine($pos, $pos.depth) || $pos.node(-1).childCount === 1)
  );
}

function isListItemLine($pos: ResolvedPos, depth: number): boolean {
  return depth > 1 && $pos.node(depth - 1).type.name === 'listItem';
}

interface SidebarDropTarget {
  readonly pos: number;
  readonly pointerPos: number;
}

function sidebarDropTarget(
  view: EditorView,
  coords: DropCoords,
  count: number,
): SidebarDropTarget | null {
  const hit = view.posAtCoords(coords);
  if (!hit) return null;
  const $pos = view.state.doc.resolve(hit.pos);
  const onOwnLines = count > 1;
  const at = (pos: number) => ({ pos, pointerPos: hit.pos });
  if (onOwnLines && isEmptyLine($pos)) return at(hit.pos);
  for (let depth = 1; depth <= $pos.depth; depth++) {
    const node = $pos.node(depth);
    const holdsLine = onOwnLines && node.isTextblock;
    if (!holdsLine && (!isClosedToSidebarDrop(node) || (onOwnLines && node.isInline))) continue;
    const start = view.coordsAtPos($pos.before(depth), 1);
    const end = view.coordsAtPos($pos.after(depth), -1);
    const pointerFirst = node.isInline
      ? coords.left < (start.left + end.right) / 2
      : coords.top < (start.top + end.bottom) / 2;
    const line = onOwnLines && isListItemLine($pos, depth) ? depth - 1 : depth;
    return at(pointerFirst ? $pos.before(line) : $pos.after(line));
  }
  return at(hit.pos);
}

class SidebarDropLine {
  private element: HTMLElement | null = null;
  private readonly view: EditorView;

  constructor(view: EditorView) {
    this.view = view;
  }

  show(pos: number): void {
    const view = this.view;
    const parent = view.dom.offsetParent;
    if (!(parent instanceof HTMLElement)) {
      this.hide();
      return;
    }
    const $pos = view.state.doc.resolve(pos);
    const isBlock = !$pos.parent.inlineContent;
    const editorRect = view.dom.getBoundingClientRect();
    const scaleX = editorRect.width / view.dom.offsetWidth;
    const scaleY = editorRect.height / view.dom.offsetHeight;
    const rect = (isBlock && this.blockRect(pos, scaleY)) || this.caretRect(pos, scaleX);

    if (!this.element) {
      this.element = parent.appendChild(document.createElement('div'));
      this.element.style.cssText =
        'position: absolute; z-index: 50; pointer-events: none; outline: 1px solid transparent; outline-offset: -1px;';
      this.element.style.backgroundColor = DROP_CURSOR_OPTIONS.color;
    }
    this.element.classList.toggle('prosemirror-dropcursor-block', isBlock);
    this.element.classList.toggle('prosemirror-dropcursor-inline', !isBlock);

    const parentRect = parent.getBoundingClientRect();
    const parentLeft =
      parentRect.left - parent.scrollLeft * (parentRect.width / parent.offsetWidth);
    const parentTop = parentRect.top - parent.scrollTop * (parentRect.height / parent.offsetHeight);
    this.element.style.left = `${(rect.left - parentLeft) / scaleX}px`;
    this.element.style.top = `${(rect.top - parentTop) / scaleY}px`;
    this.element.style.width = `${(rect.right - rect.left) / scaleX}px`;
    this.element.style.height = `${(rect.bottom - rect.top) / scaleY}px`;
  }

  hide(): void {
    this.element?.remove();
    this.element = null;
  }

  get shown(): boolean {
    return this.element !== null;
  }

  private blockRect(pos: number, scaleY: number): Rect | null {
    const view = this.view;
    const $pos = view.state.doc.resolve(pos);
    const before = $pos.nodeBefore;
    const after = $pos.nodeAfter;
    if (!before && !after) return null;
    const neighbor = view.nodeDOM(pos - (before ? before.nodeSize : 0));
    if (!(neighbor instanceof Element)) return null;
    const neighborRect = neighbor.getBoundingClientRect();
    let top = before ? neighborRect.bottom : neighborRect.top;
    const next = before && after ? view.nodeDOM(pos) : null;
    if (next instanceof Element) top = (top + next.getBoundingClientRect().top) / 2;
    const half = (DROP_CURSOR_OPTIONS.width / 2) * scaleY;
    return {
      left: neighborRect.left,
      right: neighborRect.right,
      top: top - half,
      bottom: top + half,
    };
  }

  private caretRect(pos: number, scaleX: number): Rect {
    const coords = this.view.coordsAtPos(pos);
    const half = (DROP_CURSOR_OPTIONS.width / 2) * scaleX;
    return {
      left: coords.left - half,
      right: coords.left + half,
      top: coords.top,
      bottom: coords.bottom,
    };
  }
}

export const SidebarDropInsert = Extension.create<{ documentPath: string }>({
  name: 'sidebarDropInsert',

  addOptions() {
    return { documentPath: '' };
  },

  addProseMirrorPlugins() {
    const documentPath = this.options.documentPath;
    return [
      new Plugin({
        key,
        props: {
          attributes: { [SIDEBAR_DROP_INSERT_ATTRIBUTE]: '' },
        },
        view(view) {
          const line = new SidebarDropLine(view);
          let lastCoords: DropCoords | null = null;
          let dragListeners: AbortController | null = null;
          const clearLine = () => {
            lastCoords = null;
            line.hide();
          };
          const finishDrag = () => {
            dragListeners?.abort();
            dragListeners = null;
            view.dom.removeAttribute(SIDEBAR_INSERT_DRAG_ACTIVE_ATTRIBUTE);
            clearLine();
          };
          const showAt = (coords: DropCoords) => {
            const count = insertableCountOfThisWindowSidebarDrag();
            const target = sidebarDropTarget(view, coords, count);
            if (target === null) line.hide();
            else line.show(target.pos);
          };
          const onDragStart = (event: DragEvent) => {
            if (
              event.defaultPrevented ||
              !hasSidebarDragType(event.dataTransfer) ||
              insertableCountOfThisWindowSidebarDrag() === 0
            ) {
              return;
            }
            const source = event.composedPath()[0];
            if (!(source instanceof Node)) return;

            finishDrag();
            dragListeners = new AbortController();
            const options = { capture: true, signal: dragListeners.signal };
            source.addEventListener('dragend', finishDrag, options);
            const onPointerResume = (input: PointerEvent) => {
              if (
                input.isTrusted &&
                input.pointerType === 'mouse' &&
                input.buttons === 0 &&
                !source.isConnected
              ) {
                finishDrag();
              }
            };
            window.addEventListener('pointerup', onPointerResume, options);
            window.addEventListener('pointermove', onPointerResume, options);
            view.dom.setAttribute(SIDEBAR_INSERT_DRAG_ACTIVE_ATTRIBUTE, '');
          };
          const onDragOver = (event: DragEvent) => {
            const dataTransfer = event.dataTransfer;
            if (!dataTransfer || !hasSidebarDragType(dataTransfer)) return;
            event.preventDefault();
            event.stopPropagation();
            dataTransfer.dropEffect = 'copy';
            lastCoords = { left: event.clientX, top: event.clientY };
            showAt(lastCoords);
          };
          const onDragEnter = (event: DragEvent) => {
            if (insertableCountOfThisWindowSidebarDrag() > 0) onDragOver(event);
          };
          const onDragLeave = (event: DragEvent) => {
            const next = event.relatedTarget;
            if (next instanceof Node && view.dom.contains(next)) return;
            clearLine();
          };
          const onDrop = (event: DragEvent) => {
            if (!hasSidebarDragType(event.dataTransfer)) return;
            event.preventDefault();
            clearLine();
            insertSidebarDrop(view, event, documentPath);
          };
          view.dom.addEventListener('dragenter', onDragEnter, true);
          view.dom.addEventListener('dragover', onDragOver, true);
          view.dom.addEventListener('dragleave', onDragLeave, true);
          view.dom.addEventListener('drop', onDrop, true);
          window.addEventListener('dragstart', onDragStart);
          window.addEventListener('dragend', finishDrag, true);
          window.addEventListener('drop', finishDrag, true);
          return {
            update(updatedView, prevState) {
              if (lastCoords && line.shown && prevState.doc !== updatedView.state.doc) {
                showAt(lastCoords);
              }
            },
            destroy() {
              view.dom.removeEventListener('dragenter', onDragEnter, true);
              view.dom.removeEventListener('dragover', onDragOver, true);
              view.dom.removeEventListener('dragleave', onDragLeave, true);
              view.dom.removeEventListener('drop', onDrop, true);
              window.removeEventListener('dragstart', onDragStart);
              window.removeEventListener('dragend', finishDrag, true);
              window.removeEventListener('drop', finishDrag, true);
              finishDrag();
            },
          };
        },
      }),
    ];
  },
});

function insertSidebarDrop(view: EditorView, event: DragEvent, documentPath: string): void {
  const payloads = droppedThisWindowSidebarDragPayloads(event.dataTransfer);
  const references = sidebarDropReferences(payloads);
  if (references.length === 0) return;
  const coords = { left: event.clientX, top: event.clientY };
  const dropped = sidebarDropTarget(view, coords, references.length);
  if (dropped === null) return;
  const $pointer = view.state.doc.resolve(dropped.pointerPos);
  const note = hiddenNoteAround($pointer, $pointer);
  const destination = note
    ? 'hiddenNote'
    : cellAround(view.state.doc.resolve(dropped.pos))
      ? 'tableCell'
      : 'page';
  const nodes = references.map((reference) => {
    const content = existingPathInsertContent(reference, documentPath, destination);
    const node = view.state.schema.nodeFromJSON(content);
    return note ? node.mark(note.addToSet(node.marks)) : node;
  });
  if (nodes.length > 1) {
    insertOnOwnLines(view, dropped, nodes);
    return;
  }
  const [node] = nodes;
  const target = dropped.pos;
  const { parent, parentOffset } = view.state.doc.resolve(target);
  const isBlockAtLineEnd =
    node.isBlock && parent.isTextblock && parentOffset === parent.content.size;
  const tr = view.state.tr.replaceRangeWith(target, target, node);
  const insertMap = tr.mapping.maps.at(-1);
  if (!insertMap) return;
  const $pos = tr.doc.resolve(target);
  if (node.isBlock && NodeSelection.isSelectable(node) && $pos.nodeAfter?.sameMarkup(node)) {
    tr.setSelection(new NodeSelection($pos));
  } else {
    let end = target;
    insertMap.forEach((_from, _to, _newFrom, newTo) => {
      end = newTo;
    });
    const caret = isBlockAtLineEnd ? caretOnLineBelow(tr, end) : null;
    tr.setSelection(caret ?? Selection.near(tr.doc.resolve(end), -1));
  }
  tr.scrollIntoView();
  view.focus();
  dispatchAsOwnUndoStep(view, tr);
}

function insertOnOwnLines(
  view: EditorView,
  { pos, pointerPos }: SidebarDropTarget,
  nodes: readonly ProseMirrorNode[],
): void {
  const { doc, schema, tr } = view.state;
  const $target = doc.resolve(pos);
  const line = isListItemLine($target, $target.depth) ? $target.depth - 1 : $target.depth;
  const emptyLine = $target.parent.inlineContent;
  const from = emptyLine ? $target.before(line) : pos;
  const to = emptyLine ? $target.after(line) : pos;
  const $from = doc.resolve(from);
  const { paragraph, listItem } = schema.nodes;
  const inList = $from.parent.type.name === 'list';
  const [nearest, other] =
    pointerPos < from ? [$from.nodeBefore, $from.nodeAfter] : [$from.nodeAfter, $from.nodeBefore];
  const isTask = (nearest ?? other)?.attrs.checked != null;
  const accepted = cellAround($from) ? nodes.filter((node) => node.isInline) : nodes;
  if (accepted.length === 0) return;
  const blocks = accepted.map((node) => {
    const block = node.isInline ? paragraph.create(null, node) : node;
    if (!inList) return block;
    const point = node.isInline ? block : [paragraph.create(), block];
    return listItem.create(isTask ? { checked: false } : null, point);
  });
  const endsInFile = accepted.at(-1)?.isInline === false;
  if (endsInFile && !inList) blocks.push(paragraph.create());
  tr.replaceWith(from, to, blocks);
  if (inList) normalizeList(tr, $from.before());
  tr.setSelection(Selection.near(tr.doc.resolve(tr.mapping.map(to)), -1));
  tr.scrollIntoView();
  view.focus();
  dispatchAsOwnUndoStep(view, tr);
}
