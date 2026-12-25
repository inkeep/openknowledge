import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { act, cleanup, type RenderResult, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { OutlinePanel } from '@/components/OutlinePanel';
import { PageListProvider } from '@/components/PageListContext';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { queryClient } from '@/lib/data/query-client';
import { documentItem, filePage } from '@/test-utils/file-items.test-helper';
import { stubApiRoutes } from './api-routes.test-helper';
import { renderWithI18n } from './render-with-i18n.test-helper';

type TestDocumentPath = 'alpha.md' | 'beta.md';

const FRESH_HEADINGS: HeadingEntry[] = [
  { level: 1, text: 'Fresh destination', slug: 'fresh-destination' },
  { level: 2, text: 'New section', slug: 'new-section' },
];

type FakeProvider = { document: Y.Doc; isSynced: true; on: () => void; off: () => void };

let providers: Record<TestDocumentPath, FakeProvider>;
let selection: { activePath: TestDocumentPath; activeProvider: FakeProvider };

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => selection,
  useOptionalDocumentContext: () => selection,
}));

function syncedProvider(): FakeProvider {
  return { document: new Y.Doc(), isSynced: true, on: () => {}, off: () => {} };
}

function outlineTree(path: TestDocumentPath) {
  return (
    <PageListProvider>
      <OutlinePanel documentPath={path} isSourceMode={false} />
    </PageListProvider>
  );
}

function outlineResult(view: RenderResult) {
  const outline = view.queryByRole('navigation', { name: 'Document outline' });
  return {
    headings:
      outline === null
        ? []
        : within(outline)
            .queryAllByRole('button', { name: /^(?!Copy link to )/ })
            .map((button) => button.textContent),
    count: view.container.querySelector('[data-slot="panel-count"]')?.textContent,
    empty: view.queryByText('No headings yet.') !== null,
  };
}

function selectDocument(view: RenderResult, path: TestDocumentPath): void {
  selection = { activePath: path, activeProvider: providers[path] };
  view.rerender(outlineTree(path));
}

async function replaceHeadings(headings: HeadingEntry[]): Promise<void> {
  const doc = providers['alpha.md'].document;
  const source = doc.getText('source');
  await act(async () => {
    doc.transact(() => {
      source.delete(0, source.length);
      source.insert(
        0,
        headings.map((heading) => `${'#'.repeat(heading.level)} ${heading.text}`).join('\n\n') ||
          'A document without headings.',
      );
    });
  });
}

afterEach(() => {
  cleanup();
  queryClient.clear();
  providers['alpha.md'].document.destroy();
  providers['beta.md'].document.destroy();
  vi.unstubAllGlobals();
});

test('the outline shows the open page as it is now: edited, left, returned to, emptied or reopened', async () => {
  __resetPageListCacheForTests();
  providers = { 'alpha.md': syncedProvider(), 'beta.md': syncedProvider() };
  const write = (path: TestDocumentPath, text: string) =>
    providers[path].document.getText('source').insert(0, text);
  write('alpha.md', '# Alpha launch\n\n## Beta section\n\n### Gamma detail');
  write('beta.md', '# Other document');
  selection = { activePath: 'alpha.md', activeProvider: providers['alpha.md'] };
  stubApiRoutes({
    '/v1/brains/local/files': () =>
      Response.json(filePage(['alpha.md', 'beta.md'].map((path) => documentItem(path)))),
  });
  const view = renderWithI18n(outlineTree('alpha.md'));
  const shows = async (shown: RenderResult, when: string, headings: string[]) =>
    expect
      .poll(() => outlineResult(shown), { timeout: 5_000, message: when })
      .toEqual({ headings, count: String(headings.length), empty: headings.length === 0 });
  const fresh = FRESH_HEADINGS.map(({ text }) => text);

  await shows(view, 'opened', ['Alpha launch', 'Beta section', 'Gamma detail']);
  await replaceHeadings(FRESH_HEADINGS);
  await shows(view, 'edited while open', fresh);

  selectDocument(view, 'beta.md');
  await shows(view, 'the other page', ['Other document']);
  await replaceHeadings([]);
  selectDocument(view, 'alpha.md');
  await shows(view, 'emptied while away', []);

  selectDocument(view, 'beta.md');
  await shows(view, 'the other page again', ['Other document']);
  await replaceHeadings(FRESH_HEADINGS);
  selectDocument(view, 'alpha.md');
  await shows(view, 'written while away', fresh);

  view.unmount();
  await replaceHeadings(FRESH_HEADINGS.slice(1));
  await shows(renderWithI18n(outlineTree('alpha.md')), 'reopened', fresh.slice(1));
});
