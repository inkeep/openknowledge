import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from './_helpers';

test('an item dragged to another place in its list is there on a second page and in the file', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `list-drag-${randomUUID()}`;
  await api.createPage(`${documentPath}.md`);
  await api.replaceDoc(documentPath, '1. Alpha\n2. Beta\n3. Gamma\n');
  const other = await page.context().newPage();
  const itemsOn = (shown: typeof page) =>
    shown.locator('.ProseMirror:not(.composer-prosemirror) > ol > li');
  for (const shown of [other, page]) {
    await shown.goto(`/#/${documentPath}.md`);
    await expect(itemsOn(shown)).toHaveText(['Alpha', 'Beta', 'Gamma']);
  }
  await page.bringToFront();

  const items = itemsOn(page);
  await items.nth(2).hover();
  const handle = await page.getByRole('button', { name: 'Select list item' }).boundingBox();
  const target = await items.nth(1).boundingBox();
  if (!handle || !target) throw new Error('the handle and the target must be on screen');
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + 12, target.y + 1, { steps: 20 });
  await page.mouse.up();

  await expect(items).toHaveText(['Alpha', 'Gamma', 'Beta']);
  await expect(itemsOn(other)).toHaveText(['Alpha', 'Gamma', 'Beta']);
  await expect
    .poll(() => readFile(join(workerServer.contentDir, `${documentPath}.md`), 'utf8'))
    .toBe('1. Alpha\n2. Gamma\n3. Beta\n');
});
