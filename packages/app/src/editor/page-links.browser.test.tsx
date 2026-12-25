import { createTargetNamespace } from '@inkeep/openknowledge-core';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { cleanup } from '@testing-library/react';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { FileAccessContext } from '@/cloud-web/file-access';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { documentContent } from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { stubApiRoutes } from '../../tests/foundation/api-routes.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { scopeExtensionsToDocument, sharedExtensions } from './extensions/shared';
import { InteractionLayerView } from './interaction-layer';
import { getInteractionLayer } from './interaction-layer-host';
import { __resetPageListCacheForTests } from './page-list-cache';

const DOC_NAME = 'notes/today.md';
const PAGES = [DOC_NAME, 'plans/roadmap.md'];

vi.mock('../components/PageListContext', () => {
  const pageList = () => pageListDouble({ pages: createTargetNamespace('document', PAGES) });
  return { usePageList: pageList, useOptionalPageList: pageList };
});

const extensions = scopeExtensionsToDocument(sharedExtensions, DOC_NAME);
const markdownManager = new MarkdownManager({ extensions });

vi.mock('./extensions/use-headings', () => ({ useHeadings: () => [] }));

beforeEach(() => {
  serveLocalBrainBootstrap();
  publishListedDocuments(PAGES);
  window.location.hash = `#/${DOC_NAME}`;
  stubApiRoutes({
    '/v1/brains/local/documents/content': (url) =>
      Response.json(documentContent(url.searchParams.get('path') ?? '', 'The roadmap.')),
    '/v1/brains/local/links/backlink-counts': () => Response.json({ counts: {} }),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  __resetPageListCacheForTests();
  window.location.hash = '';
});

function Page({ markdown, onEditor }: { markdown: string; onEditor: (editor: Editor) => void }) {
  const editor = useEditor({
    extensions,
    content: markdownManager.parse(markdown, { sourcePath: DOC_NAME }) as object,
    immediatelyRender: true,
    onCreate: ({ editor }) => onEditor(editor),
  });
  return (
    <FileAccessContext value={null}>
      <SingleFileModeProvider>
        <button type="button">Files</button>
        <div
          data-testid="editor-scroll-container"
          style={{ height: 400, overflow: 'auto', padding: 48 }}
        >
          <EditorContent editor={editor} />
        </div>
        <InteractionLayerView store={getInteractionLayer(editor).store} />
      </SingleFileModeProvider>
    </FileAccessContext>
  );
}

async function openPage(markdown: string): Promise<Editor> {
  await page.viewport(1000, 700);
  const ready = Promise.withResolvers<Editor>();
  renderWithI18n(<Page markdown={markdown} onEditor={ready.resolve} />);
  return ready.promise;
}

const toolbar = () => document.querySelector('[data-ok-prop-panel]');

test.each([
  {
    link: 'a Markdown link',
    markdown: '[Plans](../plans/roadmap.md)',
    opens: '#/plans/roadmap.md',
  },
  { link: 'a wiki link', markdown: '[[plans/roadmap|Plans]]', opens: '#/plans/roadmap.md' },
  {
    link: 'a link to a section of this page',
    markdown: '[Plans](#next-steps)\n\n## Next steps',
    opens: `#/${DOC_NAME}#next-steps`,
  },
])('a click on $link goes there and leaves no toolbar behind', async ({ markdown, opens }) => {
  await openPage(markdown);

  await userEvent.hover(page.getByText('Plans'));
  await expect.poll(toolbar).not.toBeNull();
  await userEvent.click(page.getByText('Plans'));

  await expect.poll(() => window.location.hash).toBe(opens);
  await expect.poll(toolbar).toBeNull();
});

test('a click on a Markdown link to a web address opens it in a new tab and leaves the page open', async () => {
  const openTab = vi.spyOn(window, 'open').mockReturnValue(null);
  onTestFinished(() => openTab.mockRestore());
  await openPage('[Plans](https://example.com/plans)');

  await userEvent.click(page.getByText('Plans'));

  await expect
    .poll(() => openTab.mock.calls)
    .toEqual([['https://example.com/plans', '_blank', 'noopener,noreferrer']]);
  expect(window.location.hash).toBe(`#/${DOC_NAME}`);
});

test.each([
  { link: 'a Markdown link', markdown: '[Plans](../plans/roadmap.md)' },
  { link: 'a wiki link', markdown: '[[plans/roadmap|Plans]]' },
])(
  'the toolbar of $link comes and goes with the pointer and moves neither the page nor the focus',
  async ({ markdown }) => {
    const filler = Array.from({ length: 60 }, (_, index) => `Paragraph ${index}`).join('\n\n');
    await openPage(`${filler}\n\n${markdown}\n\n${filler}`);
    const files = page.getByRole('button', { name: 'Files' });
    await userEvent.click(files);
    const link = page.getByText('Plans');
    link.element().scrollIntoView({ block: 'center' });
    const linkTop = () => link.element().getBoundingClientRect().top;
    let reading = Number.NaN;
    await expect
      .poll(() => {
        const settled = linkTop() === reading;
        reading = linkTop();
        return settled;
      })
      .toBe(true);

    await userEvent.hover(link);
    await expect.poll(toolbar).not.toBeNull();
    await userEvent.hover(files);
    await expect.poll(toolbar).toBeNull();

    const seen = new Set<number>();
    for (let frame = 0; frame < 12; frame += 1) {
      await new Promise(requestAnimationFrame);
      seen.add(linkTop());
    }
    expect([...seen]).toEqual([reading]);
    await expect.element(files).toHaveFocus();
  },
);

test('a page picked in the link dialog of a cleared link is what the link is saved with', async () => {
  const editor = await openPage('[Plans](old.md)');

  await userEvent.hover(page.getByText('Plans'));
  await expect.poll(toolbar).not.toBeNull();
  await userEvent.click(page.getByRole('button', { name: 'Edit' }));
  const target = page.getByRole('combobox', { name: 'Page' });
  await target.fill('');
  await expect
    .element(page.getByRole('combobox', { name: /^Section/, includeHidden: true }))
    .toBeVisible();
  await target.fill('/plans');
  await userEvent.click(page.getByRole('option', { name: '/plans/roadmap.md Page' }));
  await expect.element(target).toHaveValue('plans/roadmap.md');
  await userEvent.click(page.getByRole('button', { name: 'Save' }));

  await expect
    .poll(() => markdownManager.serialize(editor.getJSON()))
    .toBe('[Plans](../plans/roadmap.md)\n');
});
