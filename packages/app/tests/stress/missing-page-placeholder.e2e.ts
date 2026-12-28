import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './_helpers';

test('an address with no page offers to create it, leaves nothing behind when left, and creates it on typing', async ({
  page,
  api,
  workerServer,
}) => {
  const id = randomUUID().slice(0, 8);
  const opened = `missing-opened-${id}.md`;
  const linked = `missing-linked-${id}.md`;
  const missing = `missing-page-${id}.md`;
  const onDisk = join(workerServer.contentDir, missing);
  await api.seedDocs([
    { name: opened, markdown: `# Opened page\n\n[Page not written yet](${missing})\n` },
    { name: linked, markdown: '# Linked page\n' },
  ]);
  const tab = (path: string) => page.locator(`[data-editor-tab-id="${path}"]`);
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').filter({ visible: true });
  const prompt = () =>
    expect
      .poll(() =>
        editor.evaluateAll((shown) =>
          shown.map((element) => [
            element.textContent,
            getComputedStyle(element, '::before').content,
          ]),
        ),
      )
      .toEqual([['', '"Start writing to create this page"']]);

  await page.goto(`/#/${opened}`);
  await expect(editor).toContainText('Opened page');
  await page.evaluate((path) => {
    window.location.hash = `#/${path}`;
  }, missing);
  await prompt();
  await expect(tab(missing)).toHaveAttribute('data-active-tab', 'true');

  await page.goto('about:blank');
  await page.goto(`/#/${linked}`);
  await expect(editor).toContainText('Linked page');
  await expect(tab(opened)).toHaveCount(1);
  await expect(tab(missing)).toHaveCount(0);
  await expect(tab(linked)).toHaveAttribute('data-active-tab', 'true');

  await page.goto('about:blank');
  await page.goto(`/#/${missing}`);
  await prompt();
  expect(existsSync(onDisk)).toBe(false);

  try {
    await editor.click({ position: { x: 4, y: 4 } });
    await page.keyboard.insertText('First words');
    await expect(editor).toContainText('First words');
    await expect
      .poll(() => editor.evaluate((shown) => getComputedStyle(shown, '::before').content))
      .toBe('none');
    await expect
      .poll(() => (existsSync(onDisk) ? readFileSync(onDisk, 'utf-8') : ''))
      .toContain('First words');
    await expect(editor).toBeFocused();
    await page.keyboard.press('Enter');
    const line = editor.locator('p').last();
    await expect(line).toHaveText('');
    await expect
      .poll(() => line.evaluate((element) => getComputedStyle(element, '::before').content))
      .toContain("Type '/' for commands");
    await page.keyboard.insertText('Next line');
    await expect
      .poll(() => (existsSync(onDisk) ? readFileSync(onDisk, 'utf-8') : ''))
      .toContain('Next line');
  } finally {
    rmSync(onDisk, { force: true });
  }
});

test('when someone creates the empty page I am looking at, the writing hint changes in place', async ({
  page,
  api,
}) => {
  const path = `new-arrival-${randomUUID()}.md`;
  await page.goto(`/#/${path}`);
  const editor = page.getByRole('textbox', { name: 'Page content', exact: true });
  const hint = () =>
    editor.evaluate(
      (element) => getComputedStyle(element.firstElementChild ?? element, '::before').content,
    );
  await expect.poll(hint).toContain('Start writing to create this page');

  await api.createPage(path);
  await expect(page.getByRole('treeitem', { name: path, exact: true })).toBeVisible();
  await expect.poll(hint).toContain("Type '/' for commands");
});
