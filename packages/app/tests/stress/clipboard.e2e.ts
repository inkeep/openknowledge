import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, readSourceCaretHead, test, toggleMode } from './_helpers';

function sourceText(page: Page, documentPath: string): Promise<string> {
  return page.evaluate((name) => {
    const provider = window.__activeProvider;
    if (provider?.configuration.name !== name) throw new Error(`Expected provider for ${name}`);
    return provider.document.getText('source').toString();
  }, documentPath);
}

async function openDocument(page: Page, baseURL: string, documentPath: string): Promise<void> {
  await page.goto(`${baseURL}/#/${documentPath}`);
  await page.waitForFunction((name) => {
    const provider = window.__activeProvider;
    return provider?.configuration.name === name && provider.isSynced;
  }, documentPath);
}

const editorOf = (page: Page) => page.locator('.ProseMirror:not(.composer-prosemirror)');

async function selectPage(page: Page): Promise<void> {
  await page.bringToFront();
  await editorOf(page).click();
  await page.keyboard.press('ControlOrMeta+a');
}

test('words taken with the keys in one window paste into another as they look, or without formatting', async ({
  api,
  page,
  workerServer,
}) => {
  const from = 'clipboard-from.md';
  const to = 'clipboard-to.md';
  const source = 'Plain **bold** and [linked](https://example.com) %%private%% words.\n';
  await api.seedDocs([
    { name: from, markdown: source },
    { name: to, markdown: 'replace me\n' },
  ]);
  const savedIn = (name: string) => readFile(join(workerServer.contentDir, name), 'utf8');
  await openDocument(page, workerServer.baseURL, from);
  const other = await page.context().newPage();
  await openDocument(other, workerServer.baseURL, to);

  await selectPage(page);
  await page.keyboard.press('ControlOrMeta+c');
  await selectPage(other);
  await other.keyboard.press('ControlOrMeta+v');

  await expect(editorOf(other).locator('strong')).toHaveText('bold');
  await expect.poll(() => savedIn(to)).toBe(source);

  await other.context().grantPermissions(['clipboard-read'], { origin: workerServer.baseURL });
  const publicFormats = await other.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    if (!item) throw new Error('The clipboard is empty');
    const read = async (type: string) => (await item.getType(type)).text();
    return { text: await read('text/plain'), html: await read('text/html') };
  });
  expect(publicFormats.text).toBe('Plain **bold** and [linked](https://example.com)  words.\n');
  expect(publicFormats.html).toMatch(/<strong[^>]*style="[^"]*font-weight[^>]*>bold/);
  expect(publicFormats.html).not.toContain('private');

  await selectPage(other);
  await other.keyboard.press('ControlOrMeta+Shift+v');

  await expect(editorOf(other).locator('strong, a, [data-link]')).toHaveCount(0);
  await expect.poll(() => savedIn(to)).toBe('Plain bold and linked  words.\n');

  await selectPage(page);
  await page.keyboard.press('ControlOrMeta+x');
  await expect(editorOf(page)).toHaveText('');
  await expect.poll(async () => (await savedIn(from)).trim()).toBe('');
  await selectPage(other);
  await other.keyboard.press('ControlOrMeta+v');
  await expect.poll(() => savedIn(to)).toBe(source);
});

test('a paste that takes the page past the editing limit reaches the file whole', async ({
  api,
  page,
  workerServer,
}) => {
  const documentPath = 'clipboard-past-the-limit.md';
  await api.seedDocs([{ name: documentPath, markdown: 'Before.\n' }]);
  await openDocument(page, workerServer.baseURL, documentPath);
  await toggleMode(page, 'source');
  const markdown = page.getByRole('textbox', { name: 'Markdown source' });
  await markdown.click();
  await page.keyboard.press('ControlOrMeta+End');
  const lines = Array.from({ length: 22_000 }, (_, index) => `Line ${index} of a long page.`);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: workerServer.baseURL,
  });
  await page.evaluate(
    (html) =>
      navigator.clipboard.write([
        new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }) }),
      ]),
    lines.map((line) => `<p>${line}</p>`).join(''),
  );
  await page.keyboard.press('ControlOrMeta+v');
  await expect(page.getByTestId('read-only-edit-limit-note').filter({ visible: true })).toBeVisible(
    { timeout: 60_000 },
  );
  const file = join(workerServer.contentDir, documentPath);
  const pasted = `Before.\n${lines.join('\n\n')}\n`;
  await expect
    .poll(async () => (await readFile(file, 'utf8')) === pasted, {
      message: 'the whole paste is in the file',
    })
    .toBe(true);
});

test('a large paste into Markdown keeps the line endings around it, for the next person and in the file', async ({
  api,
  browser,
  page,
  workerServer,
}) => {
  const documentPath = 'clipboard-large.md';
  const before = 'p\r\na\r';
  const after = '\nb\r\n';
  const initial = `${before}Q${after}`;
  const pasteEnd = 'ENDPASTE';
  const body = `${'lorem ipsum dolor sit amet '.repeat(19_050)}${pasteEnd}`;
  const path = join(workerServer.contentDir, documentPath);
  await api.seedDocs([{ name: documentPath, markdown: initial }]);
  await expect.poll(() => readFile(path, 'utf8')).toBe(initial);
  const peer = await browser.newPage();
  await openDocument(peer, workerServer.baseURL, documentPath);
  await openDocument(page, workerServer.baseURL, documentPath);
  await toggleMode(page, 'source');
  const markdown = page.getByRole('textbox', { name: 'Markdown source' });
  await markdown.locator('.cm-line').filter({ hasText: /^Q$/ }).click();
  await expect(markdown).toBeFocused();
  await page.keyboard.press('Home');
  expect(await readSourceCaretHead(page)).toBe(before.replaceAll('\r\n', '\n').length);
  await page.keyboard.press('Shift+End');
  expect(await markdown.evaluate((field) => field.ownerDocument.getSelection()?.toString())).toBe(
    'Q',
  );

  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: workerServer.baseURL,
  });
  await page.evaluate(
    (html) =>
      navigator.clipboard.write([
        new ClipboardItem({
          'text/html': new Blob([html], { type: 'text/html' }),
          'text/plain': new Blob(['without its form'], { type: 'text/plain' }),
        }),
      ]),
    `<p>start</p><p>${body}</p>`,
  );
  await page.keyboard.press('ControlOrMeta+v');

  await expect.poll(() => sourceText(page, documentPath)).toContain(`${pasteEnd}\n`);
  const written = await sourceText(page, documentPath);
  expect(written === `${before}start\n\n${body}\n${after}`, 'the paste as it was written').toBe(
    true,
  );
  await expect
    .poll(async () => (await sourceText(peer, documentPath)) === written, {
      message: 'the page of the next person',
    })
    .toBe(true);
  await expect
    .poll(async () => (await readFile(path, 'utf8')) === written, { message: 'the saved file' })
    .toBe(true);
  await peer.close();
});
