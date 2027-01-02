import {
  DOMSerializer,
  Fragment,
  type Node as PmNode,
  type ResolvedPos,
  Slice,
} from '@tiptap/pm/model';
import { type EditorState, NodeSelection, Plugin, PluginKey, Selection } from '@tiptap/pm/state';
import { dropPoint } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { RelativePosition } from 'yjs';
import { standsInOmitted, stripClipboardOmitted } from '../clipboard/comment-scrub.ts';
import { PREVENT_AUTOLINK_META } from '../gfm-autolink-plugin.ts';
import { dispatchAsOwnUndoStep } from '../undo-isolation.ts';
import { offPageDocument, pageSerializer } from '../utils/page-serializer.ts';
import {
  isYSyncTransaction,
  toAbsolutePosition,
  toRelativePosition,
  ySyncPositions,
} from '../ysync-positions.ts';
import {
  listItemIntersectsSelection,
  normalizeList,
  normalizeListNode,
} from './list-editing-helpers.ts';
import type { DraggedPiece } from './piece-from-other-page.ts';
import { positionOutsideSelfClosingComponent } from './self-closing-component-selection.ts';

type DragRange = {
  from: number;
  to: number;
  listPos: number | null;
  sourceLists: number[];
};

function selectionBoundary(doc: PmNode, pos: number, edge: 'start' | 'end'): number {
  const end = edge === 'end';
  const $pos = doc.resolve(pos);
  if (!$pos.parent.isTextblock && (end ? $pos.nodeBefore : $pos.nodeAfter)) {
    return pos;
  }
  for (let depth = $pos.depth; depth > 0; depth--) {
    if ($pos.node(depth).type.name === 'listItem') {
      const listPos = $pos.before(depth - 1);
      const boundary = end ? $pos.after(depth) : $pos.before(depth);
      const list = $pos.node(depth - 1);
      const outerEdge = end
        ? boundary === listPos + 1 + list.content.size
        : boundary === listPos + 1;
      return outerEdge ? (end ? listPos + list.nodeSize : listPos) : boundary;
    }
  }
  return $pos.depth ? (end ? $pos.after(1) : $pos.before(1)) : pos;
}

function isListLike(list: PmNode, node: PmNode | null | undefined): node is PmNode {
  return (
    node?.type === list.type &&
    node.attrs.ordered === list.attrs.ordered &&
    node.attrs.bulletMarker === list.attrs.bulletMarker &&
    node.attrs.listMarkerDelimiter === list.attrs.listMarkerDelimiter
  );
}

function draggedPiece(doc: PmNode, { from, to, listPos }: DragRange): DraggedPiece {
  const slice = doc.slice(from, to);
  return listPos === null
    ? { slice: closeMixedSlice(slice), move: true }
    : { slice, move: true, list: doc.nodeAt(listPos) };
}

function insideNeighboringList(doc: PmNode, pos: number, list: PmNode): number {
  const { nodeBefore, nodeAfter } = doc.resolve(pos);
  if (isListLike(list, nodeAfter)) return pos + 1;
  return isListLike(list, nodeBefore) ? pos - 1 : pos;
}

function appendListBlock(content: PmNode[], node: PmNode): void {
  const previous = content.at(-1);
  if (node.type.name === 'list' && isListLike(node, previous)) {
    content[content.length - 1] = normalizeListNode(
      previous.type.create(
        {
          ...previous.attrs,
          spread: previous.attrs.spread || node.attrs.spread,
        },
        previous.content.append(node.content),
        previous.marks,
      ),
    );
  } else {
    content.push(node);
  }
}

function closePartialNode(node: PmNode, openStart: number, openEnd: number): PmNode[] {
  if (openStart === 0 && openEnd === 0) return [node];
  const children: PmNode[] = [];
  node.forEach((child, _offset, index) => {
    const start = index === 0 ? Math.max(0, openStart - 1) : 0;
    const end = index === node.childCount - 1 ? Math.max(0, openEnd - 1) : 0;
    children.push(...closePartialNode(child, start, end));
  });
  if (node.type.name === 'list') {
    const blocks: PmNode[] = [];
    let items: PmNode[] = [];
    const flush = () => {
      if (items.length === 0) return;
      appendListBlock(blocks, normalizeListNode(node.copy(Fragment.from(items))));
      items = [];
    };
    for (const child of children) {
      if (child.type.name === 'listItem') {
        items.push(child);
      } else {
        flush();
        appendListBlock(blocks, child);
      }
    }
    flush();
    return blocks;
  }
  if (node.type.name === 'listItem' && children[0]?.type.name !== 'paragraph') return children;
  return [node.copy(Fragment.from(children))];
}

