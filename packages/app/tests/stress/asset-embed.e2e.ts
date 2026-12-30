import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import {
  createPdfBuffer,
  createSizedPngBuffer,
  expect,
  test,
  uploadStored,
  waitForActiveEditor,
  waitForActiveProviderSynced,
  waitForImageDecoded,
} from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';
const FIXTURES = join(import.meta.dirname, '_fixtures');

interface GivenFile {
  readonly name: string;
  readonly type: string;
  readonly bytes: Buffer;
}

const ownedContentFolders: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentFolders.splice(0)) rmSync(path, { recursive: true, force: true });
});

async function giveFiles(page: Page, how: 'drop' | 'paste', files: readonly GivenFile[]) {
  await page.evaluate(
    ({ how, files }) => {
      const editor = window.__activeEditor?.view.dom;
      if (!editor) throw new Error('No editor is open');
      const data = new DataTransfer();
      for (const { name, type, bytes } of files) {
        data.items.add(new File([new Uint8Array(bytes)], name, { type }));
      }
      if (how === 'paste') {
        editor.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
        );
        return;
      }
      const box = editor.getBoundingClientRect();
      const at = {
        dataTransfer: data,
        bubbles: true,
        cancelable: true,
        clientX: box.left + box.width / 2,
        clientY: box.top + box.height / 2,
      };
      editor.dispatchEvent(new DragEvent('dragover', at));
      editor.dispatchEvent(new DragEvent('drop', at));
    },
    { how, files: files.map(({ bytes, ...file }) => ({ ...file, bytes: [...bytes] })) },
  );
}

function sourceText(page: Page): Promise<string> {
  return page.evaluate(
    () => window.__activeProvider?.document?.getText('source')?.toString() ?? '',
  );
}

function storedFiles(folder: string): Record<string, string> {
  if (!existsSync(folder)) return {};
  return Object.fromEntries(
    readdirSync(folder)
      .sort()
      .map((name) => [name, readFileSync(join(folder, name)).toString('base64')]),
  );
}

test('files dropped and pasted into a page in a folder reach the disk, and load back after a reload', async ({
  page,
  api,
  workerServer,
}) => {
  const run = randomUUID().slice(0, 8);
  const folder = `drops-${run}`;
  const notes = `${folder}/notes`;
  const assets = `${notes}.assets`;
  ownedContentFolders.push(join(workerServer.contentDir, folder));
  const dialogs: string[] = [];
  page.on('dialog', async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.dismiss();
  });

  const report = { name: 'report.pdf', type: 'application/pdf', bytes: createPdfBuffer(1) };
  const shot = { name: 'shot.png', type: 'image/png', bytes: createSizedPngBuffer(64, 40) };
  const scripted = {
    name: 'scripted.svg',
    type: 'image/svg+xml',
    bytes: readFileSync(join(FIXTURES, 'real-xss.svg')),
  };
  const clip = {
    name: 'clip.mp4',
    type: 'video/mp4',
    bytes: readFileSync(join(FIXTURES, 'real-video.mp4')),
  };
  const firstIdea = { name: 'idea.md', type: 'text/markdown', bytes: Buffer.from('# First\n') };
  const secondIdea = { ...firstIdea, bytes: Buffer.from('# Second\n') };
  const pasted = { name: 'image.png', type: 'image/png', bytes: createSizedPngBuffer(48, 48) };

  await api.createPage(`${notes}.md`);
  await api.replaceDoc(notes, '# Drops\n');
  await page.goto(`/#/${notes}.md`);
  await waitForActiveProviderSynced(page);
  await waitForActiveEditor(page, notes);
  await page.locator(`${EDITOR} h1`).click();

  const disk = () => storedFiles(join(workerServer.contentDir, assets));
  const given = (...files: readonly GivenFile[]) =>
    Object.fromEntries(files.map(({ name, bytes }) => [name, bytes.toString('base64')]));

  const shotStored = uploadStored(page);
  await giveFiles(page, 'drop', [shot]);
  await shotStored;
  await giveFiles(page, 'drop', [report, scripted, clip, firstIdea]);
  const dropped = given(report, shot, scripted, clip, firstIdea);
  await expect.poll(disk).toEqual(dropped);

  await giveFiles(page, 'drop', [shot, secondIdea]);
  const droppedAgain = { ...dropped, ...given({ ...secondIdea, name: 'idea-1.md' }) };
  await expect.poll(disk).toEqual(droppedAgain);

  await giveFiles(page, 'paste', [pasted]);
  await expect.poll(() => Object.keys(disk())).toHaveLength(Object.keys(droppedAgain).length + 1);
  const pastedName = Object.keys(disk()).find((name) => !(name in droppedAgain)) ?? '';
  await expect.poll(disk).toEqual({ ...droppedAgain, ...given({ ...pasted, name: pastedName }) });

  const linkCount = async (link: string) => (await sourceText(page)).split(link).length - 1;
  for (const [link, count] of [
    [`![[${assets}/report.pdf]]`, 1],
    [`<img src="/${assets}/shot.png"`, 2],
    [`<img src="/${assets}/scripted.svg"`, 1],
    [`<video src="/${assets}/clip.mp4"`, 1],
    [`[[${assets}/idea.md]]`, 1],
    [`[[${assets}/idea-1.md]]`, 1],
    [`<img src="/${assets}/${pastedName}"`, 1],
  ] as const) {
    await expect.poll(() => linkCount(link), `links written as ${link}`).toBe(count);
  }
  const images = page.locator(`${EDITOR} img:not(.ProseMirror-separator)`);
  await expect(images).toHaveCount(4);
  await expect(page.locator('[data-prop-panel]')).toHaveCount(0);

  await page.setViewportSize({ width: 1280, height: 3000 });
  await page.reload();
  await waitForActiveProviderSynced(page);
  await expect(images).toHaveCount(4);
  for (const image of await images.all()) await waitForImageDecoded(image);
  for (const [shown, attribute, { bytes }] of [
    [page.locator(`${EDITOR} video`), 'src', clip],
    [page.locator(`${EDITOR} a.ok-file-attachment`), 'href', report],
  ] as const) {
    const address = (await shown.getAttribute(attribute)) ?? '';
    const served = await page.request.get(new URL(address, page.url()).href, {
      headers: { 'openknowledge-asset-delivery': 'bytes' },
    });
    expect(served.status(), `${address} is served`).toBe(200);
    expect((await served.body()).equals(bytes), `${address} answers the dropped bytes`).toBe(true);
  }
  await expect(page.locator(`${EDITOR} :is(script, [onload])`)).toHaveCount(0);
  expect(dialogs).toEqual([]);
});
