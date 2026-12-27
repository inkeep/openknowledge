import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { publishAskComposerHeight } from '../ask-composer-inset';
import { DOCUMENT_SCROLL_HOST_CLASS } from '../document-scrollports';
import { sharedExtensions } from '../extensions/shared';
import { setChunkRenderingSkipped } from '../frozen-header-geometry';
import {
  deriveEditorClipOptions,
  deriveEditorShiftOptions,
  deriveEditorSizeOptions,
  docPosRegionAnchor,
  editorVisibleBand,
} from './editor-visible-region';

const CONFLICT_BAR = '--conflict-footer-height';

afterEach(() => {
  publishAskComposerHeight(null);
  document.documentElement.style.removeProperty(CONFLICT_BAR);
});

function openIn(pane: HTMLElement, content: string): Editor {
  document.body.append(pane);
  const editor = new Editor({ element: pane, extensions: sharedExtensions, content });
  onTestFinished(() => {
    editor.destroy();
    pane.remove();
  });
  return editor;
}

function openPane(content: string) {
  const pane = document.createElement('div');
  pane.className = DOCUMENT_SCROLL_HOST_CLASS;
  Object.assign(pane.style, {
    position: 'fixed',
    inset: '50px auto auto 0',
    width: '400px',
    height: '300px',
    overflow: 'auto',
  });
  return { pane, editor: openIn(pane, content) };
}

function positionIn(editor: Editor, text: string): number {
  let position = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === text) position = pos + 1;
  });
  if (position === -1) throw new Error(`"${text}" is not in the page`);
  return position;
}

describe('the part of the page that nothing covers', () => {
  test('ends above the Ask AI bar and the conflict bar, as tall as they are now', () => {
    const { editor, pane } = openPane('<p>Text</p>');
    const covered = () => pane.getBoundingClientRect().bottom - editorVisibleBand(editor, 1).bottom;
    const inset = deriveEditorClipOptions(editor, () => null);
    const shifted = () =>
      deriveEditorShiftOptions(editor, () => null)({ placement: 'bottom' }).padding.bottom;
    const conflictBar = (height: string) =>
      document.documentElement.style.setProperty(CONFLICT_BAR, height);

    expect([covered(), inset().padding.bottom]).toEqual([0, 0]);
    publishAskComposerHeight(120);
    expect([covered(), inset().padding.bottom]).toEqual([120, 120]);
    conflictBar('48px');
    expect([covered(), inset().padding.bottom, shifted()]).toEqual([168, 168, 168]);
    publishAskComposerHeight(null);
    expect([covered(), inset().padding.bottom]).toEqual([48, 48]);
    conflictBar('auto');
    expect([covered(), inset().padding.bottom]).toEqual([0, 0]);
  });

  test('ends at the keyboard where that covers the bars', () => {
    const { editor, pane } = openPane('<p>Text</p>');
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    publishAskComposerHeight(120);
    const { bottom } = pane.getBoundingClientRect();
    const endsWithKeyboardAt = (height: number) => {
      vi.stubGlobal('visualViewport', { pageTop: 0, height });
      const { padding } = deriveEditorClipOptions(editor, () => null)();
      return [padding.bottom, editorVisibleBand(editor, 1).bottom];
    };

    expect(endsWithKeyboardAt(bottom - 80)).toEqual([40, bottom - 120]);
    expect(endsWithKeyboardAt(bottom - 200)).toEqual([0, bottom - 200]);
  });

  test.each([
    { engine: 'the page', from: 0 },
    { engine: 'its visible part, as on an iPhone', from: -150 },
  ])(
    'ends at the keyboard when that has moved the page up, in a browser that measures from $engine',
    ({ from }) => {
      const { editor, pane } = openPane('<p>Text</p>');
      onTestFinished(() => {
        vi.unstubAllGlobals();
        document.documentElement.style.marginTop = '';
      });
      publishAskComposerHeight(120);
      document.documentElement.style.marginTop = `${from}px`;
      pane.style.top = `${50 + from}px`;
      vi.stubGlobal('visualViewport', { offsetTop: 150, pageTop: 150, height: 100 });

      expect(deriveEditorClipOptions(editor, () => null)().padding.bottom).toBe(20);
      expect(editorVisibleBand(editor, 1).bottom).toBe(230 + from);
    },
  );

  test('is empty, not upside down, when the bars are taller than the pane', () => {
    const { editor } = openPane('<p>Text</p>');
    publishAskComposerHeight(500);
    const { top, bottom } = editorVisibleBand(editor, 1);
    expect(bottom).toBe(top);
  });

  test('is the window, with no limit on width, for an editor outside a page or not on screen yet', () => {
    const floating = document.createElement('div');
    for (const editor of [
      openIn(document.createElement('div'), '<p>Text</p>'),
      new Editor({ element: null, extensions: sharedExtensions }),
    ]) {
      floating.style.maxWidth = '123px';
      deriveEditorSizeOptions(editor)().apply({ elements: { floating, reference: floating } });
      expect(floating.style.maxWidth).toBe('');
      expect(deriveEditorClipOptions(editor, () => null)()).toEqual({
        padding: { top: 0, bottom: 0 },
      });
    }
  });
});

