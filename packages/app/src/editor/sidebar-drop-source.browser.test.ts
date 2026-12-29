import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { yCollab } from 'y-codemirror.next';
import * as Y from 'yjs';
import {
  forgetSidebarDragPayload,
  OK_SIDEBAR_DRAG_MIME,
  type SidebarDragPayload,
  writeSidebarDragPayload,
} from '@/lib/sidebar-drag';
import { createSidebarDropSourceExtension } from './sidebar-drop-source';

const disposers: (() => void)[] = [];

afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  forgetSidebarDragPayload();
  vi.restoreAllMocks();
});

function mountSource(markdown: string, documentPath = 'notes/today.md') {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('source');
  ytext.insert(0, markdown);
  const undoManager = new Y.UndoManager(ytext);
  const host = document.createElement('div');
  document.body.append(host);
  const view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc: ytext.toString(),
      extensions: [
        yCollab(ytext, null, { undoManager }),
        createSidebarDropSourceExtension({ documentPath, undoManager, slideDeck: false }),
      ],
    }),
  });
  disposers.push(() => {
    view.destroy();
    undoManager.destroy();
    ydoc.destroy();
    host.remove();
  });
  return { view, ytext, undoManager };
}

function sidebarDragData(payload: SidebarDragPayload, marked?: readonly SidebarDragPayload[]) {
  const transfer = new DataTransfer();
  Object.defineProperty(transfer, 'dropEffect', { value: 'none', writable: true });
  transfer.setData('text/plain', 'dragged/tree/path');
  writeSidebarDragPayload(transfer, payload, marked);
  return transfer;
}

function dispatchDrag(
  view: EditorView,
  type: 'dragover' | 'drop',
  pos: number,
  transfer: DataTransfer,
): { prevented: boolean } {
  vi.spyOn(view, 'posAtCoords').mockReturnValue(pos);
  const target = view.contentDOM.querySelector('.cm-line');
  if (!target) throw new Error('source editor has no line to drop on');
  const event = new DragEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: 40,
    clientY: 24,
    dataTransfer: transfer,
  });
  target.dispatchEvent(event);
  return { prevented: event.defaultPrevented };
}

function typeAtEnd(view: EditorView, text: string): void {
  view.dispatch({
    changes: { from: view.state.doc.length, insert: text },
    userEvent: 'input.type',
  });
}

