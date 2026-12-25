import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import {
  acpCatalogBody,
  CHAT_PANE_CARD,
  EDITOR_PANE_CARD,
  expect,
  expectEditorHidden,
  headerPaneButton,
  setHeaderPane,
  test,
  waitForActiveProviderSynced,
} from './_helpers';
import { brainFileActions } from './_helpers/brain-mutation-requests.ts';
import { routeDocumentConnectionDrop } from './document-connection-drop.test-helper';

const NARROW = { width: 767, height: 800 };

const documentEditor = (page: Page) =>
  page.locator('.ProseMirror:not(.composer-prosemirror)').first();

const openAddress = (page: Page, documentPath: string) =>
  page.evaluate((hash) => {
    window.location.hash = hash;
  }, `#/${documentPath}`);

test.beforeEach(async ({ context }) => {
  await context.route('**/v1/local/agents/catalog', (route) =>
    route.fulfill({ json: acpCatalogBody([]) }),
  );
});

async function expectEditorInFront(page: Page): Promise<void> {
  await expect(headerPaneButton(page, 'editor')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator(EDITOR_PANE_CARD)).toBeVisible();
  await expect(page.locator(CHAT_PANE_CARD)).toBeHidden();
}

test('with session storage refused, a page behind Agents may be renamed unseen, while one the brain lost or cannot reach comes to the front saying so', async ({
  page,
  context,
  api,
  workerServer,
}) => {
  const id = randomUUID().slice(0, 8);
  const [kept, moved, gone, unreachable] = ['kept', 'moved', 'gone', 'unreachable'].map(
    (name) => `${name}-${id}.md`,
  );
  await api.seedDocs(
    [kept, moved, gone, unreachable].map((name) => ({ name, markdown: `# Page ${name}\n` })),
  );
  await routeDocumentConnectionDrop(context, (documentPath) => documentPath === unreachable);
  await page.addInitScript(() => {
    Object.defineProperty(window, 'sessionStorage', {
      get() {
        throw new DOMException('Storage denied', 'SecurityError');
      },
    });
  });
  await page.setViewportSize(NARROW);
  await page.goto(`/#/${kept}`);
  await waitForActiveProviderSynced(page);
  await openAddress(page, moved);
  await expect(documentEditor(page)).toContainText(`Page ${moved}`);
  await setHeaderPane(page, 'agents', true);
  await expectEditorHidden(page);

  const files = brainFileActions(workerServer.baseURL);
  const renamed = `renamed-${id}.md`;
  expect((await files.move({ kind: 'file', fromPath: moved, toPath: renamed })).status).toBe(200);
  await expect(page).toHaveURL(new RegExp(`#/${renamed}$`));
  await expectEditorHidden(page);

  await openAddress(page, kept);
  await expectEditorInFront(page);
  await expect(documentEditor(page)).toContainText(`Page ${kept}`);

  expect((await files.delete({ kind: 'file', path: gone })).status).toBe(200);
  await setHeaderPane(page, 'agents', true);
  await openAddress(page, gone);
  await expectEditorInFront(page);
  await expect(page).toHaveURL(new RegExp(`#/${kept}$`));
  await expect(documentEditor(page)).toContainText(`Page ${kept}`);

  await setHeaderPane(page, 'agents', true);
  await openAddress(page, unreachable);
  await expectEditorInFront(page);
  const recovery = page.locator('[data-slot="document-error-boundary"]');
  await expect(recovery).toContainText('Connection dropped');
  await recovery.getByRole('button', { name: 'Try again' }).click({ trial: true });
});

test('two tabs keep a pane choice of their own through a reload, their edits meet once, and Undo takes back only one’s own', async ({
  page,
  api,
}) => {
  const id = randomUUID().slice(0, 8);
  const [shared, other] = [`shared-${id}.md`, `other-${id}.md`];
  await api.seedDocs([
    { name: shared, markdown: '# Shared page\n\nShared line.' },
    { name: other, markdown: '# Other page\n' },
  ]);
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.setViewportSize(NARROW);
  await page.goto(`/#/${shared}`);
  await waitForActiveProviderSynced(page);
  await documentEditor(page).getByText('Shared line.').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' mine');
  await expect(documentEditor(page)).toContainText('Shared line. mine');
  await setHeaderPane(page, 'agents', true);
  await expectEditorHidden(page);

  const otherTab = await page.context().newPage();
  await otherTab.setViewportSize(NARROW);
  await otherTab.goto(page.url());
  await waitForActiveProviderSynced(otherTab);
  await expectEditorInFront(otherTab);
  await otherTab.getByRole('heading', { name: 'Shared page' }).click();
  await otherTab.keyboard.press('End');
  await otherTab.keyboard.type(' theirs');
  await expect(documentEditor(otherTab)).toContainText('Shared page theirs');

  await setHeaderPane(page, 'editor', true);
  await expect(documentEditor(page)).toHaveText('Shared page theirsShared line. mine');
  await documentEditor(page).getByText('Shared line.').click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(documentEditor(page)).toHaveText('Shared page theirsShared line.');
  await expect(documentEditor(otherTab)).toHaveText('Shared page theirsShared line.');

  await setHeaderPane(page, 'agents', true);
  await Promise.all([page.reload(), otherTab.reload()]);
  await waitForActiveProviderSynced(otherTab);
  await expectEditorInFront(otherTab);
  await expect(documentEditor(otherTab)).toHaveText('Shared page theirsShared line.');
  await expect(headerPaneButton(page, 'agents')).toHaveAttribute('aria-pressed', 'true');
  await expectEditorHidden(page);

  await page.goto(`${new URL(page.url()).origin}/?opened-from-a-link#/${other}`);
  await expectEditorInFront(page);
  await expect(documentEditor(page)).toContainText('Other page');
  await page.reload();
  await waitForActiveProviderSynced(page);
  await expectEditorInFront(page);
  await expect(documentEditor(page)).toContainText('Other page');
  expect(pageErrors).toEqual([]);
});