describe('the part of the page under a table whose header stays at the top', () => {
  const ROWS = Array.from({ length: 30 }, (_, row) => `<tr><td>Row ${row}</td></tr>`).join('');
  const REST = Array.from({ length: 30 }, (_, line) => `<p>Line ${line}</p>`).join('');
  const page = (cell: string) =>
    `<p>Before</p><table><tbody><tr><${cell}>Name</${cell}></tr>${ROWS}</tbody></table>${REST}`;

  function openTable(cell = 'th') {
    const { editor, pane } = openPane(page(cell));
    const table = pane.querySelector('table') ?? expect.unreachable('no table');
    const header = table.rows[0].getBoundingClientRect().height;
    const coveredFor = (text: string) => {
      const position = positionIn(editor, text);
      const anchor = docPosRegionAnchor(editor, position);
      return [
        deriveEditorClipOptions(editor, anchor)().padding.top,
        deriveEditorShiftOptions(editor, anchor)({ placement: 'bottom' }).padding.top,
        editorVisibleBand(editor, position).top - pane.getBoundingClientRect().top,
      ].map(Math.round);
    };
    const scrollTableTo = (edge: 'top' | 'bottom', distance: number) => {
      pane.scrollTop +=
        table.getBoundingClientRect()[edge] - pane.getBoundingClientRect().top - distance;
    };
    return { table, header: Math.round(header), coveredFor, scrollTableTo };
  }

  test.each([
    { where: 'before the table reaches the top', edge: 'top', distance: 10, covers: () => 0 },
    {
      where: 'in the middle of the table',
      edge: 'top',
      distance: -200,
      covers: (header: number) => header,
    },
    { where: 'as its last row leaves', edge: 'bottom', distance: 15, covers: () => 15 },
    { where: 'after the table', edge: 'bottom', distance: -10, covers: () => 0 },
  ] as const)('starts below what is left of the header $where', ({ edge, distance, covers }) => {
    const { header, coveredFor, scrollTableTo } = openTable();
    scrollTableTo(edge, distance);
    const covered = covers(header);
    expect(coveredFor('Row 20')).toEqual([covered, covered, covered]);
  });

  test('includes the header for something that belongs to the header', () => {
    const { coveredFor, scrollTableTo } = openTable();
    scrollTableTo('top', -200);
    expect(coveredFor('Name')).toEqual([0, 0, 0]);
  });

  test('includes the first row when it is no header, and a table that is not drawn', () => {
    const plain = openTable('td');
    plain.scrollTableTo('top', -200);
    expect(plain.coveredFor('Row 20')).toEqual([0, 0, 0]);

    const skipped = openTable();
    const chunk = skipped.table.parentElement ?? expect.unreachable('no wrapper');
    setChunkRenderingSkipped(chunk, true);
    onTestFinished(() => setChunkRenderingSkipped(chunk, false));
    skipped.scrollTableTo('top', -200);
    expect(skipped.coveredFor('Row 20')).toEqual([0, 0, 0]);
  });
});
