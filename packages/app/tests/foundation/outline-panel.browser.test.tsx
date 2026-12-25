import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { act, cleanup, type RenderResult, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { OutlinePanel } from '@/components/OutlinePanel';
import { PageListProvider } from '@/components/PageListContext';
import { Textarea } from '@/components/ui/textarea';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { documentItem, filePage } from '@/test-utils/file-items.test-helper';
import { stubApiRoutes } from './api-routes.test-helper';
import {
  advanceTime,
  clickAndFlush,
  transitionsSettled,
  useControlledTime,
} from './controlled-time.test-helper';
import { renderWithI18n } from './render-with-i18n.test-helper';

const DOC_PATH = 'offsite/liveblocks/liveblocks.md';
const OTHER_PATH = 'offsite/other.md';
const BRAIN_ID = 'project-1';

type OpenPage = { document: Y.Doc; isSynced: true; on: () => void; off: () => void };

let selection: { activePath: string; activeProvider: OpenPage };
let pages: Record<string, OpenPage>;

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => selection,
  useOptionalDocumentContext: () => selection,
}));

function openPage(markdown: string): OpenPage {
  const document = new Y.Doc();
  document.getText('source').insert(0, markdown);
  return { document, isSynced: true, on: () => {}, off: () => {} };
}

function select(path: string): void {
  selection = { activePath: path, activeProvider: pages[path] };
}

function outline() {
  return (
    <>
      <PageListProvider>
        <OutlinePanel documentPath={selection.activePath} isSourceMode={false} />
      </PageListProvider>
      <Textarea aria-label="Editor stand-in" />
      <div data-testid="elsewhere" className="fixed right-0 bottom-0 size-8" />
    </>
  );
}

function shown(element: Element): boolean {
  return element.checkVisibility({ opacityProperty: true });
}

function statusTexts(view: RenderResult): (string | null)[] {
  return view.getAllByRole('status').map((status) => status.textContent);
}

async function pointElsewhere(view: RenderResult): Promise<void> {
  await userEvent.hover(view.getByTestId('elsewhere'));
}

function outlineResult(view: RenderResult) {
  const list = view.queryByRole('navigation', { name: 'Document outline' });
  return {
    headings:
      list === null
        ? []
        : within(list)
            .queryAllByRole('button', { name: /^(?!Copy link to )/ })
            .map((button) => button.textContent),
    count: view.container.querySelector('[data-slot="panel-count"]')?.textContent,
    empty: view.queryByText('No headings yet.') !== null,
  };
}

beforeEach(() => {
  __resetPageListCacheForTests();
  __resetDocumentListInflightForTests();
  pages = {
    [DOC_PATH]: openPage('# Liveblocks\n\n## What is it\n\n## Comments'),
    [OTHER_PATH]: openPage('# Other page'),
  };
  select(DOC_PATH);
  stubApiRoutes({
    [`/v1/brains/${BRAIN_ID}/files`]: () =>
      Response.json(
        filePage(
          [DOC_PATH, OTHER_PATH].map((path) =>
            documentItem(path, {
              id: generateResourceId('document'),
              size: 1,
              updatedAt: '2026-10-05T00:00:00.000Z',
            }),
          ),
        ),
      ),
  });
  setBrowserBrainId(BRAIN_ID);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  for (const page of Object.values(pages)) page.document.destroy();
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a section link copies the address of its heading, by pointer and by keyboard, and leaves keyboard focus where it was', async () => {
  const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const view = renderWithI18n(outline());
  const copy = await view.findByRole('button', { name: 'Copy link to What is it' });
  const editor = view.getByRole('textbox', { name: 'Editor stand-in' });
  editor.focus();

  await userEvent.click(copy);

  await vi.waitFor(() => expect(statusTexts(view)).toContain('Copied'));
  const address = `${window.location.origin}${window.location.pathname}#/${DOC_PATH}#what-is-it`;
  expect(write).toHaveBeenCalledExactlyOnceWith(address);
  expect(document.activeElement).toBe(editor);

  const { href } = window.location;
  copy.focus();
  await userEvent.keyboard('{Enter}');
  await vi.waitFor(() => expect(write.mock.calls).toEqual([[address], [address]]));
  expect(document.activeElement).toBe(copy);
  expect(window.location.href).toBe(href);
});

test('a section link shows while its row is pointed at, while it is tabbed to and while "Copied" lasts, and is hidden otherwise', async () => {
  vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const view = renderWithI18n(outline());
  const heading = await view.findByRole('button', { name: 'What is it' });
  const copy = view.getByRole('button', { name: 'Copy link to What is it' });
  await pointElsewhere(view);
  await vi.waitFor(() => expect(shown(copy)).toBe(false));

  heading.focus();
  await userEvent.keyboard('{Tab}');
  expect(document.activeElement).toBe(copy);
  await vi.waitFor(() => expect(shown(copy)).toBe(true));
  copy.blur();
  await vi.waitFor(() => expect(shown(copy)).toBe(false));

  await userEvent.hover(heading);
  await vi.waitFor(() => expect(shown(copy)).toBe(true));

  useControlledTime();
  await clickAndFlush(copy);
  await pointElsewhere(view);
  await transitionsSettled();
  expect(statusTexts(view)).toContain('Copied');
  expect(shown(copy)).toBe(true);
  await advanceTime(1500);
  expect(statusTexts(view)).not.toContain('Copied');
  await transitionsSettled();
  expect(shown(copy)).toBe(false);
});

test('coming back to a page that changed meanwhile, or opening the outline again, lists and counts its headings as they are now, and says when none is left', async () => {
  const view = renderWithI18n(outline());
  const expectHeadings = (shownIn: RenderResult, headings: string[]) =>
    expect
      .poll(() => outlineResult(shownIn))
      .toEqual({ headings, count: String(headings.length), empty: headings.length === 0 });
  const visit = async (path: string, headings: string[]) => {
    select(path);
    view.rerender(outline());
    await expectHeadings(view, headings);
  };
  const rewrite = async (markdown: string) => {
    const document = pages[DOC_PATH].document;
    const source = document.getText('source');
    await act(async () => {
      document.transact(() => {
        source.delete(0, source.length);
        source.insert(0, markdown);
      });
    });
  };
  await view.findByRole('button', { name: 'Liveblocks' });
  await visit(DOC_PATH, ['Liveblocks', 'What is it', 'Comments']);

  await visit(OTHER_PATH, ['Other page']);
  await rewrite('# Fresh start\n\n## New section');
  await visit(DOC_PATH, ['Fresh start', 'New section']);

  await visit(OTHER_PATH, ['Other page']);
  await rewrite('A page without headings.');
  await visit(DOC_PATH, []);

  view.unmount();
  await rewrite('# Written while the outline was closed');
  await expectHeadings(renderWithI18n(outline()), ['Written while the outline was closed']);
});
