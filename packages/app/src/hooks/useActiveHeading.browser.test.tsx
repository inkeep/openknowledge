import { EditorView as SourceView } from '@codemirror/view';
import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { extractHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { EditorDocumentActivityProvider } from '@/editor/document-activity-context';
import { EditorContent } from '@/editor/EditorContent';
import { sharedExtensions } from '@/editor/extensions/shared';
import { registerFullPageCmView, unregisterFullPageCmView } from '@/editor/full-page-cm-views';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { type HeldHeading, useActiveHeading } from './useActiveHeading';

vi.mock('@/lib/collaboration-session-context', () => ({
  useCollaborationSession: () => null,
}));

const DOC_NAME = 'active-heading-doc';
const manager = new MarkdownManager({ extensions: coreExtensions });

let editor: Editor | null = null;
const strays: HTMLElement[] = [];

afterEach(() => {
  cleanup();
  for (const stray of strays.splice(0)) stray.remove();
  if (editor) {
    unregisterEditor(DOC_NAME, editor);
    editor.destroy();
    editor = null;
  }
});

function lines(label: string, count: number): string[] {
  return Array.from({ length: count }, (_, line) => `${label}, line ${line + 1}.`);
}

function section(heading: string, count: number): string {
  return [heading, ...lines(heading.replace(/^#+ /, ''), count)].join('\n\n');
}

async function openDocument(
  markdown: string,
): Promise<{ scroller: HTMLElement; rows: HeadingEntry[] }> {
  const opened = new Editor({ extensions: sharedExtensions, content: manager.parse(markdown) });
  editor = opened;
  const view = renderWithI18n(
    <EditorDocumentActivityProvider active documentPath={DOC_NAME}>
      <div data-testid="editor-scroll-container" className="fixed inset-0 overflow-y-auto">
        <EditorContent editor={opened} />
      </div>
    </EditorDocumentActivityProvider>,
  );
  await waitFor(() => expect(getEditorView(opened)?.dom.isConnected).toBe(true));
  registerEditor(DOC_NAME, opened);
  return {
    scroller: view.getByTestId('editor-scroll-container'),
    rows: extractHeadings(markdown),
  };
}

function heading(scroller: HTMLElement, id: string): HTMLElement {
  const element = scroller.querySelector<HTMLElement>(`[id="${id}"]`);
  if (!element) throw new Error(`no heading with id ${id}`);
  return element;
}

async function settle(scroller: HTMLElement, place: () => void): Promise<void> {
  let previous = Number.NaN;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    place();
    await frames(2);
    if (scroller.scrollTop === previous) return;
    previous = scroller.scrollTop;
  }
  throw new Error('the document kept moving');
}

function placeHeading(scroller: HTMLElement, id: string, top: number): Promise<void> {
  return settle(scroller, () => {
    scroller.scrollTop += heading(scroller, id).getBoundingClientRect().top - top;
  });
}

function scrollToEnd(scroller: HTMLElement): Promise<void> {
  return settle(scroller, () => {
    scroller.scrollTop = scroller.scrollHeight;
  });
}

function scrollAsReader(target: HTMLElement, by: number): void {
  target.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: by }));
  target.scrollTop += by;
}

function frames(count: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number) => {
      if (left === 0) resolve();
      else requestAnimationFrame(() => step(left - 1));
    };
    step(count);
  });
}

const THREE_SECTIONS = [
  section('# Alpha', 60),
  section('## Beta', 60),
  section('## Gamma', 60),
].join('\n\n');
const SHORT_LAST_SECTION = [
  section('# Alpha', 60),
  section('## Beta', 60),
  section('## Gamma', 2),
].join('\n\n');

function readHeadings(rows: readonly HeadingEntry[], held: HeldHeading | null = null) {
  return renderHook(
    (headings: readonly HeadingEntry[]) =>
      useActiveHeading(headings, { documentPath: DOC_NAME, held }),
    { initialProps: rows },
  );
}

const GAMMA: HeldHeading = { documentPath: DOC_NAME, slug: 'gamma' };

