import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import { Extension } from '@tiptap/core';
import { NodeSelection, Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { isLocalRenderSchemeUrl } from '@/lib/local-render';
import { takeDroppedFiles } from './page-file-drop';

const NO_UPLOAD_TYPE = 'application/x-prosemirror-slice';

function draggedMedia(target: EventTarget | null) {
  if (!(target instanceof Element)) return null;
  const media = target.closest('img, video, audio');
  if (!media) return null;
  const src = media.getAttribute('src');
  const local = src !== null && isLocalRenderSchemeUrl(src);
  if (!local && !media.closest('[data-image-inline-zoom]')) return null;
  return { media, local };
}

function selectionOfNodeRendering(view: EditorView, element: Element): NodeSelection | null {
  let rendering: number | null = null;
  view.state.doc.descendants((node, pos) => {
    const dom = view.nodeDOM(pos);
    if (dom === null || !dom.contains(element)) return false;
    if (NodeSelection.isSelectable(node)) rendering = pos;
    return true;
  });
  return rendering === null ? null : NodeSelection.create(view.state.doc, rendering);
}

function moveMedia(view: EditorView, event: DragEvent, editorId: string): void {
  const transfer = event.dataTransfer;
  const dragged = draggedMedia(event.target);
  if (!transfer || !dragged) return;
  const { media, local } = dragged;
  const omitted = media.closest('[data-clipboard-omit]') !== null;
  if (omitted || (local && view.editable)) transfer.items.clear();
  if (!view.editable) return;
  const selection = selectionOfNodeRendering(view, media);
  if (selection === null) return;
  const dragging = { slice: selection.content(), move: true, node: selection };
  if (transfer.files.length) transfer.setData(NO_UPLOAD_TYPE, editorId);
  view.dragging = dragging;
  media.addEventListener(
    'dragend',
    () => {
      view.dragging = null;
    },
    { once: true },
  );
}

export const LocalRenderDrag = Extension.create({
  name: 'localRenderDrag',

  addProseMirrorPlugins() {
    const { editor } = this;
    const editorId = randomUUID();
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            dragstart: (view, event) => view.editable && draggedMedia(event.target) !== null,
          },
          handleDrop(view, event) {
            const startedIn = event.dataTransfer?.getData(NO_UPLOAD_TYPE);
            const files = [...(event.dataTransfer?.files ?? [])];
            if (!startedIn || startedIn === editorId || files.length === 0) return false;
            const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
            event.preventDefault();
            takeDroppedFiles(editor, files, at?.pos ?? 0);
            return true;
          },
        },
        view(view) {
          const onDragStart = (event: DragEvent) => moveMedia(view, event, editorId);
          view.dom.addEventListener('dragstart', onDragStart, true);
          return {
            destroy: () => view.dom.removeEventListener('dragstart', onDragStart, true),
          };
        },
      }),
    ];
  },
});
