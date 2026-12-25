import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

const ZIP = Buffer.from([0x50, 0x4b, 0x05, 0x06, ...Array<number>(18).fill(0)]);
const EXECUTABLE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0xff, 0x00, 0x0a]);
const LATIN1 = Buffer.from('# Caf\xe9 notes\n', 'latin1');

const ownedContentFolders: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentFolders.splice(0)) rmSync(path, { recursive: true, force: true });
});

async function savedBy(page: Page, control: Locator) {
  const [download] = await Promise.all([page.waitForEvent('download'), control.click()]);
  return { name: download.suggestedFilename(), bytes: readFileSync(await download.path()) };
}

test('files the app cannot show download their own bytes under a safe name', async ({
  page,
  api,
  workerServer,
}) => {
  const folder = `unshown-${randomUUID().slice(0, 8)}`;
  ownedContentFolders.push(join(workerServer.contentDir, folder));
  await api.createPage(`${folder}/page.md`);
  await api.replaceDoc(`${folder}/page`, `# Files\n\n<File src="/${folder}/bundle.zip" />\n`);
  for (const [name, bytes] of [
    ['bundle.zip', ZIP],
    ['photo\u202Egpj.exe', EXECUTABLE],
    ['latin1.md', LATIN1],
    ['latin1.txt', LATIN1],
  ] as const) {
    const staged = join(dirname(workerServer.contentDir), `${folder}-${name}`);
    writeFileSync(staged, bytes);
    renameSync(staged, join(workerServer.contentDir, folder, name));
  }
  await page.goto(`/#/${folder}/page.md`);
  await waitForActiveProviderSynced(page);

  const card = page.locator('.ok-file-attachment', { hasText: 'bundle.zip' });
  expect(await savedBy(page, card)).toEqual({ name: 'bundle.zip', bytes: ZIP });

  const preview = (name: string) => page.getByRole('region', { name, exact: true });
  const download = (name: string) =>
    preview(name).getByRole('button', { name: 'Download', exact: true });
  for (const [shownName, name, bytes] of [
    ['photo\\u202egpj.exe', 'photogpj.exe', EXECUTABLE],
    ['latin1.md', 'latin1.md', LATIN1],
  ] as const) {
    await page.getByRole('treeitem', { name: shownName, exact: true }).click();
    expect(await savedBy(page, download(shownName))).toEqual({ name, bytes });
  }

  await page.evaluate((address) => {
    window.location.hash = address;
  }, `#/${folder}/latin1.txt`);
  await expect(preview('latin1.txt').getByTestId('not-text-note')).toContainText('latin1.txt');
  await expect(download('latin1.txt')).toBeVisible();
});
