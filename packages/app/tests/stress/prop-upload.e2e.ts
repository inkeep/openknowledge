import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assetSrcPattern,
  createPngBuffer,
  expect,
  openPropPanel,
  test,
  waitForActiveProviderSynced,
  waitForImageDecoded,
} from './_helpers';

const ownedContentPaths: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

test('images uploaded in Properties, and one copied into the folder later, show on a page in a folder', async ({
  page,
  api,
  workerServer,
}) => {
  const folder = `prop-upload-${randomUUID().slice(0, 8)}`;
  const inFolder = (path: string) => join(workerServer.contentDir, folder, path);
  ownedContentPaths.push(inFolder(''));
  await api.seedDocs([
    {
      name: `${folder}/page`,
      markdown: '<img src="first.png" alt="Uploaded" />\n\n![Copied](copied.png)\n',
    },
  ]);
  await page.goto(`/#/${folder}/page.md`);
  await waitForActiveProviderSynced(page);
  const shown = (name: string) => page.getByRole('img', { name, exact: true });
  await expect(shown('Image not found: Uploaded')).toBeVisible();
  await expect(shown('Image not found: Copied')).toBeVisible();

  const panel = await openPropPanel(page);
  for (const name of ['first.png', 'second.png']) {
    await panel
      .locator('[data-prop-upload-input]')
      .first()
      .setInputFiles({
        name,
        mimeType: 'image/png',
        buffer: createPngBuffer(name),
      });
    await expect(shown('Uploaded')).toHaveAttribute(
      'src',
      assetSrcPattern(`/${folder}/page.assets/${name}`),
    );
    await waitForImageDecoded(shown('Uploaded'));
  }

  writeFileSync(inFolder('copied.png'), createPngBuffer('copied'));
  await waitForImageDecoded(shown('Copied'));
});