function closeMixedSlice(slice: Slice): Slice {
  const content: PmNode[] = [];
  slice.content.forEach((node, _offset, index) => {
    const start = index === 0 ? slice.openStart : 0;
    const end = index === slice.content.childCount - 1 ? slice.openEnd : 0;
    for (const block of closePartialNode(node, start, end)) appendListBlock(content, block);
  });
  return new Slice(Fragment.from(content), 0, 0);
}

function selectionLists(doc: PmNode, from: number, to: number): number[] {
  const positions = new Set<number>();
  for (const pos of [from, to]) {
    const $pos = doc.resolve(pos);
    for (let depth = $pos.depth; depth > 0; depth--) {
      if ($pos.node(depth).type.name === 'list') positions.add($pos.before(depth));
    }
  }
  return [...positions];
}

function selectedRange(view: EditorView, node: PmNode, pos: number): DragRange | null {
  const { doc, selection } = view.state;
  if (node.type.name !== 'listItem') {
    if (selection.empty || selection.to <= pos || selection.from >= pos + node.nodeSize)
      return null;
    const from = selectionBoundary(doc, selection.from, 'start');
    const to = selectionBoundary(doc, selection.to, 'end');
    const sourceLists = selectionLists(doc, selection.from, selection.to);
    if (sourceLists.length === 0) return null;
    return { from, to, listPos: null, sourceLists };
  }
  const $pos = doc.resolve(pos);
  if ($pos.parent.type.name !== 'list') return null;
  const listPos = $pos.before();
  const list = $pos.parent;
  const start = listPos + 1;
  const end = start + list.content.size;
  if (selection.empty || selection.to <= pos || selection.from >= pos + node.nodeSize) {
    return { from: pos, to: pos + node.nodeSize, listPos, sourceLists: [listPos] };
  }
  if (selection.from < start || selection.to > end) {
    const from = selectionBoundary(doc, selection.from, 'start');
    const to = selectionBoundary(doc, selection.to, 'end');
    return {
      from,
      to,
      listPos: null,
      sourceLists: selectionLists(doc, selection.from, selection.to),
    };
  }
  let from = pos;
  let to = pos + node.nodeSize;
  list.forEach((item, offset) => {
    const itemPos = start + offset;
    if (listItemIntersectsSelection(selection, itemPos, item.nodeSize)) {
      from = Math.min(from, itemPos);
      to = Math.max(to, itemPos + item.nodeSize);
    }
  });
  if (from === start && to === end) {
    return { from: listPos, to: listPos + list.nodeSize, listPos: null, sourceLists: [] };
  }
  return { from, to, listPos, sourceLists: [listPos] };
}

type RelativeRange = {
  from: RelativePosition;
  to: RelativePosition;
  lists: RelativePosition[];
};

type DragState =
  | { status: 'idle' }
  | { status: 'canceled' }
  | { status: 'active'; range: DragRange; relative: RelativeRange | null };

function relativeRange(state: EditorState, range: DragRange): RelativeRange | null {
  const sync = ySyncPositions(state);
  if (!sync) return null;
  const relative = (pos: number): RelativePosition => toRelativePosition(sync, pos);
  return {
    from: relative(range.from + 1),
    to: relative(range.to - 1),
    lists: range.sourceLists.map((pos) => {
      const anchor = relative(pos + 1);
      return new RelativePosition(anchor.type, anchor.tname, null, -1);
    }),
  };
}

function resolveRelativeRange(
  state: EditorState,
  active: Extract<DragState, { status: 'active' }>,
): DragRange | null {
  const sync = ySyncPositions(state);
  if (!sync || !active.relative) return null;
  const absolute = (pos: RelativePosition): number | null => toAbsolutePosition(sync, pos);
  const start = absolute(active.relative.from);
  const end = absolute(active.relative.to);
  if (start === null || end === null || start < 1 || end >= state.doc.content.size || start > end)
    return null;
  const from = start - 1;
  const to = end + 1;
  const $from = state.doc.resolve(from);
  const listPos =
    active.range.listPos !== null && $from.parent.type.name === 'list' ? $from.before() : null;
  if (active.range.listPos !== null && listPos === null) return null;
  const sourceLists: number[] = [];
  if (listPos !== null) {
    sourceLists.push(listPos);
  } else {
    for (const anchor of active.relative.lists) {
      const pos = absolute(anchor);
      if (pos === null || pos <= 0 || state.doc.nodeAt(pos - 1)?.type.name !== 'list') return null;
      sourceLists.push(pos - 1);
    }
  }
  return { from, to, listPos, sourceLists };
}

