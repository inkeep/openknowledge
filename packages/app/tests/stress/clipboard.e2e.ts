import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import type { PageListCacheSnapshot } from '../../src/editor/page-list-cache';
import { expect, readSourceCaretHead, test, toggleMode, waitForActiveEditor } from './_helpers';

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

async function clipboardFormats(page: Page) {
  return page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    if (!item) throw new Error('The clipboard is empty');
    const read = async (type: string) => (await item.getType(type)).text();
    return { text: await read('text/plain'), html: await read('text/html') };
  });
}

async function openFromSearch(page: Page, target: string) {
  await page.keyboard.press('ControlOrMeta+k');
  await page
    .getByRole('dialog', { name: 'Workspace Command Palette' })
    .getByRole('combobox')
    .fill(target);
  await expect(page.getByTestId(`command-palette-nav-file-${target}`)).toBeVisible();
  await page.keyboard.press('Enter');
}

async function readFromSearch(page: Page, target: string) {
  await openFromSearch(page, target);
  const reader = page.getByRole('region', { name: target });
  await expect(reader).toBeFocused();
  return reader;
}

for (const mode of ['Page content', 'Markdown source']) {
  test(`Select All while reading copies only the page and keeps typing out of ${mode}`, async ({
    api,
    page,
    workerServer,
  }) => {
    const home = `start-${mode}.md`;
    const target = `produce-${mode}.md`;
    const crates = Array.from({ length: 400 }, (_, index) => `Crate ${index} is packed.`);
    const markdown = `# Harvest notes\n\nPick **ripe** apples first.\n\n${crates.join('\n\n')}\n`;
    await api.seedDocs([
      { name: home, markdown: 'Seasonal produce' },
      { name: target, markdown },
    ]);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: workerServer.baseURL,
    });
    await openDocument(page, workerServer.baseURL, home);
    if (mode === 'Markdown source') await toggleMode(page, 'source');
    const editor = page.getByRole('textbox', { name: mode });
    await editor.getByText('Seasonal produce').click();
    await page.evaluate(() => navigator.clipboard.writeText('before copy'));
    const reader = await readFromSearch(page, target);
    await expect(editor).toContainText('apples first');
    await page.keyboard.press('ControlOrMeta+a');
    const marked = await page.evaluate(() => document.getSelection()?.toString().trim());
    if (mode === 'Markdown source') {
      expect(marked).toMatch(/^# Harvest notes\n\nPick \*\*ripe\*\* apples first\.\n\nCrate 0 /);
      expect(marked).not.toContain(crates.at(-1));
      expect(markdown).toContain(marked);
    } else {
      expect(marked).toBe(`Harvest notes\n${['Pick ripe apples first.', ...crates].join('\n\n')}`);
    }
    await page.keyboard.press('ControlOrMeta+c');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(markdown);
    await page.keyboard.type('z');
    await expect(reader).toBeFocused();
    await expect(editor).toContainText('apples first');
  });
}

test('Select All after opening a text file from search copies only the file', async ({
  api,
  page,
  workerServer,
}) => {
  const target = 'stock.json';
  const text = JSON.stringify({ apples: 12, pears: 7 }, null, 2);
  await api.seedDocs([
    { name: 'market.md', markdown: 'Market day' },
    { name: target, markdown: text },
  ]);
  await page.context().grantPermissions(['clipboard-read'], { origin: workerServer.baseURL });
  await openDocument(page, workerServer.baseURL, 'market.md');
  await editorOf(page).getByText('Market day').click();
  await openFromSearch(page, target);
  const reader = page.getByRole('region', { name: target, exact: true }).locator('.cm-scroller');
  await expect(reader).toBeFocused();
  await page.keyboard.press('ControlOrMeta+a');
  const marked = await page.evaluate(() => document.getSelection()?.toString());
  await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.press('ControlOrMeta+c');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
  expect(marked).toBe(`\n${text}\n`);
  await page.keyboard.type('z');
  await expect(reader).toBeFocused();
  expect(await sourceText(page, target)).toBe(text);
});

