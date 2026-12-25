import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isBrainTreeListing } from '../brain-listing.test-helper';
import { expect, test } from './_helpers';

const FIRST_WORDS = 'Created from a missing page';
const LATER_WORDS = ' while continuing to type';

test('the first words typed into a missing page become its file, and the caret stays while the file list catches up', async ({
  page,
  api,
  workerServer,
}) => {
  const id = randomUUID().slice(0, 8);
  const listed = `first-save-listed-${id}.md`;
  await api.createPage(listed);
  await page.goto(`/#/${listed}`);
  const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
  await expect(row(listed)).toBeVisible();
  const editor = page
    .locator('.ProseMirror:not(.composer-prosemirror)')
    .filter({ visible: true })
    .first();

  for (const order of ['the list arrives before you go on', 'you go on before the list arrives']) {
    await test.step(order, async () => {
      const missing = `first-save-missing-${randomUUID().slice(0, 8)}.md`;
      const path = join(workerServer.contentDir, missing);
      const listArrives = Promise.withResolvers<void>();
      let held = 0;
      await page.route(isBrainTreeListing, async (route) => {
        const response = await route.fetch();
        if ((await response.text()).includes(missing)) {
          held += 1;
          await listArrives.promise;
        }
        await route.fulfill({ response });
      });
      try {
        await page.goto(`/#/${missing}`);
        await expect
          .poll(() => editor.evaluate((element) => getComputedStyle(element, '::before').content))
          .toContain('Start writing to create this page');
        await editor.click({ position: { x: 4, y: 4 } });
        await page.keyboard.type(FIRST_WORDS);
        await expect.poll(() => held, 'the list naming the new page is held').toBeGreaterThan(0);

        if (order === 'the list arrives before you go on') {
          listArrives.resolve();
          await expect(row(missing)).toBeVisible();
          await expect(editor).toBeFocused();
          await page.keyboard.type(LATER_WORDS);
        } else {
          await page.keyboard.type(LATER_WORDS);
          listArrives.resolve();
          await expect(row(missing)).toBeVisible();
          await expect(editor).toBeFocused();
        }

        await expect(editor).toHaveText(FIRST_WORDS + LATER_WORDS);
        await expect
          .poll(() => (existsSync(path) ? readFileSync(path, 'utf8') : null))
          .toBe(`${FIRST_WORDS}${LATER_WORDS}\n`);
      } finally {
        listArrives.resolve();
        await page.unrouteAll({ behavior: 'wait' });
        rmSync(path, { force: true });
      }
    });
  }
});
