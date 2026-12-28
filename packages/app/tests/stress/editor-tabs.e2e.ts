import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { readBrainListing } from '../brain-listing.test-helper';
import { expect, test } from './_helpers';
import { deleteBrainPath } from './_helpers/brain-mutation-requests.ts';

const BLANK_TAB = '[data-testid="editor-new-tab-placeholder-button"]';

const tabStrip = (page: Page) =>
  page.locator('[data-editor-tab-sortable]').evaluateAll(
    (tabs, blank) =>
      tabs.map((tab) => {
        const name =
          tab.querySelector(blank) === null ? tab.getAttribute('data-editor-tab-id') : 'blank';
        return tab.getAttribute('data-active-tab') === 'true' ? `> ${name}` : name;
      }),
    BLANK_TAB,
  );

const storedTabs = (page: Page) =>
  page.evaluate(() =>
    Object.entries(localStorage)
      .filter(([name]) => name.endsWith(':editor-tabs-v3'))
      .flatMap(([, saved]) => JSON.parse(saved).panes)
      .map((pane) => pane.openTabs.length),
  );

const ownedContentPaths: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { force: true });
});

test('restored tabs close when their files leave the brain or the disk, and a blank tab still returns to the one it came from', async ({
  page,
  api,
  workerServer,
}) => {
  const id = randomUUID().slice(0, 8);
  const [kept, deleted, removed] = ['kept', 'deleted', 'removed'].map((name) => `${name}-${id}.md`);
  const stored = `stored-${id}.txt`;
  await api.seedDocs([kept, deleted, removed].map((name) => ({ name, markdown: `# ${name}` })));
  ownedContentPaths.push(join(workerServer.contentDir, stored));
  writeFileSync(join(workerServer.contentDir, stored), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
  await expect
    .poll(async () =>
      (await readBrainListing(workerServer.baseURL)).items.some(({ path }) => path === stored),
    )
    .toBe(true);

  await page.goto(`/#/${kept}`);
  await expect.poll(() => tabStrip(page)).toEqual([`> ${kept}`]);
  const files = page.locator('[data-slot="sidebar-container"]');
  for (const name of [deleted, removed, stored])
    await files.getByRole('treeitem', { name, exact: true }).dblclick();
  await files.getByRole('treeitem', { name: kept, exact: true }).click();
  const storedTab = expect.stringContaining(stored);
  const restored = [`> ${kept}`, deleted, removed, storedTab];
  await expect.poll(() => tabStrip(page)).toEqual(restored);
  await page.reload();
  await expect.poll(() => tabStrip(page)).toEqual(restored);
  await files.getByRole('treeitem', { name: removed, exact: true }).click();
  await expect(page.locator('.ProseMirror', { hasText: removed })).toBeVisible();
  const newTab = page.getByRole('main').getByTestId('editor-new-tab-button');
  await newTab.click();
  await newTab.click();
  await page.locator(BLANK_TAB).first().click();
  await newTab.click();
  await expect
    .poll(() => tabStrip(page))
    .toEqual([kept, deleted, removed, storedTab, 'blank', 'blank', '> blank']);

  await deleteBrainPath(workerServer.baseURL, 'file', deleted);
  await expect
    .poll(() => tabStrip(page))
    .toEqual([kept, removed, storedTab, 'blank', 'blank', '> blank']);
  rmSync(join(workerServer.contentDir, removed));
  await expect
    .poll(() => tabStrip(page), { timeout: 15_000 })
    .toEqual([kept, storedTab, 'blank', 'blank', '> blank']);

  await page
    .locator('[data-active-tab="true"]')
    .getByTestId('editor-new-tab-placeholder-close')
    .click();
  await expect.poll(() => tabStrip(page)).toEqual([kept, storedTab, '> blank', 'blank']);
});

test('each window keeps its own tabs over a reload, and a new one begins with those of the last to close', async ({
  page,
  api,
}) => {
  const names = ['Outline.md', 'Script.md', 'Research.md', 'Budget.md'];
  await api.seedDocs(names.map((name) => ({ name, markdown: `# ${name}` })));
  await page.goto('/#/Outline.md');
  await expect.poll(() => tabStrip(page)).toEqual(['> Outline.md']);
  for (const name of names.slice(1)) {
    await page.getByRole('treeitem', { name, exact: true }).dblclick();
  }
  const original = ['Outline.md', 'Script.md', 'Research.md', '> Budget.md'];
  await expect.poll(() => tabStrip(page)).toEqual(original);
  await expect.poll(() => storedTabs(page)).toEqual([4]);

  const other = await page.context().newPage();
  await other.goto('/#/Outline.md');
  await expect.poll(() => tabStrip(other)).toEqual(['> Outline.md', ...names.slice(1)]);
  await other
    .locator('[data-editor-tab-sortable]')
    .getByRole('button', { name: 'Outline.md', exact: true })
    .click({ button: 'right' });
  await other.getByRole('menuitem', { name: 'Close others', exact: true }).click();
  await expect.poll(() => tabStrip(other)).toEqual(['> Outline.md']);

  await page.reload();
  await expect.poll(() => tabStrip(page)).toEqual(original);
  await Promise.all([page.reload(), other.reload()]);
  await expect.poll(() => tabStrip(page)).toEqual(original);
  await expect.poll(() => tabStrip(other)).toEqual(['> Outline.md']);

  await other.reload();
  await expect.poll(() => tabStrip(other)).toEqual(['> Outline.md']);
  await expect.poll(() => storedTabs(other)).toEqual([1]);
  await Promise.all([other.waitForEvent('close'), other.close({ runBeforeUnload: true })]);
  await page.goto('about:blank');
  const next = await page.context().newPage();
  await next.goto('/#/Outline.md');
  await expect.poll(() => tabStrip(next)).toEqual(['> Outline.md', ...names.slice(1)]);
});