test('Select All after switching back from Markdown copies the formatted page without editing it', async ({
  api,
  page,
  workerServer,
}) => {
  const target = 'stalls.md';
  const markdown = 'Visit **Oak** and [Pine](https://example.com) %%draft%% today.\n';
  await api.seedDocs([{ name: target, markdown }]);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: workerServer.baseURL,
  });
  await openDocument(page, workerServer.baseURL, target);
  const visual = page.getByRole('textbox', { name: 'Page content' });
  await visual.getByText('Visit').click();
  await page.keyboard.press('ControlOrMeta+Alt+m');
  await page.getByRole('textbox', { name: 'Markdown source' }).getByText('Visit').click();
  await page.keyboard.press('ControlOrMeta+Alt+m');
  await expect(visual).toBeVisible();
  await expect(page.locator('body')).toBeFocused();

  const copy = async (adjustment?: string) => {
    await page.evaluate(() => navigator.clipboard.writeText('before copy'));
    await page.keyboard.press('ControlOrMeta+a');
    if (adjustment) await page.keyboard.press(adjustment);
    await page.keyboard.press('ControlOrMeta+c');
    const { text, html } = await clipboardFormats(page);
    return { text, html: html.replace(/ data-ok-copy="[^"]+"/, '') };
  };
  const reading = await copy();
  expect(await copy('Shift+ArrowLeft')).toEqual(reading);
  await page.keyboard.type('z');
  await expect(page.locator('body')).toBeFocused();
  expect(await sourceText(page, target)).toBe(markdown);
  await visual.getByText('Visit').click();
  const editing = await copy();
  expect(editing.text).toBe('Visit **Oak** and [Pine](https://example.com)  today.\n');
  expect(reading).toEqual(editing);
});

test('Select All after returning from chat in a narrow window copies only the page', async ({
  api,
  page,
  workerServer,
}) => {
  const target = 'grove.md';
  const markdown = 'Six **trees** in the grove.\n';
  await api.seedDocs([{ name: target, markdown }]);
  await page.setViewportSize({ width: 720, height: 790 });
  await page.context().grantPermissions(['clipboard-read'], { origin: workerServer.baseURL });
  await openDocument(page, workerServer.baseURL, target);
  const visual = editorOf(page).getByText('Six');
  await visual.click();
  await page.getByTestId('header-pane-button-agents').click();
  await expect(visual).toBeHidden();
  await page.getByTestId('header-pane-button-editor').click();
  await expect(visual).toBeVisible();
  await expect(page.locator('[data-editor-region]')).toBeFocused();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+c');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(markdown);
});

for (const [kind, target] of [
  ['page over the editing limit', 'ledger.md'],
  ['file of an unknown kind', 'ledger.dat'],
] as const) {
  test(`Select All on a read-only ${kind} copies past the visible lines`, async ({
    page,
    workerServer,
  }) => {
    const path = join(workerServer.contentDir, target);
    const text = `# Ledger\n\n${'One crate of apples.\n'.repeat(30_000)}End of ledger.\n`;
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin: workerServer.baseURL,
    });
    await writeFile(path, text);
    const copiesAll = async () => {
      await page.evaluate(() => navigator.clipboard.writeText('before copy'));
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.press('ControlOrMeta+c');
      return (await page.evaluate(() => navigator.clipboard.readText())) === text;
    };
    try {
      await page.goto(`${workerServer.baseURL}/#/${target}`);
      const viewer = page.locator('[data-text-viewer]');
      await expect(viewer.getByRole('textbox', { name: target })).toContainText('Ledger');
      await expect(page.locator('body')).toBeFocused();
      expect(await copiesAll()).toBe(true);
      await viewer.locator('.cm-lineNumbers').getByText('3', { exact: true }).click();
      await expect(viewer.locator('.cm-scroller')).toBeFocused();
      expect(await copiesAll()).toBe(true);
    } finally {
      await page.close();
      await rm(path);
    }
  });
}

test('Select All with a version from the Timeline open does not take the page under it', async ({
  api,
  page,
  workerServer,
}) => {
  const target = 'recipe.md';
  const code = '```js\nconst weight = 3;\n```';
  await api.seedDocs([{ name: target, markdown: `Two **pears**.\n\n${code}\n` }]);
  await page.context().grantPermissions(['clipboard-read'], { origin: workerServer.baseURL });
  await openDocument(page, workerServer.baseURL, target);
  await page.getByRole('tab', { name: 'Timeline' }).click();
  const entry = page.getByTestId('timeline-entry-open').first();
  await entry.click();
  const version = page.getByTestId('timeline-diff-pane');
  await expect(version.getByText('pears', { exact: true })).toBeVisible();
  const copyAll = async () => {
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+c');
  };
  const copiedSource = async () => {
    await copyAll();
    return page.evaluate(async () => {
      const [item] = await navigator.clipboard.read();
      return { types: item?.types, text: (await navigator.clipboard.readText()).trim() };
    });
  };

  await expect(page.locator('[data-timeline-entry-version][aria-pressed="true"]')).toBeFocused();
  await copyAll();
  const formatted = await clipboardFormats(page);
  expect(
    await version.evaluate((pane) => document.getSelection()?.getRangeAt(0).intersectsNode(pane)),
  ).toBe(true);
  expect(formatted.text.trim()).toMatch(/^Two pears\.\s+const weight = 3;$/);
  expect(formatted.html).toContain('pears');
  expect(formatted.html).not.toContain('JavaScript');

  await api.replaceDoc(target, 'Three plums.\n');
  await expect(
    page.getByRole('textbox', { name: 'Page content', includeHidden: true }),
  ).toContainText('Three plums.');
  await version.getByTestId('timeline-diff-render-source').click();
  await version.getByText('Two **pears**.').click();
  expect(await copiedSource()).toEqual({
    types: ['text/plain'],
    text: `Two **pears**.\n\n${code}`,
  });

  await version.getByTestId('timeline-diff-compare-current').click();
  await expect(version.getByText('Three plums.')).toBeVisible();
  expect((await copiedSource()).text).toMatch(
    /^Three plums\.\s+Two \*\*pears\*\*\.\s+```js\s+const weight = 3;\s+```$/,
  );
});

