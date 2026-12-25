import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import {
  createPdfBuffer,
  createSizedPngBuffer,
  expect,
  isBrainMutationResponse,
  routeBrainMutation,
  test,
  waitForActiveProviderSynced,
  waitForImageDecoded,
} from './_helpers';

const ownedContentFolders: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentFolders.splice(0)) rmSync(path, { recursive: true, force: true });
});

function treeItem(page: Page, path: string) {
  return page.locator(
    `[data-slot="sidebar-container"] [role="treeitem"][data-item-path="${path}"]`,
  );
}

async function renameInTree(page: Page, path: string, name: string) {
  await treeItem(page, path).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  const field = page.getByRole('textbox', { name: /^Rename / });
  await field.fill(name);
  await field.press('Enter');
}

function card(page: Page) {
  return page.locator('.ProseMirror:visible a.ok-file-attachment');
}

async function expectEmbeds(page: Page, folder: string, image: string, file: string) {
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror):visible');
  await expect(editor).toContainText('Files stay with the page');
  const images = editor.locator('img:not(.ProseMirror-separator)');
  await expect(images).toHaveCount(2);
  for (const shown of await images.all()) {
    await expect(shown).toHaveAttribute('src', new RegExp(`/${folder}/${image}\\?`));
    await waitForImageDecoded(shown);
  }
  await expect(card(page)).toHaveAttribute('href', new RegExp(`/${folder}/${file}\\?`));
  const served = await page.request.get(
    new URL((await card(page).getAttribute('href')) ?? '', page.url()).href,
    { headers: { 'openknowledge-asset-delivery': 'bytes' } },
  );
  expect((await served.body()).equals(createPdfBuffer(1)), 'the file card links the file').toBe(
    true,
  );
}

test('an open page keeps its images and files while they and its own folder are renamed and moved', async ({
  page,
  api,
  workerServer,
}) => {
  const root = `moves-${randomUUID().slice(0, 8)}`;
  ownedContentFolders.push(join(workerServer.contentDir, root));
  await api.seedDocs([
    {
      name: `${root}/notes/page`,
      markdown: [
        '# Files stay with the page',
        '![[pic.png|Bare image]]',
        `![[${root}/assets/pic.png|Image by path]]`,
        `![[${root}/assets/spec.pdf]]`,
        '',
      ].join('\n\n'),
    },
    { name: `${root}/archive/readme`, markdown: '# Archive\n' },
    { name: `${root}/assets/readme`, markdown: '# Assets\n' },
  ]);
  for (const [name, bytes] of [
    ['pic.png', createSizedPngBuffer(160, 80)],
    ['spec.pdf', createPdfBuffer(1)],
  ] as const) {
    await api.upload(bytes, {
      kind: 'new',
      name,
      placement: 'parent_dir',
      parentDocumentPath: `${root}/assets/readme.md`,
    });
  }
  await page.goto(`/#/${root}/notes/page.md`);
  await waitForActiveProviderSynced(page);
  await expectEmbeds(page, `${root}/assets`, 'pic.png', 'spec.pdf');
  await treeItem(page, `${root}/assets/`).press('ArrowRight');

  const pageTab = (path: string) => page.getByRole('button', { name: path, exact: true });
  await renameInTree(page, `${root}/assets/pic.png`, 'final.png');
  await expect(page).toHaveURL(/final\.png$/);
  await pageTab(`${root}/notes/page.md`).click();
  await expectEmbeds(page, `${root}/assets`, 'final.png', 'spec.pdf');

  const reply = Promise.withResolvers<void>();
  await routeBrainMutation(
    page,
    'rename-path',
    async (route) => {
      const response = await route.fetch();
      await reply.promise;
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await renameInTree(page, `${root}/assets/spec.pdf`, 'final.pdf');
  await pageTab(`${root}/notes/page.md`).click();
  await expect(card(page)).toHaveAttribute('href', /final\.pdf/);
  const replied = page.waitForResponse(isBrainMutationResponse('rename-path'));
  reply.resolve();
  await replied;
  await expect(page.locator('file-tree-container')).toHaveAttribute('data-state', 'idle');
  await expect(page, 'the finished rename leaves the chosen tab open').toHaveURL(
    new RegExp(`#/${root}/notes/page\\.md$`),
  );
  await expectEmbeds(page, `${root}/assets`, 'final.png', 'final.pdf');

  await treeItem(page, `${root}/assets/`).dragTo(treeItem(page, `${root}/archive/`));
  await expectEmbeds(page, `${root}/archive/assets`, 'final.png', 'final.pdf');

  await treeItem(page, `${root}/notes/`).dragTo(treeItem(page, `${root}/archive/`));
  await expect(page).toHaveURL(new RegExp(`#/${root}/archive/notes/page\\.md$`));
  await renameInTree(page, `${root}/archive/notes/`, 'renamed');
  await pageTab(`${root}/archive/renamed/page.md`).click();
  await expectEmbeds(page, `${root}/archive/assets`, 'final.png', 'final.pdf');

  await expect(
    page
      .locator('[data-slot="toast-viewport"] [data-slot="notice-card"]')
      .filter({ hasText: /unsent edits|Couldn't save/i }),
    'no notice of kept or lost edits while it moves',
  ).toHaveCount(0);

  await page.reload();
  await waitForActiveProviderSynced(page);
  await expectEmbeds(page, `${root}/archive/assets`, 'final.png', 'final.pdf');
  await expect(page.locator('[data-slot="toast-viewport"] [data-slot="notice-card"]')).toHaveCount(
    0,
  );
});
