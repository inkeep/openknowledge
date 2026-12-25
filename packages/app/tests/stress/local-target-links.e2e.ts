import { randomUUID } from 'node:crypto';
import { rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, toggleMode, waitForActiveProviderSynced } from './_helpers';

const ownedContentFolders: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentFolders.splice(0)) rmSync(path, { recursive: true, force: true });
});

test('a link to a file is shown broken or whole as the file goes and comes on disk', async ({
  page,
  api,
  workerServer,
}) => {
  const folder = `file-links-${randomUUID().slice(0, 8)}`;
  const onDisk = (name: string) => join(workerServer.contentDir, folder, name);
  ownedContentFolders.push(join(workerServer.contentDir, folder));
  await api.createPage(`${folder}/page.md`);
  await api.replaceDoc(
    `${folder}/page`,
    '# Links\n\n[notice](NOTICE)\n\n[report](report.pdf)\n\n[plan](plan.md)\n',
  );
  writeFileSync(onDisk('NOTICE'), 'A file with no extension\n');
  await page.goto(`/#/${folder}/page.md`);
  await waitForActiveProviderSynced(page);

  const link = (name: string) =>
    page.locator('.ProseMirror:not(.composer-prosemirror) [data-resolution-state]', {
      hasText: name,
    });
  const brokenInSource = page.locator('.cm-md-link-broken');
  await expect(link('notice')).toHaveAttribute('data-resolution-state', 'asset');
  await expect(link('report')).toHaveAttribute('data-resolution-state', 'unresolved');
  await expect(link('plan')).toHaveAttribute('data-resolution-state', 'unresolved');

  await page.locator('#tab-links').click();
  for (const name of [
    `File ${folder}/NOTICE, line 3. Go to reference.`,
    `Missing file ${folder}/report.pdf, line 5. Go to reference.`,
    /^Missing page: .*plan.*\. Click to create\.$/i,
  ]) {
    await expect(page.getByRole('button', { name })).toBeVisible();
  }

  writeFileSync(onDisk('report.pdf'), '%PDF-1.4\n');
  await expect(link('report')).toHaveAttribute('data-resolution-state', 'asset');
  await expect(
    page.getByRole('button', { name: `File ${folder}/report.pdf, line 5. Go to reference.` }),
  ).toBeVisible();

  await toggleMode(page, 'source');
  await expect(brokenInSource).toHaveText([/plan/]);

  unlinkSync(onDisk('report.pdf'));
  await expect(brokenInSource).toHaveText([/report/, /plan/]);
  await toggleMode(page, 'wysiwyg');
  await expect(link('report')).toHaveAttribute('data-resolution-state', 'unresolved');
});
