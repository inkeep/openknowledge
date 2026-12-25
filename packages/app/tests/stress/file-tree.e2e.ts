import { readdirSync } from 'node:fs';
import {
  createPngBuffer,
  dropExternalFilesOnTreeRow,
  expect,
  test,
  uniqueAssetName,
} from './_helpers';

test('Files shows the page of a linked address, takes in what an agent adds, says which dropped file is already there, and finds a page in a folder never opened', async ({
  page,
  api,
  workerServer,
}) => {
  const run = crypto.randomUUID().slice(0, 8);
  const trips = `trips-${run}`;
  const photo = createPngBuffer(run);
  const photoName = uniqueAssetName('photo.png', run);
  const copyName = uniqueAssetName('photo copy.png', run);
  await api.seedDocs([
    { name: `${trips}/2026/lisbon`, markdown: '# Lisbon\n' },
    { name: `vault-${run}/deep/buried-${run}`, markdown: '# Buried treasure\n' },
  ]);
  await api.createPage(`beside-${run}.md`);
  await api.upload(photo, {
    kind: 'new',
    name: photoName,
    placement: 'parent_dir',
    parentDocumentPath: `beside-${run}.md`,
  });
  const photosOnDisk = () =>
    readdirSync(workerServer.contentDir)
      .filter((name) => name.includes(run) && name.endsWith('.png'))
      .sort();
  const files = page.locator('[data-slot="sidebar-container"]');
  const row = (name: string) => files.getByRole('treeitem', { name, exact: true });
  const notice = (tone: 'info' | 'success' | 'error') =>
    page.locator(`[data-slot="toast-viewport"] [data-slot="notice-card"][data-type="${tone}"]`);

  await page.goto(`/#/${trips}/2026/lisbon.md`);

  await expect(row('lisbon.md')).toHaveAttribute('aria-selected', 'true');
  await expect(files.getByRole('treeitem', { selected: true })).toHaveCount(1);
  await expect(row(trips)).toHaveAttribute('aria-expanded', 'true');
  await expect(row('2026')).toHaveAttribute('aria-expanded', 'true');

  await row(trips).focus();
  await api.createPage(`added-${run}.md`);
  await expect(row(`added-${run}.md`)).toBeVisible();
  await expect(row(trips)).toBeFocused();

  expect(photosOnDisk()).toEqual([photoName]);
  await dropExternalFilesOnTreeRow(page, `beside-${run}.md`, [
    { name: photoName, type: 'image/png', bytes: photo },
  ]);
  await expect(notice('info').filter({ hasText: 'Already in this folder' })).toContainText(
    photoName,
  );
  expect(photosOnDisk()).toEqual([photoName]);
  await dropExternalFilesOnTreeRow(page, `beside-${run}.md`, [
    { name: copyName, type: 'image/png', bytes: photo },
  ]);
  await expect(notice('success').filter({ hasText: 'Uploaded one file' })).toBeVisible();
  await expect(row(copyName)).toBeVisible();
  expect(photosOnDisk()).toEqual([copyName, photoName].sort());
  await expect(notice('error')).toHaveCount(0);
  await expect(files.getByRole('alert')).toHaveCount(0);

  await expect(row(`vault-${run}`)).toHaveAttribute('aria-expanded', 'false');
  await row(trips).focus();
  await page.keyboard.type(`buried-${run}`);
  await expect(files.getByRole('textbox', { name: 'Search files' })).toHaveValue(`buried-${run}`);
  await expect(row(`buried-${run}.md`)).toBeVisible();
  await expect(row('lisbon.md')).toHaveCount(0);
  await page.keyboard.press('Enter');

  await expect(
    page.getByRole('main').getByRole('heading', { name: 'Buried treasure', exact: true }),
  ).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`#/vault-${run}/deep/buried-${run}\\.md$`));
  await expect(row('lisbon.md')).toBeVisible();
  await expect(files.getByRole('treeitem', { selected: true })).toHaveCount(1);
});
