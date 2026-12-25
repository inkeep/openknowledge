import { randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EditorView } from '@codemirror/view';
import type { Page } from '@playwright/test';
import { test as base, expect } from './_helpers';

interface MarkdownFile {
  name: string;
  path: string;
  url: string;
}

const test = base.extend<{
  createFile: (source: string) => Promise<MarkdownFile>;
  peer: Page;
}>({
  createFile: async ({ api, workerServer }, use) => {
    await api.seedDocs([]);
    const name = `source-${randomUUID()}.md`;
    const path = join(workerServer.contentDir, name);
    let created = false;
    try {
      await use(async (source) => {
        await writeFile(path, source, { flag: 'wx' });
        created = true;
        return { name, path, url: `${workerServer.baseURL}/#/${name}` };
      });
    } finally {
      if (created) await unlink(path);
    }
  },
  peer: async ({ browser }, use) => {
    const context = await browser.newContext();
    try {
      await use(await context.newPage());
    } finally {
      await context.close();
    }
  },
});

const field = (page: Page) => page.getByRole('textbox', { name: 'Markdown source' });
const mode = (page: Page) => page.getByRole('button', { name: 'Markdown editor' });

function editorState(page: Page) {
  return field(page).evaluate((element) => {
    const content = element as Element & { cmTile?: { root: { view: EditorView } } };
    const view = content.cmTile?.root.view;
    if (!view) throw new Error('Markdown textbox has no CodeMirror view');
    const { from, to } = view.state.selection.main;
    return { text: view.state.doc.toString(), from, to, selected: view.state.sliceDoc(from, to) };
  });
}

function raw(page: Page, file: MarkdownFile) {
  return page.evaluate((name) => {
    const provider = window.__activeProvider;
    if (provider?.configuration.name !== name) throw new Error('Markdown provider changed');
    return provider.document.getText('source').toString();
  }, file.name);
}

async function openSource(page: Page, file: MarkdownFile, source: string) {
  await page.goto(file.url);
  await page.waitForFunction((name) => {
    const provider = window.__activeProvider;
    return provider?.configuration.name === name && provider.isSynced;
  }, file.name);
  await expect.poll(() => raw(page, file)).toBe(source);
  if ((await mode(page).getAttribute('aria-pressed')) !== 'true') await mode(page).click();
  await expect(field(page)).toBeEditable();
  await expect
    .poll(async () => (await editorState(page)).text)
    .toBe(source.replace(/\r\n?/g, '\n'));
}

async function place(page: Page, line: number, keys: string[] = []) {
  await field(page)
    .locator('.cm-line')
    .nth(line - 1)
    .click();
  await expect(field(page)).toBeFocused();
  await page.keyboard.press('Home');
  for (const key of keys) await page.keyboard.press(key);
}

async function checkEdit(writer: Page, file: MarkdownFile, expected: string, peer?: Page) {
  const actual = await raw(writer, file);
  const displayed = expected.replace(/\r\n?/g, '\n');
  await expect.poll(() => readFile(file.path)).toEqual(Buffer.from(actual));
  expect.soft(actual, 'raw Markdown on the writing replica').toBe(expected);
  expect.soft((await editorState(writer)).text, 'writer view').toBe(displayed);
  expect.soft(await readFile(file.path), 'saved file bytes').toEqual(Buffer.from(expected));
  if (peer) {
    await expect.poll(() => raw(peer, file)).toBe(actual);
    expect.soft(await raw(peer, file), 'peer source').toBe(expected);
    expect.soft((await editorState(peer)).text, 'peer view').toBe(displayed);
  }
}

async function connection(page: Page, action: 'connect' | 'disconnect') {
  await page.evaluate(async (action) => {
    const pool = window.__providerPool;
    if (!pool) throw new Error('No active collaboration session');
    await pool.session.websocket[action]();
  }, action);
  await expect
    .poll(() => page.evaluate(() => window.__providerPool?.session.websocket.status))
    .toBe(action === 'connect' ? 'connected' : 'disconnected');
}

test('Backspace deletes what is shown as selected, and the file keeps its line endings, after a second person edits live and then while the connection is down', async ({
  createFile,
  page: sender,
  peer: receiver,
}) => {
  const initial = 'a\rQ\nb';
  const file = await createFile(initial);
  await openSource(sender, file, initial);
  await openSource(receiver, file, initial);
  await place(receiver, 2, ['ArrowRight', 'Shift+ArrowRight']);
  expect((await editorState(receiver)).selected).toBe('\n');

  await place(sender, 1);
  await sender.keyboard.press('Shift+KeyL');
  const live = 'La\rQ\nb';
  await checkEdit(sender, file, live, receiver);
  expect((await editorState(receiver)).selected).toBe('\n');

  const deliveries = await receiver.evaluateHandle((name) => {
    const provider = window.__activeProvider;
    if (provider?.configuration.name !== name) throw new Error('Receiver provider changed');
    const states: string[] = [];
    const text = provider.document.getText('source');
    text.observe((event) => {
      if (!event.transaction.local) states.push(text.toString());
    });
    return states;
  }, file.name);
  await connection(receiver, 'disconnect');
  await place(sender, 2, ['Shift+ArrowRight']);
  expect((await editorState(sender)).selected).toBe('Q');
  await sender.keyboard.press('Backspace');
  await expect.poll(() => readFile(file.path, 'utf8')).toBe('La\r\nb');
  await place(sender, 2);
  await sender.keyboard.press('Shift+KeyX');
  const caughtUp = 'La\r\nXb';
  await expect.poll(() => readFile(file.path, 'utf8')).toBe(caughtUp);
  expect(await raw(receiver, file)).toBe(live);

  await connection(receiver, 'connect');
  await expect.poll(() => raw(receiver, file)).toBe(caughtUp);
  expect(await deliveries.jsonValue()).toEqual([caughtUp]);
  await field(receiver).focus();
  await expect(field(receiver)).toBeFocused();
  expect(await editorState(receiver)).toEqual({ text: 'La\nXb', from: 3, to: 3, selected: '' });

  await receiver.keyboard.press('Backspace');
  await checkEdit(receiver, file, 'LaXb', sender);
  await receiver.keyboard.press('ControlOrMeta+z');
  await checkEdit(receiver, file, caughtUp, sender);
  await receiver.keyboard.press('ControlOrMeta+Shift+Z');
  await checkEdit(receiver, file, 'LaXb', sender);
});
