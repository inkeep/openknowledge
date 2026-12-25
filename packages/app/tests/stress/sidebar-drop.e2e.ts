import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  centerOf,
  createPngBuffer,
  expect,
  test,
  uploadStored,
  waitForActiveProviderSynced,
} from './_helpers';

const FOLDER_REFUSAL = "Folders can't be dropped here. Drop the files inside the folder instead.";
const UPLOAD_ATTEMPT_LINE = '{"event":"ok-upload-attempt"';

test.use({ viewport: { width: 1440, height: 900 } });

test('an image from the computer and a page from Files are saved where they were dropped, and a folder from the computer is refused', async ({
  page,
  api,
  workerServer,
}, testInfo) => {
  const id = randomUUID().slice(0, 8);
  const target = `sidebar-drop-target-${id}`;
  const dragged = `sidebar-drop-page-${id}`;
  await api.seedDocs([
    { name: `${target}.md`, markdown: `Alpha ${id}\n\nBravo ${id}\n\nCharlie ${id}\n` },
    { name: `${dragged}.md`, markdown: `# ${dragged}\n` },
  ]);
  const folder = testInfo.outputPath(`Trip ${id}`);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'inside.txt'), 'inside the folder');
  const imageName = `sidebar-drop-os-${id}.png`;
  const image = testInfo.outputPath(imageName);
  await writeFile(image, createPngBuffer(id));
  const attempts: unknown[] = [];
  page.on('console', (message) => {
    if (message.text().startsWith(UPLOAD_ATTEMPT_LINE)) attempts.push(JSON.parse(message.text()));
  });

  await page.goto(`/#/${target}.md`);
  await waitForActiveProviderSynced(page);
  const text = page.locator('.ProseMirror:not(.composer-prosemirror):visible');
  await expect(text.getByText(`Charlie ${id}`)).toBeVisible();
  const saved = () => readFile(join(workerServer.contentDir, `${target}.md`), 'utf8');
  const before = await saved();
  const gapAfter = async (name: string) => {
    const above = text.locator('p').filter({ hasText: `${name} ${id}` });
    const upper = await above.boundingBox();
    const lower = await above.locator('xpath=following-sibling::*[1]').boundingBox();
    if (!upper || !lower) throw new Error(`${name} is not laid out`);
    return { x: upper.x + 8, y: (upper.y + upper.height + lower.y) / 2 };
  };
  const line = page.locator('.prosemirror-dropcursor-block');
  const cdp = await page.context().newCDPSession(page);
  const dropFromComputer = async (files: string[]) => {
    const to = await gapAfter('Bravo');
    const data = { items: [], files, dragOperationsMask: 1 };
    await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x: to.x, y: to.y - 4, data });
    await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...to, data });
    await expect(line).toBeVisible();
    await cdp.send('Input.dispatchDragEvent', { type: 'drop', ...to, data });
  };

  await dropFromComputer([folder]);
  const refusal = page.getByRole('dialog').filter({ hasText: FOLDER_REFUSAL });
  await expect(refusal).toBeVisible();
  expect(attempts).toEqual([]);
  await expect(text.locator(':scope > *')).toHaveCount(3);
  await refusal.getByRole('button', { name: 'Close' }).click();
  await expect(refusal).toHaveCount(0);

  const stored = uploadStored(page);
  await dropFromComputer([folder, image]);
  await expect(refusal).toBeVisible();
  await stored;
  await expect(page.getByText(/Couldn't read/)).toHaveCount(0);
  expect(attempts).toEqual([
    expect.objectContaining({ entry: 'drop', documentPath: `${target}.md`, assetName: imageName }),
  ]);
  const embed = `<img src="/${target}.assets/${imageName}" />`;
  await expect.poll(saved).toBe(before.replace(`Charlie ${id}`, `${embed}\n\nCharlie ${id}`));

  const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
  await expect(row(`${target}.assets`)).toBeVisible();
  const from = await centerOf(row(`${dragged}.md`));
  const to = await gapAfter('Alpha');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.move(to.x, to.y + 1);
  await expect(line).toBeVisible();
  await page.mouse.up();
  await expect
    .poll(saved)
    .toBe(
      before
        .replace(`Bravo ${id}`, `[[${dragged}]]\n\nBravo ${id}`)
        .replace(`Charlie ${id}`, `${embed}\n\nCharlie ${id}`),
    );
  await expect(page).toHaveURL(new RegExp(`#/${target}\\.md$`));
});
