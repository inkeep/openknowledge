import { randomUUID } from 'node:crypto';
import type { APIResponse, Locator, Page } from '@playwright/test';
import { expect, test } from './_helpers';
import { browserTabSessionStorageKey, savedPane } from './_helpers/tab-session-storage-key.ts';

test.use({ locale: 'en-US' });

function mdxDraft() {
  const id = randomUUID().slice(0, 8);
  const name = `draft-${id}`;
  return {
    name,
    file: `${name}.mdx`,
    body: `Draft body ${id} lives in an mdx page.`,
    markdown: `# Draft ${id}\n\nDraft body ${id} lives in an mdx page.\n`,
  };
}

function editorShowing(page: Page, text: string): Locator {
  return page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: text });
}

function palette(page: Page): Locator {
  return page.getByRole('dialog', { name: 'Workspace Command Palette' });
}

async function openPalette(page: Page): Promise<void> {
  await page
    .getByRole('banner')
    .getByRole('button', { name: /^Search(\s|$)/ })
    .click();
  await expect(palette(page).getByRole('combobox')).toBeFocused();
}

async function searchItemsOnceBuilt(response: APIResponse) {
  if (response.status() === 503) {
    const { data } = (await response.json()) as { data?: { reason?: string } };
    if (data?.reason === 'index_building') return undefined;
  }
  expect(response.status()).toBe(200);
  return ((await response.json()) as { items: Array<{ kind: string; path?: string }> }).items;
}

async function openFromPaletteSearch(
  page: Page,
  draft: ReturnType<typeof mdxDraft>,
  linkingPage: string,
) {
  await expect
    .poll(
      async () => {
        const response = await page.request.fetch('/v1/brains/local/search', {
          method: 'QUERY',
          headers: { 'openknowledge-connection-type': 'browser' },
          data: { query: draft.name },
        });
        const items = await searchItemsOnceBuilt(response);
        return items?.some((hit) => hit.kind === 'document' && hit.path === draft.file);
      },
      { message: `The search service should list ${draft.file} before the palette searches` },
    )
    .toBe(true);

  await openPalette(page);
  const input = palette(page).getByRole('combobox');
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.ok() &&
        new URL(response.url()).pathname.endsWith('/search') &&
        response.request().method() === 'QUERY' &&
        response.request().postDataJSON()?.query === draft.name,
    ),
    input.fill(draft.name),
  ]);
  const result = palette(page)
    .getByRole('group', { name: 'Search' })
    .getByRole('option')
    .filter({ hasText: draft.name, hasNotText: linkingPage });
  await expect(result).toHaveCount(1);
  await result.click();
  await expect(palette(page)).toBeHidden();
}

async function expectDraftOpen(page: Page, draft: ReturnType<typeof mdxDraft>) {
  await expect(page).toHaveURL(new RegExp(`#/${draft.file.replace('.', '\\.')}$`));
  await expect(editorShowing(page, draft.body)).toBeVisible();
}

test('an .mdx page opens under its full name from a search, the Recent list, a wiki link and a tab kept over a reload', async ({
  page,
  api,
  workerServer,
}) => {
  const draft = mdxDraft();
  const home = `linking-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([
    { name: draft.file, markdown: draft.markdown },
    { name: home, markdown: `# Home\n\nSee [[${draft.name}]] for details.\n` },
  ]);
  const draftTab = page.getByRole('main').getByRole('button', { name: draft.file, exact: true });
  const backHome = async () => {
    await page
      .locator('[data-slot="sidebar-container"]')
      .getByRole('treeitem', { name: `${home}.md`, exact: true })
      .click();
    await expect(editorShowing(page, 'See')).toBeVisible();
  };
  await page.goto(`/#/${home}.md`);
  await expect(editorShowing(page, 'See')).toBeVisible();

  await openFromPaletteSearch(page, draft, home);
  await expectDraftOpen(page, draft);

  await backHome();
  await openPalette(page);
  await expect(palette(page).getByRole('combobox')).toHaveValue('');
  await palette(page)
    .getByRole('group', { name: 'Recently opened' })
    .getByRole('option')
    .filter({ hasText: draft.name })
    .click();
  await expectDraftOpen(page, draft);

  await backHome();
  await editorShowing(page, 'See').locator('[data-wiki-link]').click();
  await expectDraftOpen(page, draft);

  await page.getByRole('main').getByTestId('editor-new-tab-button').click();
  await backHome();
  const storageKey = await browserTabSessionStorageKey(workerServer.baseURL);
  await expect
    .poll(() => page.evaluate(savedPane, storageKey))
    .toMatchObject({
      openTabs: expect.arrayContaining([draft.file, `${home}.md`]),
      activeTabId: `${home}.md`,
    });
  await page.reload();
  await expect(editorShowing(page, 'See')).toBeVisible();
  await draftTab.click();
  await expectDraftOpen(page, draft);

  await page.goto('about:blank');
  await page.goto(`/#/${draft.file}`);
  await expectDraftOpen(page, draft);
  await expect(draftTab).toBeVisible();
});
