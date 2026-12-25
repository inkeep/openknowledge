import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SearchSuccess } from '@inkeep/openknowledge-core/schemas/api';
import type { Page } from '@playwright/test';
import {
  createPngBuffer,
  expect,
  test,
  waitForActiveProviderSynced,
  waitForImageDecoded,
} from './_helpers';

const ownedContentPaths: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function writeOwned(contentDir: string, path: string, body: Buffer): void {
  const absolute = join(contentDir, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, body);
}

async function pagesWithSource(page: Page): Promise<readonly string[]> {
  const response = await page.request.fetch('/v1/brains/local/search', {
    headers: { 'openknowledge-connection-type': 'browser' },
    method: 'QUERY',
    data: { query: 'MirrorSource', ranking: 'relevance', scopes: ['content'], limit: 100 },
  });
  if (response.status() !== 200) return [];
  const { items }: SearchSuccess = await response.json();
  return items.flatMap((item) => ('path' in item ? [item.path] : []));
}

test('a Mirror set up from its own buttons shows the live text and pictures of a page in another folder', async ({
  api,
  page,
  workerServer,
}) => {
  const folder = `mirror-${randomUUID().slice(0, 8)}`;
  const host = `${folder}-host`;
  const holders = Array.from({ length: 7 }, (_, n) => `${folder}/holder-${n + 1}.md`);
  const listed = [...holders, `${folder}/holder.mdx`, `${folder}/source.md`];
  ownedContentPaths.push(join(workerServer.contentDir, folder));
  await api.seedDocs([
    {
      name: `${folder}/source`,
      markdown: [
        `# Pictures of ${folder}`,
        '',
        '[referenced]: source.assets/referenced.png',
        '',
        '<MirrorSource name="pictures">',
        '',
        'Mirrored words',
        '',
        '![A page-relative picture](source.assets/relative.png)',
        '',
        `<img src="/${folder}/source.assets/uploaded.png" alt="An uploaded picture" />`,
        '',
        '![A referenced picture][referenced]',
        '',
        '</MirrorSource>',
        '',
      ].join('\n'),
    },
    ...[...holders, `${folder}/holder.mdx`].map((name) => ({
      name,
      markdown: '<MirrorSource name="part">\n\nA part.\n\n</MirrorSource>\n',
    })),
    { name: `${folder}/plain`, markdown: 'Nothing to mirror here.\n' },
    { name: host, markdown: '# Host\n\n<Mirror />\n' },
  ]);
  for (const picture of ['relative', 'uploaded', 'referenced']) {
    const path = `${folder}/source.assets/${picture}.png`;
    writeOwned(workerServer.contentDir, path, createPngBuffer(picture));
  }
  await expect
    .poll(() => pagesWithSource(page), { message: 'the search finds every seeded source page' })
    .toEqual(expect.arrayContaining(listed));

  await page.goto(`/#/${host}.md`);
  await waitForActiveProviderSynced(page);
  const mirror = page.locator('.ProseMirror [data-component-name="Mirror"]');
  const options = page.getByRole('option');

  await mirror.getByRole('button', { name: 'Choose a source' }).click();
  await page.getByRole('combobox', { name: 'Src' }).fill(folder);
  await expect(options).toHaveCount(listed.length);
  await expect(options.filter({ hasText: `${folder}/plain.md` })).toHaveCount(0);
  await options.filter({ hasText: `Pictures of ${folder}` }).click();
  await expect(page.getByRole('combobox', { name: 'Src' })).toHaveValue(`${folder}/source.md`);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('combobox', { name: 'Src' })).toHaveCount(0);
  await mirror.getByRole('button', { name: 'Choose a name' }).click();
  await expect(page.getByRole('combobox', { name: 'Name' })).toBeFocused();
  await page.getByRole('combobox', { name: 'Name' }).click();
  await options.filter({ hasText: 'pictures' }).click();
  await page.keyboard.press('Escape');

  await expect(mirror).toContainText('Mirrored words');
  await waitForImageDecoded(mirror.getByRole('img', { name: 'A page-relative picture' }));
  await waitForImageDecoded(mirror.getByRole('img', { name: 'A referenced picture' }));
  const uploaded = mirror.getByRole('img', { name: 'An uploaded picture' });
  await waitForImageDecoded(uploaded);

  await uploaded.click();
  const viewer = page.getByRole('dialog', { name: 'uploaded.png' });
  await expect(viewer).toBeVisible();
  await api.patchDoc(`${folder}/source`, 'Mirrored words', 'Changed words');
  await expect(mirror).toContainText('Changed words');
  await expect(viewer).toBeVisible();
});