function stylePreview(preview: HTMLElement, view: EditorView, source: Element | null): void {
  const style = getComputedStyle(view.dom);
  preview.className = 'ProseMirror';
  for (const name of [
    'font-family',
    'font-size',
    'font-weight',
    'font-style',
    'line-height',
    'letter-spacing',
    'color',
    'direction',
    'text-align',
  ]) {
    preview.style.setProperty(name, style.getPropertyValue(name));
  }
  preview.style.position = 'fixed';
  preview.style.left = '-10000px';
  preview.style.top = '0';
  preview.style.width = `${(source ?? view.dom).getBoundingClientRect().width}px`;
  preview.style.height = 'auto';
  preview.style.minHeight = '0';
  preview.style.margin = '0';
  preview.style.padding = '0';
  preview.style.pointerEvents = 'none';
  const list = preview.firstElementChild;
  if (source?.matches('ul, ol') && list instanceof HTMLElement && list.matches('ul, ol')) {
    list.style.listStyleType = getComputedStyle(source).listStyleType;
  }
}

export const listItemDragKey = new PluginKey<DragState>('listItemDrag');

function gapOfDropLine(view: EditorView, event: DragEvent, slice: Slice): ResolvedPos | null {
  const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
  const { doc } = view.state;
  const point = hit && dropPoint(doc, hit.pos, slice);
  const $line = point === null ? null : doc.resolve(point);
  if ($line?.parent.type.name !== 'listItem') return null;
  if ($line.index() === 0) return doc.resolve($line.before());
  return $line.index() === $line.parent.childCount ? doc.resolve($line.after()) : null;
}

function outOfListAtItsEdge($gap: ResolvedPos): ResolvedPos {
  const isAtEnd = !$gap.nodeAfter;
  let $place = $gap;
  while (!(isAtEnd ? $place.nodeAfter : $place.nodeBefore)) {
    if (!['list', 'listItem'].includes($place.parent.type.name)) return $place;
    $place = $gap.doc.resolve(isAtEnd ? $place.after() : $place.before());
  }
  return ['list', 'listItem'].includes($place.parent.type.name) ? $gap : $place;
}