test('dragging and Select All in a Timeline comparison copy only the shown version', async ({
  api,
  page,
  workerServer,
}) => {
  const target = 'invoice.md';
  const shown = 'Do send the invoice.';
  const deadline = 'Pay by Friday.';
  await api.seedDocs([{ name: target, markdown: `${shown}\n\n${deadline}\n` }]);
  await page
    .context()
    .grantPermissions(['clipboard-read', 'clipboard-write'], { origin: workerServer.baseURL });
  await openDocument(page, workerServer.baseURL, target);
  await page.getByRole('tab', { name: 'Timeline' }).click();
  await page.getByTestId('timeline-entry-open').first().click();
  const pane = page.getByTestId('timeline-diff-pane');
  await expect(pane.getByText(shown)).toBeVisible();
  await api.replaceDoc(target, `Do not send the invoice.\n\n${deadline}\n\nAn extra paragraph.\n`);
  await expect(
    page.getByRole('textbox', { name: 'Page content', includeHidden: true }),
  ).toContainText('Do not');
  await pane.getByTestId('timeline-diff-compare-current').click();
  const line = pane.locator('p:has(del)').filter({ hasText: 'invoice' });
  await expect(line).toBeVisible();
  const copy = async (selection: 'drag' | 'all') => {
    await page.evaluate(() => navigator.clipboard.writeText('untouched'));
    if (selection === 'all') await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+c');
    const copied = await clipboardFormats(page);
    const expected = selection === 'all' ? [shown, deadline] : [shown];
    expect.soft(copied.text.trim()).toBe(expected.join('\n\n'));
    const richText = await page.evaluate(
      (html) => new DOMParser().parseFromString(html, 'text/html').body.textContent.trim(),
      copied.html,
    );
    expect.soft(richText).toBe(expected.join(''));
  };
  const [left, right, y] = await line.evaluate((element) => {
    const range = new Range();
    range.selectNodeContents(element);
    const rects = Array.from(range.getClientRects());
    const start = rects[0];
    const end = rects[rects.length - 1];
    return [start.left + 1, end.right - 1, start.top + start.height / 2];
  });
  await page.mouse.move(left, y);
  await page.mouse.down();
  await page.mouse.move(right, y, { steps: 18 });
  await page.mouse.up();
  expect.soft(await page.evaluate(() => document.getSelection()?.toString())).toBe(shown);
  await copy('drag');
  await copy('all');
});

test('copying a page for reading leaves its embedded source box alone', async ({
  page,
  api,
  workerServer,
}) => {
  const target = 'varieties.md';
  const home = 'index-of-fruit.md';
  const markdown = '<Varieties>\n\nGala\n\n</Varieties>\n\nMore\n';
  await api.seedDocs([
    { name: home, markdown: 'Seasonal produce' },
    { name: target, markdown },
  ]);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: workerServer.baseURL,
  });
  await openDocument(page, workerServer.baseURL, target);
  const box = page.locator('.raw-mdx-fallback-wrapper .cm-content');
  await box.getByText('Gala').click();
  await page.getByRole('treeitem', { name: home, exact: true }).click();
  await editorOf(page).getByText('Seasonal produce').click();
  const reader = await readFromSearch(page, target);
  await expect(box).toBeVisible();
  await page.evaluate(() => navigator.clipboard.writeText('before copy'));
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+c');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(markdown);
  await expect(reader).toBeFocused();
});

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
  const publicFormats = await clipboardFormats(other);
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

  await expect.poll(() => sourceText(page, documentPath)).toContain(`${pasteEnd}\r\n`);
  const written = await sourceText(page, documentPath);
  expect(
    written === `${before}start\r\n\r\n${body}\r\n${after}`,
    'the paste as it was written',
  ).toBe(true);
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