test('marks the section being read, from above the first heading to the last', async () => {
  const { scroller, rows } = await openDocument(
    [...lines('Introduction', 60), THREE_SECTIONS].join('\n\n'),
  );
  const elsewhere = Object.assign(document.createElement('h2'), {
    id: 'gamma',
    textContent: 'Gamma',
    hidden: true,
  });
  document.body.prepend(elsewhere);
  strays.push(elsewhere);
  const markdown = new SourceView({ doc: '', parent: document.body });
  registerFullPageCmView(DOC_NAME, markdown, 'sourceEditor');
  onTestFinished(() => {
    unregisterFullPageCmView(DOC_NAME, markdown);
    markdown.destroy();
  });

  const { result } = readHeadings(rows);
  await waitFor(() => expect(result.current).toBe('alpha'));
  for (const [slug, top] of [
    ['beta', 40],
    ['beta', -200],
    ['gamma', 40],
    ['alpha', 40],
  ] as const) {
    await placeHeading(scroller, slug, top);
    await waitFor(() => expect(result.current).toBe(slug));
  }
});

test('updates the current section when skipped paragraphs render after a scroll', async ({
  signal,
}) => {
  const { scroller, rows } = await openDocument(THREE_SECTIONS);
  await document.fonts.ready;
  await framesPassed(signal);
  scroller.style.overflowAnchor = 'none';
  const middle = window.innerHeight / 2;
  const betaTop = () => heading(scroller, 'beta').getBoundingClientRect().top;
  const { result } = readHeadings(rows);
  expect(result.current).toBe('alpha');

  scrollAsReader(scroller, betaTop() - middle - 10);
  const position = scroller.scrollTop;
  expect(betaTop()).toBeGreaterThan(middle);
  await waitFor(() => expect(betaTop()).toBeLessThan(middle));
  await waitFor(() => expect(result.current).toBe('beta'));
  expect(scroller.scrollTop).toBe(position);
});

test('marks the right row below tabs, an undefined link label and a hash line in math', async () => {
  const { scroller, rows } = await openDocument(
    [
      section('# Alpha', 5),
      '<Tabs id="choices">\n<Tab label="One" id="one">\n\n## One heading\n\nOne content.\n\n</Tab>\n<Tab label="Two" id="two">\n\n## Two heading\n\nTwo content.\n\n</Tab>\n</Tabs>',
      section('## After tabs', 60),
      section('## See [the docs][manual]', 60),
      '$$\n# Inside\n$$',
      section('## Beta', 60),
    ].join('\n\n'),
  );
  expect(rows.map((row) => row.slug)).toEqual([
    'alpha',
    'one-heading',
    'two-heading',
    'after-tabs',
    'see-the-docs-manual',
    'beta',
  ]);
  await waitFor(() =>
    expect(
      [heading(scroller, 'one-heading'), heading(scroller, 'two-heading')].filter(
        (element) => !element.checkVisibility(),
      ),
    ).toHaveLength(1),
  );

  const { result } = readHeadings(rows);
  for (const slug of ['after-tabs', 'see-the-docs-manual', 'beta']) {
    await placeHeading(scroller, slug, 40);
    await waitFor(() => expect(result.current).toBe(slug));
  }
});

test('tracks unchanged rows while a heading edit has not reached the outline', async () => {
  const { scroller, rows } = await openDocument(THREE_SECTIONS);
  await placeHeading(scroller, 'alpha', 40);
  const { result } = readHeadings(rows);
  await waitFor(() => expect(result.current).toBe('alpha'));

  if (!editor) throw new Error('expected a registered editor');
  editor.commands.setContent(manager.parse(THREE_SECTIONS.replace('## Beta', '## Renamed')));
  await placeHeading(scroller, 'gamma', 40);
  await waitFor(() => expect(result.current).toBe('gamma'));
});

test('keeps the current row until the outline catches up with a removed duplicate', async () => {
  const { scroller, rows } = await openDocument(`## Beta\n\n${THREE_SECTIONS}`);
  await placeHeading(scroller, 'beta-1', 40);
  const { result, rerender } = readHeadings(rows);
  await waitFor(() => expect(result.current).toBe('beta-1'));

  if (!editor) throw new Error('expected a registered editor');
  editor.commands.setContent(manager.parse(THREE_SECTIONS));
  await placeHeading(scroller, 'beta', 40);
  await act(async () => {
    scroller.dispatchEvent(new Event('scroll'));
    await frames(2);
  });
  expect(result.current).toBe('beta-1');
  rerender([...rows]);
  expect(result.current).toBe('beta-1');

  rerender(extractHeadings(THREE_SECTIONS));
  await waitFor(() => expect(result.current).toBe('beta'));
  editor.commands.setContent(manager.parse(`An edit above the headings.\n\n${THREE_SECTIONS}`));
  await placeHeading(scroller, 'gamma', 40);
  await waitFor(() => expect(result.current).toBe('gamma'));
});

