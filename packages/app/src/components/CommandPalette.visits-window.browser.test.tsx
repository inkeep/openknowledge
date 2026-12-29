import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getPageListCache } from '@/editor/page-list-cache';
import { hashFromDocPath, pushPreviewHash } from '@/lib/doc-hash';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { openBrainWindow } from './brain-window.test-helper';
import { loadOmnibarRecents, saveOmnibarRecents } from './command-palette-recents';
import { openPaneWindow } from './pane-window.test-helper';

const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
const documentText = (path: string) => `Read ${path}`;

async function openFromFiles(path: string) {
  await page.getByRole('treeitem', { name: path, exact: true }).dblClick();
  await expect.element(page.getByText(`Read ${path}`, { exact: true })).toBeVisible();
}

async function expectRecentlyOpened(paths: readonly string[]) {
  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
  await expect.element(palette.getByText('Recently opened')).toBeVisible();
  const files = palette.getByTestId(/^command-palette-nav-file-/);
  expect(files.elements().map((row) => row.getAttribute('data-testid'))).toEqual(
    paths.map((path) => `command-palette-nav-file-${path}`),
  );
}

test.for(['history', 'a new pane'])(
  'Recently opened lists pages visited through Files and %s, newest first',
  async (via) => {
    await openPaneWindow({ documents: ['spring.md', 'summer.md'], documentText });
    await openFromFiles('spring.md');
    await openFromFiles('summer.md');
    if (via === 'history') window.history.back();
    else {
      await page.getByRole('button', { name: 'spring.md', exact: true }).click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();
    }
    await expect.element(page.getByText('Read spring.md', { exact: true })).toBeVisible();
    await expectRecentlyOpened(['spring.md', 'summer.md']);
  },
);

test('Recently opened lists the page whose address opened the window', async () => {
  await openBrainWindow({
    viewport: { width: 1600, height: 900 },
    documents: ['spring.md', 'summer.md'],
    documentText,
    address: storedDocumentPath('summer.md'),
  });
  await expect.element(page.getByText('Read summer.md', { exact: true })).toBeVisible();
  await openFromFiles('spring.md');
  await expectRecentlyOpened(['spring.md', 'summer.md']);
});

test('Recently opened leaves out a page a chat led to until the person goes back to it', async () => {
  await openPaneWindow({ documents: ['spring.md', 'summer.md'], documentText });
  await openFromFiles('spring.md');
  pushPreviewHash(hashFromDocPath(storedDocumentPath('summer.md')));
  await expect.element(page.getByText('Read summer.md', { exact: true })).toBeVisible();
  await expectRecentlyOpened(['spring.md']);
  await userEvent.keyboard('{Escape}');
  await expect.element(palette).not.toBeInTheDocument();
  window.history.back();
  await expect.element(page.getByText('Read spring.md', { exact: true })).toBeVisible();
  window.history.forward();
  await expect.element(page.getByText('Read summer.md', { exact: true })).toBeVisible();
  await expectRecentlyOpened(['summer.md', 'spring.md']);
});

test('Recently opened lists a page too large to edit that was opened from Files', async () => {
  await openPaneWindow({
    documents: ['spring.md'],
    items: [documentItem('winter.md', { size: DOCUMENT_OPEN_BYTE_LIMIT + 1 })],
    documentText,
  });
  await page.getByRole('treeitem', { name: 'winter.md', exact: true }).dblClick();
  await openFromFiles('spring.md');
  await expectRecentlyOpened(['spring.md', 'winter.md']);
});

test('Recently opened follows renames in place even when the palette is open', async () => {
  const { files } = await openPaneWindow({ documents: ['spring.md', 'summer.md'], documentText });
  await openFromFiles('spring.md');
  await openFromFiles('summer.md');
  const move = new URL(
    `/v1/brains/local/documents/${files.idAt('spring.md')}/move`,
    location.origin,
  );
  const rename = (path: string) => {
    files.answer(move, { method: 'POST', body: JSON.stringify({ path }) });
    emitDocumentsChanged(['files']);
  };
  rename('autumn.md');
  await expect.poll(() => getPageListCache()?.pages.has('autumn.md')).toBe(true);
  await expectRecentlyOpened(['summer.md', 'autumn.md']);

  rename('winter.md');
  await expect.element(palette.getByTestId('command-palette-nav-file-winter.md')).toBeVisible();

  saveOmnibarRecents(
    loadOmnibarRecents().map((item) =>
      item.path === 'winter.md' ? { ...item, path: 'thaw.md' } : item,
    ),
  );
  rename('thaw.md');
  await expect.element(palette.getByTestId('command-palette-nav-file-thaw.md')).toBeVisible();
});
