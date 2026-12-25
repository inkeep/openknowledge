import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import {
  createPdfBuffer,
  createSizedPngBuffer,
  createWavBuffer,
  expect,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';

const ownedContentFolders: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentFolders.splice(0)) rmSync(path, { recursive: true, force: true });
});

function shownFiles(page: Page) {
  return page.evaluate((editor) => {
    const audio = document.querySelector<HTMLAudioElement>(`${editor} audio`);
    return {
      images: [
        ...document.querySelectorAll<HTMLImageElement>(`${editor} img:not(.ProseMirror-separator)`),
      ]
        .filter((image) => image.offsetParent !== null)
        .map((image) => `${image.naturalWidth}x${image.naturalHeight}`),
      audioSeconds: Math.round(audio?.duration ?? 0),
      pdfPages: document.querySelectorAll(`${editor} canvas.ok-pdf-page`).length,
    };
  }, EDITOR);
}

function sourceText(page: Page): Promise<string> {
  return page.evaluate(
    () => window.__activeProvider?.document?.getText('source')?.toString() ?? '',
  );
}

test('files replaced on disk under the same name show their new contents in the open page', async ({
  page,
  api,
  workerServer,
}) => {
  const run = randomUUID().slice(0, 8);
  const folder = `replaced-${run}`;
  const onDisk = (name: string) => join(workerServer.contentDir, folder, name);
  ownedContentFolders.push(join(workerServer.contentDir, folder));
  const body = [
    '# Replaced',
    '![photo](./photo.png)',
    `<img src="/${folder}/photo.png" alt="bare-html">`,
    '![[photo.png]]',
    `<audio src="/${folder}/tone.wav" />`,
    `<Pdf src="/${folder}/paper.pdf" />`,
    '',
  ].join('\n\n');
  await api.createPage(`${folder}/page.md`);
  await api.replaceDoc(`${folder}/page`, body);
  writeFileSync(onDisk('photo.png'), createSizedPngBuffer(64, 40));
  writeFileSync(onDisk('tone.wav'), createWavBuffer(3, run));
  writeFileSync(onDisk('paper.pdf'), createPdfBuffer(1));
  await page.goto(`/#/${folder}/page.md`);
  await waitForActiveProviderSynced(page);
  await expect
    .poll(() => shownFiles(page))
    .toEqual({ images: Array(3).fill('64x40'), audioSeconds: 3, pdfPages: 1 });
  const text = await sourceText(page);

  writeFileSync(onDisk('photo.png'), createSizedPngBuffer(32, 20));
  writeFileSync(onDisk('tone.wav'), createWavBuffer(5, run));
  writeFileSync(onDisk('paper.pdf'), createPdfBuffer(3));

  await expect
    .poll(() => shownFiles(page), 'the open page shows the files overwritten in place')
    .toEqual({ images: Array(3).fill('32x20'), audioSeconds: 5, pdfPages: 3 });

  writeFileSync(onDisk('.photo.staging'), createSizedPngBuffer(48, 30));
  renameSync(onDisk('.photo.staging'), onDisk('photo.png'));

  await expect
    .poll(
      async () => (await shownFiles(page)).images,
      'the open page shows the file renamed into place',
    )
    .toEqual(Array(3).fill('48x30'));
  expect(await sourceText(page), 'the page still links the plain paths').toBe(text);
});