test('pasting a copy of two headings below the reader preserves the first visible heading', async ({
  signal,
}) => {
  const pair = '# Alpha\n\n## Beta\n\n';
  const tail = section('## Gamma', 60);
  const { scroller, rows } = await openDocument(pair + tail);
  await placeHeading(scroller, 'beta', 10);
  const { result } = readHeadings(rows);
  await waitFor(() => expect(result.current).toBe('beta'));
  if (!editor) throw new Error('expected a registered editor');
  editor.commands.setContent(manager.parse(pair + pair + tail));
  await placeHeading(scroller, 'beta', 10);
  scroller.dispatchEvent(new Event('scroll'));
  await framesPassed(signal);
  expect(result.current).toBe('beta');
});

test('follows the original in source mode while the outline is missing a new duplicate', async ({
  signal,
}) => {
  const markdown = `# Alpha\n\n${section('## Beta', 60)}`;
  const rows = extractHeadings(markdown);
  const source = new SourceView({ doc: markdown, parent: document.body });
  source.dom.style.cssText = 'position:fixed;inset:0';
  source.scrollDOM.style.cssText = 'height:300px;overflow:auto';
  registerFullPageCmView(DOC_NAME, source, 'sourceEditor');
  try {
    const { result } = renderHook(() =>
      useActiveHeading(rows, { documentPath: DOC_NAME, isSourceMode: true }),
    );
    await waitFor(() => expect(result.current).toBe('alpha'));
    source.dispatch({ changes: { from: 0, insert: '# Alpha\n\n' } });
    const original = source.state.doc.line(3).from;
    await framesPassed(signal);
    await settle(source.scrollDOM, () => {
      source.scrollDOM.scrollTop += source.documentTop + source.lineBlockAt(original).top - 5;
    });
    source.scrollDOM.dispatchEvent(new Event('scroll'));
    await framesPassed(signal);
    expect(source.documentTop + source.lineBlockAt(0).top).toBeLessThan(0);
    expect(result.current).toBe('alpha');
  } finally {
    unregisterFullPageCmView(DOC_NAME, source);
    source.destroy();
  }
});

test('a clicked heading low on the screen stays marked until the reader scrolls the page', async () => {
  const { scroller, rows } = await openDocument(SHORT_LAST_SECTION);
  await scrollToEnd(scroller);
  const list = document.createElement('div');
  list.className = 'fixed top-0 right-0 h-20 w-20 overflow-y-auto';
  list.append(Object.assign(document.createElement('div'), { className: 'h-96' }));
  const outlineRow = document.createElement('button');
  document.body.append(list, outlineRow);
  strays.push(list, outlineRow);
  const reading = readHeadings(rows);
  const { result } = readHeadings(rows, GAMMA);
  await waitFor(() => expect(reading.result.current).toBe('beta'));
  expect(result.current).toBe('gamma');

  scrollAsReader(list, 60);
  await waitFor(() => expect(list.scrollTop).toBe(60));
  await frames(3);
  expect(result.current, 'after scrolling something else').toBe('gamma');

  outlineRow.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Tab' }));
  scroller.scrollTop -= 6;
  await frames(3);
  expect(result.current, 'after a key pressed elsewhere').toBe('gamma');

  scrollAsReader(scroller, -40);
  await waitFor(() => expect(result.current).toBe('beta'));
});

test('a clicked heading is marked while the jump is on its way, until something scrolls it off', async () => {
  const { scroller, rows } = await openDocument(THREE_SECTIONS);
  await placeHeading(scroller, 'alpha', 40);
  const { result } = readHeadings(rows, GAMMA);
  await waitFor(() => expect(result.current).toBe('gamma'));

  await placeHeading(scroller, 'gamma', 40);
  await frames(3);
  expect(result.current).toBe('gamma');

  scroller.scrollTop = 0;
  await waitFor(() => expect(result.current).toBe('alpha'));
});
