import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { isBrainTreeListing } from '../brain-listing.test-helper';
import { expect, test, toggleMode } from './_helpers';

test.use({ workerServerEnv: { OK_TEST_PRODUCTION_SHELL: '1' } });

const ownedContentFolders: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentFolders.splice(0)) rmSync(path, { recursive: true, force: true });
});

function treeRow(page: Page, name: string) {
  return page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name, exact: true });
}

async function openWritten(page: Page, path: string) {
  await page.goto(`/#/${path}`);
  await expect(
    page.locator(`[data-ok-activity-host="${path}"] .ProseMirror[contenteditable="true"]`),
  ).toContainText('Written before', { timeout: 60_000 });
}

async function renameInTree(page: Page, from: string, typed: string) {
  await treeRow(page, from).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  const field = page.getByRole('textbox', { name: `Rename ${from}` });
  await field.fill(typed);
  await field.press('Enter');
}

test('renaming the open page in Files keeps the keyboard there and its text, which takes more after a click, before the file list catches up', async ({
  page,
  api,
  workerServer,
}) => {
  const folder = `rename-${randomUUID().slice(0, 8)}`;
  const file = (path: string) => join(workerServer.contentDir, folder, path);
  ownedContentFolders.push(join(workerServer.contentDir, folder));
  await api.seedDocs([
    { name: `${folder}/plan`, markdown: '# Plan\n\nWritten before.\n\n[[lagging]]\n' },
    { name: `${folder}/deep/deeper/leaf`, markdown: '# Leaf\n' },
  ]);
  await openWritten(page, `${folder}/plan.md`);
  for (const name of ['deep', 'deeper']) {
    await treeRow(page, name).focus();
    await page.keyboard.press('ArrowRight');
  }
  await expect(treeRow(page, 'leaf.md')).toBeVisible();

  let listingLags = true;
  await page.route(isBrainTreeListing, async (route) => {
    const response = await route.fetch();
    if (!listingLags) return route.fulfill({ response });
    const listing: { items: { id: string; path: string }[] } = await response.json();
    const items = listing.items.map((item) =>
      item.path === `${folder}/roadmap.md`
        ? { ...item, id: `${item.id}-lagging`, path: `${folder}/lagging.md` }
        : item,
    );
    await route.fulfill({ response, json: { ...listing, items } });
  });
  await renameInTree(page, 'plan.md', 'roadmap');

  const renamed = page.locator(
    `[data-ok-activity-host="${folder}/roadmap.md"] .ProseMirror[contenteditable="true"]`,
  );
  await expect(renamed).toBeVisible();
  await expect(treeRow(page, 'roadmap.md')).toBeFocused();
  await renamed.getByText('Written before.').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' Typed after.');
  await expect(renamed).toContainText('Typed after.');
  await expect(renamed).toContainText('Written before.');

  await expect(
    renamed.locator('[data-wiki-link]'),
    'the page has read a file list without its new name',
  ).toHaveAttribute('data-resolution-state', 'resolved');
  await expect(page).toHaveURL(new RegExp(`#/${folder}/roadmap\\.md$`));
  await expect(renamed).toBeFocused();

  listingLags = false;
  await api.createPage(`${folder}/later.md`);
  await expect(treeRow(page, 'later.md')).toBeVisible();
  await expect(treeRow(page, 'roadmap.md')).toHaveAttribute('aria-selected', 'true');
  await expect(treeRow(page, 'plan.md')).toHaveCount(0);
  await expect(treeRow(page, 'leaf.md')).toBeVisible();
  const saved = () => readFileSync(file('roadmap.md'), 'utf-8');
  await expect.poll(saved).toContain('Typed after.');
  expect(saved()).toContain('Written before.');
  expect(existsSync(file('plan.md'))).toBe(false);
  await page.unrouteAll({ behavior: 'wait' });
});

test('renaming the open page in Files keeps its caret in the Markdown editor', async ({
  page,
  api,
  workerServer,
}) => {
  const folder = `rename-source-${randomUUID().slice(0, 8)}`;
  ownedContentFolders.push(join(workerServer.contentDir, folder));
  const text = '# Plan\n\nWritten before, and after';
  await api.seedDocs([{ name: `${folder}/plan`, markdown: text }]);
  await openWritten(page, `${folder}/plan.md`);
  await toggleMode(page, 'source');
  await page.locator('.cm-content').press('ControlOrMeta+End');
  for (const _ of ', and after') await page.keyboard.press('ArrowLeft');

  await renameInTree(page, 'plan.md', 'roadmap.md');

  const renamed = page.locator(`[data-ok-activity-host="${folder}/roadmap.md"] .cm-content`);
  await expect(renamed).toBeVisible();
  await expect(treeRow(page, 'roadmap.md')).toBeFocused();
  await renamed.focus();
  await page.keyboard.type(' the rename');
  await expect
    .poll(() => readFileSync(join(workerServer.contentDir, folder, 'roadmap.md'), 'utf-8'))
    .toBe('# Plan\n\nWritten before the rename, and after');
});

test('what I type into the page while its rename is on its way is saved, also when I open another page before the answer', async ({
  page,
  api,
  workerServer,
}) => {
  const folder = `rename-left-${randomUUID().slice(0, 8)}`;
  ownedContentFolders.push(join(workerServer.contentDir, folder));
  await api.seedDocs([
    { name: `${folder}/plan`, markdown: 'Written before' },
    { name: `${folder}/other`, markdown: 'Something else' },
  ]);
  await openWritten(page, `${folder}/plan.md`);
  const answer = Promise.withResolvers<void>();
  const renamedOnServer = Promise.withResolvers<void>();
  await page.route(/\/move$/, async (route) => {
    const response = await route.fetch();
    renamedOnServer.resolve();
    await answer.promise;
    await route.fulfill({ response });
  });

  await renameInTree(page, 'plan.md', 'roadmap');
  await page.getByText('Written before', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' and after');
  await renamedOnServer.promise;
  await treeRow(page, 'other.md').click();
  await expect(
    page.locator(
      `[data-ok-activity-host="${folder}/other.md"] .ProseMirror[contenteditable="true"]`,
    ),
  ).toContainText('Something else');
  answer.resolve();

  await expect
    .poll(() => readFileSync(join(workerServer.contentDir, folder, 'roadmap.md'), 'utf-8'))
    .toMatch(/^Written before and after\n?$/);
  await page.unrouteAll({ behavior: 'wait' });
});