export function createListItemDragController(documentPath: () => string | null) {
  const key = listItemDragKey;
  let dragView: EditorView | null = null;
  let preview: HTMLElement | null = null;
  let dragDocument: Document | null = null;

  const removePreview = () => {
    preview?.remove();
    preview = null;
  };

  const cleanup = () => {
    if (dragView) dragView.dragging = null;
    dragView = null;
    removePreview();
    dragDocument?.removeEventListener('dragend', finish);
    dragDocument?.removeEventListener('drop', finish);
    dragDocument = null;
  };

  const reset = (view: EditorView | null) => {
    cleanup();
    if (view && !view.isDestroyed && key.getState(view.state)?.status !== 'idle') {
      view.dispatch(view.state.tr.setMeta(key, { status: 'idle' } satisfies DragState));
    }
  };
  const finish = () => reset(dragView);

  const plugin = new Plugin<DragState>({
    key,
    state: {
      init: () => ({ status: 'idle' }),
      apply(tr, value, _oldState, state) {
        const action: DragState | undefined = tr.getMeta(key);
        if (action) return action;
        if (value.status !== 'active' || !tr.docChanged) return value;
        if (isYSyncTransaction(tr) && value.relative) {
          const range = resolveRelativeRange(state, value);
          return range ? { ...value, range } : { status: 'canceled' };
        }
        const from = tr.mapping.mapResult(value.range.from, 1);
        const to = tr.mapping.mapResult(value.range.to, -1);
        if (from.deletedAcross || to.deletedAcross || from.pos >= to.pos)
          return { status: 'canceled' };
        return {
          ...value,
          range: {
            from: from.pos,
            to: to.pos,
            listPos: value.range.listPos === null ? null : tr.mapping.map(value.range.listPos, 1),
            sourceLists: value.range.sourceLists.map((pos) => tr.mapping.map(pos, 1)),
          },
        };
      },
    },
    view: () => ({
      update(view, previousState) {
        const current = key.getState(view.state);
        if (current?.status === 'canceled') {
          view.dragging = null;
          removePreview();
          if (key.getState(previousState)?.status !== 'canceled') {
            console.warn('[list-item-drag] drag canceled: source invalidated during drag');
          }
        } else if (current?.status === 'idle') {
          cleanup();
        } else if (current?.status === 'active' && view.dragging) {
          const { range } = current;
          view.dragging = draggedPiece(view.state.doc, range);
        }
      },
    }),
    props: {
      handleDrop(view, event, slice, moved) {
        const dragged: DraggedPiece | null = view.dragging;
        if (!dragged || slice.openStart || slice.openEnd || slice.content.childCount !== 1)
          return false;
        const line = slice.content.firstChild;
        if (line?.type.name !== 'paragraph' || line.childCount === 0) return false;
        const source =
          'node' in dragged && dragged.node instanceof NodeSelection
            ? dragged.node
            : view.state.selection;
        if (!dragged.isFromOtherPage && !(source instanceof NodeSelection)) return false;
        const $gap = gapOfDropLine(view, event, slice);
        const neighbor = $gap?.nodeBefore ?? $gap?.nodeAfter;
        if (!$gap || !neighbor) return false;
        const $place = outOfListAtItsEdge($gap);
        const isInList = $place.parent.type.name === 'list';
        const checked = neighbor.attrs.checked === null ? null : false;
        const { tr } = view.state;
        if (moved && !dragged.isFromOtherPage) source.replace(tr);
        const pos = tr.mapping.map($place.pos);
        const block = isInList ? neighbor.type.create({ checked }, line) : line;
        tr.insert(pos, block);
        tr.setSelection(
          isInList
            ? Selection.near(tr.doc.resolve(pos + block.nodeSize), -1)
            : NodeSelection.create(tr.doc, pos),
        );
        if (dragged.isFromOtherPage) tr.setMeta(PREVENT_AUTOLINK_META, true);
        else tr.setMeta('uiEvent', 'drop');
        dispatchAsOwnUndoStep(view, tr.scrollIntoView());
        view.focus();
        return true;
      },
      handleDOMEvents: {
        dragover({ state }, { dataTransfer }) {
          if (dataTransfer && key.getState(state)?.status === 'active')
            dataTransfer.dropEffect = 'move';
          return false;
        },
        drop(view, event) {
          const active = key.getState(view.state);
          if (!active || active.status === 'idle') return false;
          event.preventDefault();
          try {
            if (active.status === 'canceled') return true;
            const source = active.range;
            const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
            if (!hit) {
              return true;
            }
            const { doc } = view.state;
            const dropTarget = positionOutsideSelfClosingComponent(doc, hit.pos);
            const sourceSlice = doc.slice(source.from, source.to);
            let slice = source.listPos === null ? closeMixedSlice(sourceSlice) : sourceSlice;
            const sourceList = source.listPos === null ? null : doc.nodeAt(source.listPos);
            let insertPos = dropPoint(doc, dropTarget, slice);
            if (insertPos !== null && sourceList) {
              insertPos = insideNeighboringList(doc, insertPos, sourceList);
            }
            if (insertPos === null || (insertPos >= source.from && insertPos <= source.to)) {
              return true;
            }
            const $insert = doc.resolve(insertPos);
            const targetListPos = $insert.parent.type.name === 'list' ? $insert.before() : null;
            if (sourceList && targetListPos === null) {
              slice = new Slice(Fragment.from(sourceList.copy(slice.content)), 0, 0);
              insertPos = dropPoint(doc, dropTarget, slice);
              if (insertPos === null) {
                return true;
              }
            }
            const tr = view.state.tr;
            tr.deleteRange(source.from, source.to);
            const mappedInsert = tr.mapping.map(insertPos);
            const beforeInsert = tr.doc;
            tr.replaceRange(mappedInsert, mappedInsert, slice);
            if (tr.doc.eq(beforeInsert)) {
              console.warn('[list-item-drag] drop canceled: insertion did not change the document');
              return true;
            }
            const affected = new Set<number>();
            for (const listPos of source.sourceLists) {
              const originalList = doc.nodeAt(listPos);
              if (originalList?.type.name !== 'list') continue;
              originalList.forEach((item, offset) => {
                const itemPos = listPos + 1 + offset;
                if (itemPos + item.nodeSize <= source.from || itemPos >= source.to) {
                  const $remaining = tr.doc.resolve(tr.mapping.map(itemPos, 1));
                  if ($remaining.parent.type.name === 'list') affected.add($remaining.before());
                }
              });
            }
            if (targetListPos !== null) affected.add(tr.mapping.map(targetListPos, 1));
            if (sourceList && targetListPos === null) affected.add(mappedInsert);
            for (const pos of affected) normalizeList(tr, pos);
            tr.setSelection(
              Selection.near(tr.doc.resolve(Math.min(mappedInsert, tr.doc.content.size))),
            );
            tr.setMeta(key, { status: 'idle' } satisfies DragState);
            dispatchAsOwnUndoStep(view, tr.setMeta('uiEvent', 'drop').scrollIntoView());
            view.focus();
            return true;
          } finally {
            finish();
          }
        },
      },
    },
  });

  function start(event: DragEvent, view: EditorView, node: PmNode | null, pos: number): boolean {
    if (!node || !event.dataTransfer || !view.editable) return false;
    const range = selectedRange(view, node, pos);
    if (!range) return false;
    finish();
    let started = false;
    try {
      const { doc } = view.state;
      const sourceSlice = doc.slice(range.from, range.to);
      const content = range.listPos === null ? closeMixedSlice(sourceSlice) : sourceSlice;
      const list = range.listPos === null ? null : doc.nodeAt(range.listPos);
      const slice = list ? new Slice(Fragment.from(list.copy(content.content)), 1, 1) : content;
      const ownerDocument = view.dom.ownerDocument;
      const { schema } = view.state;
      const isHidden = standsInOmitted(doc.resolve(range.from), doc.resolve(range.to));
      const exported = isHidden ? Slice.empty : stripClipboardOmitted(slice, schema);
      const offPage = offPageDocument();
      const outbound = offPage.createElement('div');
      outbound.appendChild(
        DOMSerializer.fromSchema(schema).serializeFragment(exported.content, { document: offPage }),
      );
      outbound.firstElementChild?.setAttribute(
        'data-pm-slice',
        `${exported.openStart} ${exported.openEnd} []`,
      );
      event.dataTransfer.clearData();
      event.dataTransfer.setData('text/html', outbound.innerHTML);
      event.dataTransfer.setData(
        'text/plain',
        exported.content.textBetween(0, exported.content.size, '\n'),
      );
      event.dataTransfer.effectAllowed = 'copyMove';
      preview = ownerDocument.createElement('div');
      preview.appendChild(
        pageSerializer(schema, documentPath()).serializeFragment(slice.content, {
          document: ownerDocument,
        }),
      );
      preview.setAttribute('inert', '');
      preview.setAttribute('aria-hidden', 'true');
      const sourceDom = view.nodeDOM(range.listPos ?? range.from);
      const sourceElement = sourceDom instanceof Element ? sourceDom : null;
      stylePreview(preview, view, sourceElement);
      ownerDocument.body.appendChild(preview);
      const sourceRect = sourceElement?.getBoundingClientRect();
      const firstDom = view.nodeDOM(range.from);
      const firstRect = firstDom instanceof Element ? firstDom.getBoundingClientRect() : sourceRect;
      const previewRect = preview.getBoundingClientRect();
      const x = sourceRect ? Math.min(event.clientX - sourceRect.left, previewRect.width) : 0;
      const y = firstRect
        ? Math.min(Math.max(event.clientY - firstRect.top, 0), previewRect.height)
        : 0;
      event.dataTransfer.setDragImage(preview, x, y);
      const selectedNode = doc.nodeAt(range.from);
      const selection =
        selectedNode?.nodeSize === range.to - range.from
          ? NodeSelection.create(doc, range.from)
          : view.state.selection;
      view.dragging = draggedPiece(doc, range);
      dragView = view;
      view.dispatch(
        view.state.tr.setSelection(selection).setMeta(key, {
          status: 'active',
          range,
          relative: relativeRange(view.state, range),
        } satisfies DragState),
      );
      dragDocument = ownerDocument;
      dragDocument.addEventListener('dragend', finish);
      dragDocument.addEventListener('drop', finish);
      started = true;
      return true;
    } finally {
      if (!started) {
        reset(view);
      }
    }
  }

  return { plugin, start, destroy: cleanup };
}