async function waitForCopySource(page: Page, from: string, file?: string) {
  await page.waitForFunction(
    ({ from, file }) => {
      const cache = (window as Window & { __okPageListCache?: PageListCacheSnapshot })
        .__okPageListCache;
      return (
        cache?.confirmed &&
        cache.documentIndex?.authoritative &&
        [...(cache.pagesByDocId?.values() ?? [])].includes(from) &&
        cache.pages.has('Field/Birds.md') &&
        (!file ||
          cache.pages.has(file) ||
          cache.filePaths?.has(file) ||
          cache.assetPaths?.has(file))
      );
    },
    { from, file },
  );
}

test('a cut pasted in another folder still opens the original files across windows', async ({
  api,
  page,
  workerServer,
}) => {
  const from = 'Field/Notes.md';
  const to = 'Review/Summary.md';
  const source = 'See [birds](Birds.md#songs) and [counts](counts.csv).\n';
  await api.seedDocs([
    { name: from, markdown: source },
    { name: 'Field/Birds.md', markdown: '# Songs\n' },
    { name: to, markdown: 'Draft\n' },
  ]);
  const file = 'Field/counts.csv';
  const path = join(workerServer.contentDir, file);
  await writeFile(path, 'species,count\nRobin,2\n');
  try {
    await openDocument(page, workerServer.baseURL, from);
    const other = await page.context().newPage();
    await openDocument(other, workerServer.baseURL, to);
    await waitForCopySource(page, from, file);
    await waitForCopySource(other, from, file);

    await selectPage(page);
    await page.keyboard.press('ControlOrMeta+x');
    await expect(editorOf(page)).toHaveText('');
    await expect
      .poll(() =>
        other.evaluate(async (text) => {
          const modulePath = '/src/editor/clipboard/own-clipboard-text.ts';
          const copies: typeof import('../../src/editor/clipboard/own-clipboard-text') =
            await import(modulePath);
          return copies.isLastCopiedMarkdown(text);
        }, source),
      )
      .toBe(true);
    await selectPage(other);
    await other.keyboard.press('ControlOrMeta+v');
    await expect
      .poll(() => sourceText(other, to))
      .toBe('See [birds](../Field/Birds.md#songs) and [counts](../Field/counts.csv).\n');
  } finally {
    await rm(path);
  }
});

test('words copied again in a browser window this one cannot hear are pasted as they stand there', async ({
  api,
  browser,
  page,
  workerServer,
}) => {
  const from = 'Field/Notes.md';
  const to = 'Review/Summary.md';
  const source = 'See [birds](Birds.md).\n';
  await api.seedDocs([
    { name: from, markdown: source },
    { name: 'Field/Birds.md', markdown: '# Birds\n' },
    { name: to, markdown: 'Draft\n' },
  ]);
  await using otherProfile = await browser.newContext();
  const elsewhere = await otherProfile.newPage();
  await openDocument(elsewhere, workerServer.baseURL, from);
  await openDocument(page, workerServer.baseURL, from);
  await waitForCopySource(page, from);
  await selectPage(page);
  await page.keyboard.press('ControlOrMeta+c');

  await selectPage(elsewhere);
  await elsewhere.keyboard.press('ControlOrMeta+c');
  await openDocument(page, workerServer.baseURL, to);
  await waitForCopySource(page, from);
  await selectPage(page);
  await page.keyboard.press('ControlOrMeta+v');

  await expect.poll(() => sourceText(page, to)).toBe(source);
});

test('copied table cells keep their links in another folder', async ({
  api,
  page,
  workerServer,
}) => {
  const from = 'Field/Sightings.md';
  const to = 'Review/Report.md';
  const table = '| Name | Count |\n| --- | --- |\n';
  await api.seedDocs([
    { name: from, markdown: `${table}| [Robin](Birds.md) | 2 |\n` },
    { name: 'Field/Birds.md', markdown: '# Birds\n' },
    { name: to, markdown: `${table}| Replace | 0 |\n` },
  ]);
  await openDocument(page, workerServer.baseURL, from);
  await waitForCopySource(page, from);
  await waitForActiveEditor(page, from);
  await editorOf(page).focus();
  await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor) throw new Error('No editor');
    const table = editor.state.doc.firstChild;
    if (!table) throw new Error('No table');
    const first = table.child(0).nodeSize + 2;
    editor.commands.setCellSelection({
      anchorCell: first,
      headCell: first + table.child(1).child(0).nodeSize,
    });
  });
  await page.keyboard.press('ControlOrMeta+c');
  await openDocument(page, workerServer.baseURL, to);
  await waitForCopySource(page, from);
  await editorOf(page).getByText('Replace').click();
  await page.keyboard.press('ControlOrMeta+v');
  await expect.poll(() => sourceText(page, to)).toContain('| [Robin](../Field/Birds.md) | 2 |');
});
