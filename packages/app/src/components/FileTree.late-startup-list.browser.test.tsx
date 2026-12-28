import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { docTabId, editorTabSessionItem, writeEditorTabSession } from '@/editor/editor-tabs';
import { localBrainScope, TEST_LOCAL_BRAIN_ID } from '@/editor/stored-names.test-helper';
import {
  assetItem,
  documentItem,
  filesListedAt,
  isFileListRequest,
  isWholeBrainListing,
  withAncestorFolders,
} from '@/test-utils/file-items.test-helper';
import { openBrainWindow } from './brain-window.test-helper';

const LISTED = withAncestorFolders([
  documentItem('folder/leaf.md'),
  documentItem('saved.md'),
  documentItem('start.md'),
  assetItem('photo.png', { assetClass: 'image', mediaKind: 'image', contentType: 'image/png' }),
]);

const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
const textOf = (path: string) => `The text of ${path}`;
const shownPage = (path: string) =>
  page.getByRole('textbox', { name: 'Page content', exact: true }).getByText(textOf(path));

function restoreTab(path: string): void {
  const session = editorTabSessionItem(localBrainScope());
  onTestFinished(() => {
    session?.remove();
  });
  const saved = docTabId(path);
  writeEditorTabSession(session, {
    updatedAt: null,
    focusedPaneId: 'pane-main',
    panes: [
      { id: 'pane-main', openTabs: [saved], pinnedTabIds: [], activeTabId: saved, size: 100 },
    ],
  });
}

async function openBeforeTheWholeListArrives(address: string): Promise<() => void> {
  const wholeList = Promise.withResolvers<void>();
  onTestFinished(() => wholeList.resolve());
  let asked = false;
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    brainId: TEST_LOCAL_BRAIN_ID,
    documents: ['saved.md', 'start.md'],
    documentText: textOf,
    address: storedDocumentPath(address),
    answerRequest(url) {
      if (!isFileListRequest(url)) return undefined;
      const answer = Response.json(filesListedAt(LISTED, url));
      if (!isWholeBrainListing(url)) return answer;
      asked = true;
      return wholeList.promise.then(() => answer);
    },
  });
  await expect.poll(() => asked).toBe(true);
  return () => wholeList.resolve();
}

const expectFocusOn = (rowInShadowRoot: ReturnType<typeof row>) =>
  expect.poll(() => rowInShadowRoot.element().matches(':focus')).toBe(true);

async function focusClosedFolder() {
  const folder = row('folder');
  await expect.element(folder).toHaveAttribute('aria-expanded', 'false');
  (folder.element() as HTMLElement).focus();
  await expectFocusOn(folder);
  return folder;
}

test('the saved page stays unselected and the folder keeps the arrow keys as the linked page opens', async () => {
  restoreTab('saved.md');
  const arrive = await openBeforeTheWholeListArrives('start.md');
  const folder = await focusClosedFolder();
  await expect.element(row('saved.md')).toHaveAttribute('aria-selected', 'false');
  await expect.element(page.getByRole('status', { name: 'Loading document' })).toBeVisible();
  await expect.element(shownPage('saved.md')).not.toBeInTheDocument();
  await expect.element(row('start.md')).toHaveAttribute('aria-selected', 'false');

  arrive();

  await expect.element(shownPage('start.md')).toBeVisible();
  await expect.element(row('start.md')).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(folder).toHaveAttribute('aria-expanded', 'true');
  await expectFocusOn(folder);
});

test('the folder in use keeps the arrow keys when the late file list turns the address of an image into its viewer', async () => {
  const arrive = await openBeforeTheWholeListArrives('photo.png');
  const folder = await focusClosedFolder();

  arrive();

  await expect.poll(() => window.location.hash).toBe('#/__asset__/photo.png');
  await expect.element(row('photo.png')).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(folder).toHaveAttribute('aria-expanded', 'true');
  await expectFocusOn(folder);
});