describe('createSidebarDropSourceExtension', () => {
  test('accepts a sidebar drag over the source content as a copy', () => {
    const { view } = mountSource('Bravo\n\nCharlie\n');
    const transfer = sidebarDragData({
      v: 2,
      kind: 'doc',
      path: storedDocumentPath('guides/setup.md'),
      size: 1,
    });

    expect(dispatchDrag(view, 'dragover', 'Bravo\n'.length, transfer).prevented).toBe(true);
    expect(transfer.dropEffect).toBe('copy');
  });

  test('leaves an OS file drag over the source content to CodeMirror', () => {
    const { view } = mountSource('Bravo\n');
    const transfer = new DataTransfer();
    transfer.items.add(new File(['contents'], 'outside.txt'));

    expect(dispatchDrag(view, 'dragover', 0, transfer).prevented).toBe(false);
    expect(transfer.dropEffect).toBe('none');
  });

  test('a sidebar image dropped on a blank line lands as its own block, and its caption stands behind it', async () => {
    const { view, ytext } = mountSource('Bravo\n\nCharlie\n');
    const transfer = sidebarDragData({
      v: 2,
      kind: 'asset',
      assetPath: 'assets/photo.png',
      mediaKind: 'image',
    });

    expect(dispatchDrag(view, 'drop', 'Bravo\n'.length, transfer).prevented).toBe(true);

    const item = '<img src="/assets/photo.png" />';
    expect(ytext.toString()).toBe(`Bravo\n\n${item}\n\nCharlie\n`);
    await userEvent.keyboard('Fig. 1');
    expect(ytext.toString()).toBe(`Bravo\n\n${item}Fig. 1\n\nCharlie\n`);
  });

  test.each([
    {
      on: 'a line with text',
      after: '1. Bra',
      saved: '1. Bra[[guides/setup]] <img src="/assets/photo.png" />!vo\n\n2. Charlie\n',
    },
    {
      on: 'an empty line',
      after: '1. Bravo\n',
      saved: '1. Bravo\n\n[[guides/setup]]\n\n<img src="/assets/photo.png" />!\n\n2. Charlie\n',
    },
  ])(
    'marked items dropped on $on all land there, and typing goes on behind them',
    ({ after, saved }) => {
      const { view, ytext, undoManager } = mountSource('1. Bravo\n\n2. Charlie\n');
      const setup: SidebarDragPayload = {
        v: 2,
        kind: 'doc',
        path: storedDocumentPath('guides/setup.md'),
        size: 1,
      };
      const photo: SidebarDragPayload = {
        v: 2,
        kind: 'asset',
        assetPath: 'assets/photo.png',
        mediaKind: 'image',
      };

      dispatchDrag(view, 'drop', after.length, sidebarDragData(photo, [setup, photo]));
      view.dispatch(view.state.replaceSelection('!'));
      expect(ytext.toString()).toBe(saved);

      undoManager.undo();
      undoManager.undo();
      expect(ytext.toString()).toBe('1. Bravo\n\n2. Charlie\n');
    },
  );

  test('a drop is its own undo step between typing before and after it', () => {
    const { view, ytext, undoManager } = mountSource('Bravo\n\n');
    typeAtEnd(view, 'before');
    dispatchDrag(
      view,
      'drop',
      'Bravo\n'.length,
      sidebarDragData({
        v: 2,
        kind: 'doc',
        path: storedDocumentPath('guides/setup.md'),
        size: 1,
      }),
    );
    typeAtEnd(view, ' after');
    expect(ytext.toString()).toBe('Bravo\n\n[[guides/setup]]\n\nbefore after');

    undoManager.undo();
    expect(ytext.toString()).toBe('Bravo\n\n[[guides/setup]]\n\nbefore');
    undoManager.undo();
    expect(ytext.toString()).toBe('Bravo\n\nbefore');
  });

  test('a sidebar file whose name has a blank line is claimed without inserting anything', () => {
    const { view, ytext } = mountSource('Bravo\n\nCharlie\n');
    const transfer = sidebarDragData({
      v: 2,
      kind: 'asset',
      assetPath: 'notes/a\n\n<https:evil.example>\n\nb.png',
      mediaKind: 'image',
    });

    expect(dispatchDrag(view, 'drop', 'Bravo\n'.length, transfer).prevented).toBe(true);
    expect(ytext.toString()).toBe('Bravo\n\nCharlie\n');
  });

  test("a sidebar drop of a payload this window's sidebar did not write is claimed without inserting", () => {
    const { view, ytext } = mountSource('Bravo\n\nCharlie\n');
    const written = sidebarDragData({
      v: 2,
      kind: 'doc',
      path: storedDocumentPath('guides/setup.md'),
      size: 1,
    });
    const outside = new DataTransfer();
    outside.setData(
      OK_SIDEBAR_DRAG_MIME,
      JSON.stringify({
        v: 2,
        kind: 'doc',
        path: storedDocumentPath('guides/other.md'),
        size: 1,
      }),
    );
    outside.setData('text/plain', 'guides/other.md');

    expect(dispatchDrag(view, 'drop', 'Bravo\n'.length, outside).prevented).toBe(true);
    expect(ytext.toString()).toBe('Bravo\n\nCharlie\n');

    dispatchDrag(view, 'drop', 'Bravo\n'.length, written);
    expect(ytext.toString()).toBe('Bravo\n\n[[guides/setup]]\n\nCharlie\n');
  });
});
