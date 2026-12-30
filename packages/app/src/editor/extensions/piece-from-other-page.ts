import type { TiptapEditorHTMLElement } from '@tiptap/core';
import { Fragment, type Node as PmNode, Slice } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { dropPoint } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { linksForPaste } from '../clipboard/copied-links.ts';
import { copyPage } from '../clipboard/own-clipboard-text.ts';
import { withoutTiesTo } from '../clipboard/page-independent-content.ts';
import { pieceFor } from '../clipboard/touched-headings.ts';
import { PREVENT_AUTOLINK_META } from '../gfm-autolink-plugin.ts';
import { getPageListCache } from '../page-list-cache.ts';
import { dispatchAsOwnUndoStep } from '../undo-isolation.ts';
import { getEditorPath } from './doc-context.ts';
import { normalizeList } from './list-editing-helpers.ts';
import { listItemDragKey } from './list-item-drag.ts';
import { putDroppedPiece } from './put-dropped-piece.ts';
import { positionOutsideSelfClosingComponent } from './self-closing-component-selection.ts';

export type DraggedPiece = NonNullable<EditorView['dragging']> & {
  readonly list?: PmNode | null;
  readonly isFromOtherPage?: true;
};

const key = new PluginKey('pieceFromOtherPage');

function pageElements(view: EditorView): Iterable<TiptapEditorHTMLElement> {
  return view.dom.ownerDocument.querySelectorAll<TiptapEditorHTMLElement>('.ProseMirror');
}

function otherPageDraggedFrom(view: EditorView): EditorView | null {
  for (const { editor } of pageElements(view)) {
    const other = editor?.view;
    if (!other || other === view || !key.get(other.state)) continue;
    const piece: DraggedPiece | null = other.dragging;
    if (
      (piece && !piece.isFromOtherPage) ||
      listItemDragKey.getState(other.state)?.status === 'canceled'
    )
      return other;
  }
  return null;
}

function withLinksFor(
  content: Fragment,
  { state, dragging }: EditorView,
  to: EditorView,
  at: number,
): Fragment {
  const page = copyPage(state, dragging?.slice.content);
  const { editor } = to.dom as TiptapEditorHTMLElement;
  const rebase =
    page &&
    editor &&
    linksForPaste(
      page,
      { path: getEditorPath(editor), page: to.state.doc, at },
      getPageListCache(),
    );
  return rebase ? rebase(content) : content;
}

function withoutNumbers(items: Fragment): Fragment {
  const uncounted: PmNode[] = [];
  items.forEach((item) => {
    uncounted.push(
      item.type.create({ ...item.attrs, sourceOrdinal: null }, item.content, item.marks),
    );
  });
  return Fragment.from(uncounted);
}

function placeUnder({ clientX, clientY }: DragEvent, view: EditorView): number | null {
  const hit = view.posAtCoords({ left: clientX, top: clientY });
  return hit && positionOutsideSelfClosingComponent(view.state.doc, hit.pos);
}

function pieceAt(to: EditorView, event: DragEvent, from: EditorView): DraggedPiece | null {
  const piece: DraggedPiece | null = from.dragging;
  const target = placeUnder(event, to);
  if (!piece || target === null) return null;
  const { doc, schema } = to.state;
  const { openStart, openEnd } = pieceFor(doc.resolve(target), piece.slice);
  const content = Fragment.fromJSON(
    schema,
    withoutTiesTo(from.state.doc, piece.slice.content).toJSON(),
  );
  const place = dropPoint(doc, target, new Slice(content, openStart, openEnd));
  const linked = withLinksFor(content, from, to, place ?? target);
  const written = piece.list ? withoutNumbers(linked) : linked;
  const slice = new Slice(written, openStart, openEnd);
  const joinsList = place !== null && doc.resolve(place).parent.type.name === 'list';
  const list = piece.list && !joinsList ? schema.nodeFromJSON(piece.list.toJSON()) : null;
  return {
    slice: list ? new Slice(Fragment.from(list.copy(written)), 0, 0) : slice,
    move: false,
    isFromOtherPage: true,
  };
}

function putInto(view: EditorView, target: number, slice: Slice): void {
  const { doc, tr } = view.state;
  const place = dropPoint(doc, target, slice) ?? target;
  if (!putDroppedPiece(view, tr, place, slice)) return;
  const $place = tr.doc.resolve(place);
  if ($place.parent.type.name === 'list') normalizeList(tr, $place.before());
  view.focus();
  dispatchAsOwnUndoStep(view, tr.setMeta(PREVENT_AUTOLINK_META, true).scrollIntoView());
}

export function copyPiecesFromOtherPages(): Plugin {
  let piece: DraggedPiece | null = null;
  let page: EditorView | null = null;
  const isWaiting = () => piece !== null && page?.dragging === piece;
  const receive = (view: EditorView, event: DragEvent) => {
    const from = view.editable ? otherPageDraggedFrom(view) : null;
    if (from) {
      view.dragging = piece = pieceAt(view, event, from);
      if (event.dataTransfer) event.dataTransfer.dropEffect = from.dragging ? 'copy' : 'none';
      if (!from.dragging) {
        event.preventDefault();
        return true;
      }
    }
    return false;
  };
  const letGo = () => {
    if (page && isWaiting()) page.dragging = null;
  };
  return new Plugin({
    key,
    view(view) {
      page = view;
      const { ownerDocument } = view.dom;
      ownerDocument.addEventListener('dragend', letGo);
      return {
        destroy() {
          ownerDocument.removeEventListener('dragend', letGo);
        },
      };
    },
    props: {
      handleDrop(view, event, slice) {
        const target = isWaiting() ? placeUnder(event, view) : null;
        if (target === null) return false;
        putInto(view, target, slice);
        return true;
      },
      handleDOMEvents: {
        dragover: receive,
        drop: receive,
        dragleave(view, { relatedTarget }) {
          if (!(relatedTarget instanceof Node && view.dom.contains(relatedTarget))) letGo();
          return false;
        },
      },
    },
  });
}
