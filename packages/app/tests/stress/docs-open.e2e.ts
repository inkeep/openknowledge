import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, test, waitForActiveEditor } from './_helpers';

const LOADING = '[role="status"][aria-label="Loading document"]';

function recordLoading(page: Page) {
  return page.evaluateHandle((loading) => {
    let shown = false;
    const look = () => {
      shown ||= document.querySelector(loading) !== null;
    };
    new MutationObserver(look).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
    });
    return {
      take() {
        const before = shown;
        shown = false;
        return before;
      },
    };
  }, LOADING);
}

test('opening pages keeps one connection, and a page returned to keeps its editor, undo and selection', async ({
  page,
  api,
}) => {
  const id = randomUUID().slice(0, 8);
  const first = `open-first-${id}.md`;
  const mirror = `open-mirror-${id}.md`;
  const others = [`open-second-${id}.mdx`, `open-third-${id}.md`, `open-last-${id}.md`] as const;
  const [second, third, last] = others;
  await api.seedDocs([
    {
      name: first,
      markdown:
        '# First page\n\nOpening words.\n\n<MirrorSource id="intro">\n\nMirrored words.\n\n</MirrorSource>\n',
    },
    {
      name: mirror,
      markdown: `# Mirror page\n\n<Mirror src="${first.slice(0, -3)}" anchor="intro" />\n`,
    },
    ...others.map((name) => ({ name, markdown: `# About ${name}\n` })),
  ]);
  let sockets = 0;
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname.endsWith('/collab')) sockets += 1;
  });
  const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').filter({ visible: true });
  const open = async (name: string, text: string) => {
    await row(name).click();
    await expect(editor).toContainText(text);
    await waitForActiveEditor(page, name);
  };

  await page.goto('/');
  await expect(row(first)).toBeVisible();
  const loading = await recordLoading(page);

  await open(first, 'Opening words.');
  expect(await loading.evaluate((reader) => reader.take())).toBe(true);
  await editor.getByText('Opening words.').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(' Typed words.');
  await page.keyboard.press('Shift+Home');
  await expect(editor).toContainText('Opening words. Typed words.');
  await expect
    .poll(() => page.evaluate(() => window.__activeEditor?.state.selection.empty))
    .toBe(false);
  const readPlace = () =>
    page.evaluate(() => JSON.stringify(window.__activeEditor?.state.selection));
  const held = await page.evaluateHandle(() => ({
    editor: window.__activeEditor,
    document: window.__activeProvider?.document,
  }));
  const place = await readPlace();

  await open(mirror, 'Mirror page');
  await expect(page.locator('.ok-mirror-resolved').filter({ visible: true })).toContainText(
    'Mirrored words.',
  );
  for (const name of others) await open(name, `About ${name}`);
  await expect
    .poll(() =>
      page.evaluate(
        (name) => window.__providerPool?.entries.get(name)?.provider?.isAttached,
        first,
      ),
    )
    .toBe(false);

  await loading.evaluate((reader) => reader.take());
  await open(first, 'Opening words. Typed words.');
  expect(await loading.evaluate((reader) => reader.take())).toBe(false);
  expect(
    await held.evaluate((kept) => [
      window.__activeEditor === kept.editor,
      window.__activeProvider?.document === kept.document,
    ]),
  ).toEqual([true, true]);
  expect(await readPlace()).toBe(place);
  await editor.getByText('First page').click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor).not.toContainText('Typed words.');

  for (const name of [second, mirror, third, last]) await row(name).click();
  await expect(editor).toContainText(`About ${last}`);
  await expect(page).toHaveURL(new RegExp(`#/${last}$`));
  await expect(page.locator(LOADING)).toHaveCount(0);
  expect(sockets).toBe(1);

  const markdown = page.locator('.cm-content').filter({ visible: true });
  await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
  await expect(markdown).toContainText(`# About ${last}`);
  await row(first).click();
  await expect(markdown).toContainText('# First page');
  await row(last).click();
  await expect(markdown).toContainText(`# About ${last}`);
  await page.reload();
  await expect(markdown).toContainText(`# About ${last}`);
  await expect(editor).toHaveCount(0);
});
