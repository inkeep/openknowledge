import type { HocuspocusProvider } from '@hocuspocus/provider';
import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor, getSchema } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { assert, expect, onTestFinished, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { initializeBrainScope } from '@/lib/brain-scope';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { createEditorClipboard } from '../clipboard';
import { EditorContent } from '../EditorContent';
import { buildPatternDConstructorOptions } from '../TiptapEditor';
import { sharedExtensions } from './shared';

const markdownManager = new MarkdownManager({ extensions: coreExtensions });
const schema = getSchema(sharedExtensions);

interface Point {
  readonly x: number;
  readonly y: number;
}

export function twoFrames(): Promise<void> {
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

function registerPluginAsTheMenusDo(editor: Editor): void {
  editor.registerPlugin(new Plugin({}));
}

export async function openTableEditor(
  markdown: string,
  { width, height }: { width: number; height: number },
) {
  initializeBrainScope({ brainPath: '/acme/roadmap' });
  onTestFinished(() => initializeBrainScope({ brainPath: null }));
  const document = new Y.Doc();
  onTestFinished(() => document.destroy());
  prosemirrorJSONToYXmlFragment(
    schema,
    markdownManager.parse(markdown),
    document.getXmlFragment('default'),
  );
  const awareness = new Awareness(document);
  onTestFinished(() => awareness.destroy());
  const provider = {
    document,
    configuration: { name: `table-${crypto.randomUUID()}` },
    awareness,
  } as unknown as HocuspocusProvider;
  const editor = new Editor(
    buildPatternDConstructorOptions({
      provider,
      clipboard: createEditorClipboard({}),
      ctorStart: 0,
    }),
  );
  onTestFinished(() => editor.destroy());
  editor.mount(window.document.createElement('div'));
  const view = renderWithPersonalSettings(
    <section
      data-editor-pane-id="table-page"
      data-testid="editor-scroll-container"
      className="editor-doc-scroll"
      style={{
        position: 'fixed',
        left: 40,
        top: 40,
        width,
        height,
        overflow: 'hidden auto',
        background: 'var(--background)',
      }}
    >
      <div className="tiptap-editor">
        <EditorContent editor={editor} />
      </div>
    </section>,
  );
  onTestFinished(() => view.unmount());
  registerPluginAsTheMenusDo(editor);
  const pane = view.container.querySelector<HTMLElement>('.editor-doc-scroll');
  assert(pane);
  const wrapper = () => {
    const found = pane.querySelector<HTMLElement>('.ProseMirror .tableWrapper');
    assert(found, 'the page shows a table');
    return found;
  };
  await window.document.fonts.ready;
  await vi.waitFor(() => {
    const table = wrapper();
    const reached = table.getBoundingClientRect().top < pane.getBoundingClientRect().bottom;
    assert(!reached || table.clientWidth > 0, 'the table on screen is drawn');
  });
  await twoFrames();
  const rows = () =>
    Array.from(wrapper().querySelectorAll<HTMLTableRowElement>(':scope > table > tbody > tr'));
  const cell = (row: number, column = 0) => {
    const found = rows().at(row)?.cells[column];
    assert(found, `row ${row} has a cell ${column}`);
    return found;
  };
  const selected = () => Array.from(pane.querySelectorAll<HTMLTableCellElement>('.selectedCell'));
  return {
    editor,
    ydoc: document,
    pane,
    get wrapper() {
      return wrapper();
    },
    rows,
    cell,
    selected,
  };
}

export type TableEditor = Awaited<ReturnType<typeof openTableEditor>>;

export function centerOf(element: Element): Point {
  const box = element.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

export function headerOffset({ pane, cell }: TableEditor): number {
  return cell(0).getBoundingClientRect().top - pane.getBoundingClientRect().top;
}

export async function scrollRowBelowPaneTop(table: TableEditor, row: number, distance: number) {
  const { pane, cell } = table;
  pane.scrollTop +=
    cell(row).getBoundingClientRect().top - pane.getBoundingClientRect().top - distance;
  await expect.poll(() => Math.abs(headerOffset(table))).toBeLessThan(2);
  await twoFrames();
}

export async function dragUntilSelected(
  path: readonly [Point, Point],
  target: HTMLElement,
): Promise<void> {
  const [start, held] = path;
  await commands.mouse([{ to: start }, 'down', { to: held, steps: 2 }]);
  await holdUntilSelected(held, target);
}

export async function holdUntilSelected(held: Point, target: HTMLElement): Promise<void> {
  for (let round = 0; round < 40 && !target.classList.contains('selectedCell'); round++) {
    await commands.mouse(
      Array.from({ length: 4 }, (_, step) => ({ to: { x: held.x + (step % 2), y: held.y } })),
    );
  }
  expect(target.classList.contains('selectedCell'), `reached "${target.textContent}"`).toBe(true);
}
