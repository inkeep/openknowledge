import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DOCUMENT_OPEN_BYTE_LIMIT,
  LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT,
} from '@inkeep/openknowledge-core';
import { ASSET_TEXT_MAX_BYTES, type FilePage } from '@inkeep/openknowledge-core/schemas/api';
import type { Page } from '@playwright/test';
import { isBrainTreeListing } from '../brain-listing.test-helper';
import { expect, placeCaretAtEndOfText, test, waitForActiveEditor } from './_helpers';

const ownedContentPaths: string[] = [];

const trimmedPageTest = test.extend<{ trimmedPage: { run: string; file: string } }>({
  trimmedPage: async ({ page, request, workerServer }, use) => {
    const run = randomUUID().slice(0, 8);
    const file = join(workerServer.contentDir, `trimmed-${run}.md`);
    await use({ run, file });
    await page.close();
    await request.post('/api/test-settle', { failOnStatusCode: true });
    rmSync(file, { force: true });
  },
});

test.afterEach(async ({ workerServer }, testInfo) => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { force: true });
  if (testInfo.status === testInfo.expectedStatus) return;
  const attachments: Promise<void>[] = [];
  if (workerServer.serverLogPath !== undefined) {
    attachments.push(
      testInfo.attach('oversize-worker-server-output', {
        path: workerServer.serverLogPath,
        contentType: 'text/plain',
      }),
    );
  }
  if (workerServer.serverLifetimeHistory !== undefined) {
    attachments.push(
      testInfo.attach('oversize-worker-server-lifetime', {
        body: JSON.stringify(workerServer.serverLifetimeHistory(), null, 2),
        contentType: 'application/json',
      }),
    );
  }
  await Promise.all(attachments);
});

const KIB = 1024;

function markdownOfBytes(byteLength: number, marker: string): string {
  const head = `# ${marker}\n\n`;
  const line = 'Oversize page body line for the read-only view.\n';
  let body = '';
  while (head.length + body.length + line.length <= byteLength) body += line;
  return `${head}${body}${'x'.repeat(byteLength - head.length - body.length)}`;
}

function readPublishedFile(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

function treeRow(page: Page, fileName: string) {
  return page.getByRole('treeitem', { name: fileName, exact: true });
}

const pageEditor = (page: Page) => page.locator('.ProseMirror:not(.composer-prosemirror)');
const viewer = (page: Page, fileName: string) =>
  page.getByRole('textbox', { name: fileName, exact: true });
const editLimitNote = (page: Page) =>
  page.getByTestId('read-only-edit-limit-note').filter({ visible: true });

function countRefusals(page: Page, documentPath: string): () => number {
  let refusals = 0;
  page.on('websocket', (socket) => {
    socket.on('framereceived', ({ payload }) => {
      const text = typeof payload === 'string' ? payload : payload.toString('utf8');
      if (text.includes(documentPath) && text.includes('document-open-too-large')) refusals += 1;
    });
  });
  return () => refusals;
}

async function documentStart(page: Page): Promise<number> {
  return page.evaluate(() => performance.timeOrigin);
}

test.describe('a local page over the editing line', () => {
  trimmedPageTest(
    'a 600 KiB page opens read-only, follows its file where the reader is looking, and can be edited once it is trimmed',
    async ({ page, trimmedPage: { run, file } }) => {
      const fileName = `trimmed-${run}.md`;
      const marker = `Trimmed marker ${run}`;
      const halves = markdownOfBytes(300 * KIB, marker);
      const lineOfInterest = halves.split('\n').length + 1;
      const pageReading = (reading: string) => `${halves}\n${reading}\n${halves}`;
      writeFileSync(file, pageReading('Middle reading one'));
      expect(Buffer.byteLength(readPublishedFile(file))).toBeGreaterThan(DOCUMENT_OPEN_BYTE_LIMIT);
      expect(Buffer.byteLength(readPublishedFile(file))).toBeLessThanOrEqual(ASSET_TEXT_MAX_BYTES);

      await test.step('from its address', async () => {
        await page.goto(`/#/${fileName}`);
        await expect(editLimitNote(page)).toContainText(fileName, { timeout: 15_000 });
        await expect(viewer(page, fileName)).toContainText(marker, { timeout: 15_000 });
        await expect(pageEditor(page)).toHaveCount(0);
      });

      await test.step('from the sidebar', async () => {
        await page.goto('/');
        await treeRow(page, fileName).click({ timeout: 15_000 });
        await expect(editLimitNote(page)).toContainText(fileName, { timeout: 15_000 });
        await expect(viewer(page, fileName)).toContainText(marker, { timeout: 15_000 });
        await expect(pageEditor(page)).toHaveCount(0);
      });
      const opened = await documentStart(page);

      await test.step('a change on disk shows where the reader is looking', async () => {
        await viewer(page, fileName).press('ControlOrMeta+Alt+g');
        const lineNumber = page.getByRole('textbox', { name: /Go to line/ });
        await lineNumber.fill(String(lineOfInterest));
        await lineNumber.press('Enter');
        const reading = (text: string) => viewer(page, fileName).getByText(text, { exact: true });
        await expect(reading('Middle reading one')).toBeInViewport();
        writeFileSync(file, pageReading('Middle reading two'));
        await expect(reading('Middle reading two')).toBeInViewport();
      });

      await test.step('trimmed on disk, it can be edited where it is open, and the edit is saved', async () => {
        writeFileSync(file, markdownOfBytes(4 * KIB, marker));
        await expect(pageEditor(page)).toBeVisible({ timeout: 20_000 });
        await expect(editLimitNote(page)).toHaveCount(0);
        await expect(pageEditor(page)).toContainText(marker);
        const typed = `Typed after trim ${run}`;
        await pageEditor(page).getByRole('heading', { level: 1 }).click();
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Home');
        await page.keyboard.type(`${typed} `);
        await expect.poll(() => readPublishedFile(file), { timeout: 30_000 }).toContain(typed);
      });
      expect(await documentStart(page)).toBe(opened);
    },
  );

  test('the size a file has now decides how it opens, whatever the listing said, without a reload', async ({
    page,
    workerServer,
  }) => {
    const run = randomUUID().slice(0, 8);
    const names = {
      stale: `stale-${run}.md`,
      growing: `growing-${run}.md`,
      text: `readings-${run}.txt`,
      huge: `huge-${run}.md`,
    };
    const pathOf = (fileName: string) => join(workerServer.contentDir, fileName);
    ownedContentPaths.push(...Object.values(names).map(pathOf));
    const reading = 'Sample reading\n'.repeat(41_000);
    writeFileSync(pathOf(names.stale), markdownOfBytes(600 * KIB, 'Stale marker'));
    writeFileSync(pathOf(names.growing), '# Growing marker\n\nA small page.\n');
    writeFileSync(pathOf(names.text), `First reading\n${reading}`);
    writeFileSync(
      pathOf(names.huge),
      markdownOfBytes(ASSET_TEXT_MAX_BYTES + 64 * KIB, 'Huge marker'),
    );
    await page.route(isBrainTreeListing, async (route) => {
      const response = await route.fetch();
      const listing = (await response.json()) as FilePage;
      for (const item of listing.items)
        if (item.kind === 'document' && item.path === names.stale) item.size = 8;
      await route.fulfill({ response, json: listing });
    });
    const refusals = countRefusals(page, names.stale);
    await page.goto('/');

    await test.step('listed small, refused for editing by the server', async () => {
      await treeRow(page, names.stale).click({ timeout: 15_000 });
      await expect(editLimitNote(page)).toContainText(
        `${names.stale} is over the 512 KiB limit for editing`,
        { timeout: 15_000 },
      );
      await expect(viewer(page, names.stale)).toContainText('Stale marker', { timeout: 15_000 });
      expect(refusals()).toBeGreaterThan(0);
      await expect(pageEditor(page)).toHaveCount(0);
    });
    const opened = await documentStart(page);

    await test.step('a text file follows its file on disk', async () => {
      await treeRow(page, names.text).click();
      await expect(editLimitNote(page)).toContainText(names.text);
      const line = (text: string) => viewer(page, names.text).getByText(text, { exact: true });
      await expect(line('First reading')).toBeVisible();
      writeFileSync(pathOf(names.text), `Updated reading\n${reading}`);
      await expect(line('Updated reading')).toBeVisible();
    });

    await test.step('over 1 MiB, it is not opened at all', async () => {
      await treeRow(page, names.huge).click();
      const refusal = page.locator('[data-slot="large-file-editor-state"]');
      await expect(refusal).toContainText('File too large to open');
      await expect(refusal).toContainText('1 MiB');
      await expect(pageEditor(page)).toHaveCount(0);
    });

    await test.step('grown on disk since it was last open, it opens read-only', async () => {
      await treeRow(page, names.growing).click();
      await expect(pageEditor(page)).toContainText('Growing marker', { timeout: 15_000 });
      await treeRow(page, names.text).click();
      await expect(viewer(page, names.text)).toBeVisible();
      const listedAgain = page.waitForResponse(async (response) => {
        if (!isBrainTreeListing(new URL(response.url())) || !response.ok()) return false;
        const { items } = (await response.json()) as FilePage;
        return items.some(
          (item) =>
            item.kind === 'document' && item.path === names.growing && item.size === 600 * KIB,
        );
      });
      writeFileSync(pathOf(names.growing), markdownOfBytes(600 * KIB, 'Growing marker'));
      await listedAgain;
      await treeRow(page, names.growing).click();
      await expect(editLimitNote(page)).toContainText('600 KiB', { timeout: 15_000 });
      await expect(viewer(page, names.growing)).toContainText('Growing marker', {
        timeout: 15_000,
      });
      await expect(pageEditor(page)).toHaveCount(0);
    });
    expect(await documentStart(page)).toBe(opened);
    await page.unrouteAll({ behavior: 'wait' });
  });

  test('an edit that takes an open page past the line is saved, and the page turns read-only at once', async ({
    page,
    workerServer,
  }) => {
    const run = randomUUID().slice(0, 8);
    const documentPath = `pasted-${run}`;
    const marker = `Pasted marker ${run}`;
    const file = join(workerServer.contentDir, `${documentPath}.md`);
    ownedContentPaths.push(file);
    writeFileSync(file, markdownOfBytes(510 * KIB, marker));
    const refusals: string[] = [];
    page.on('websocket', (socket) => {
      socket.on('framereceived', ({ payload }) => {
        const text = typeof payload === 'string' ? payload : payload.toString('utf8');
        if (text.includes(documentPath) && text.includes('document-open-too-large'))
          refusals.push(documentPath);
      });
    });

    await page.goto('/');
    await treeRow(page, `${documentPath}.md`).click({ timeout: 15_000 });
    await expect(pageEditor(page)).toContainText(marker, { timeout: 15_000 });
    await page.evaluate(() => {
      (window as unknown as { __sameDocument?: boolean }).__sameDocument = true;
    });

    const pasted = `Pasted block ${run} `.repeat(256);
    const editor = pageEditor(page);
    await waitForActiveEditor(page, documentPath);
    await placeCaretAtEndOfText(page, marker);
    await editor.press('ArrowDown');
    await editor.press('Home');
    await editor.evaluate((element, text) => {
      const data = new DataTransfer();
      data.setData('text/plain', text);
      element.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    }, pasted);

    const note = page.getByTestId('read-only-edit-limit-note').filter({ visible: true });
    await expect(note).toBeVisible({ timeout: 20_000 });
    await expect(pageEditor(page)).toHaveCount(0);
    await expect(note).toContainText(`${documentPath}.md is`);
    await expect.poll(() => refusals.length, { timeout: 20_000 }).toBeGreaterThan(0);
    await expect
      .poll(() => readPublishedFile(file), { timeout: 20_000 })
      .toContain(`Pasted block ${run}`);
    expect(Buffer.byteLength(readPublishedFile(file))).toBeGreaterThan(DOCUMENT_OPEN_BYTE_LIMIT);
    await expect(page.locator('[data-text-viewer] .cm-content').first()).toContainText(marker, {
      timeout: 15_000,
    });
    expect(
      await page.evaluate(
        () => (window as unknown as { __sameDocument?: boolean }).__sameDocument === true,
      ),
    ).toBe(true);
  });
});

test.describe('a local page edit too large to send', () => {
  test('a paste over the message limit is kept as a recovery copy and the page reopens as saved', async ({
    page,
    workerServer,
  }) => {
    const run = randomUUID().slice(0, 8);
    const documentPath = `huge-paste-${run}`;
    const saved = `# Huge paste ${run}\n\nSaved paragraph.\n`;
    const file = join(workerServer.contentDir, `${documentPath}.md`);
    ownedContentPaths.push(file);
    writeFileSync(file, saved);

    await page.goto('/');
    await treeRow(page, `${documentPath}.md`).click({ timeout: 15_000 });
    await expect(pageEditor(page)).toContainText('Saved paragraph.', { timeout: 15_000 });
    await pageEditor(page).getByText('Saved paragraph.').click();
    await page.keyboard.press('End');

    const marker = `Pasted marker ${run}`;
    const pasted = `${marker} `.repeat(
      Math.ceil((LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT + 64 * KIB) / (marker.length + 1)),
    );
    await page.evaluate((text) => {
      const data = new DataTransfer();
      data.setData('text/plain', text);
      document.activeElement?.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    }, pasted);

    const syncStatus = page.getByRole('button', {
      name: `Couldn't save ${documentPath}`,
      exact: true,
    });
    await expect(syncStatus).toBeVisible({ timeout: 20_000 });
    await syncStatus.click();
    await expect(page.getByTestId('sync-status-recovery-copies')).toContainText(documentPath);
    await expect(pageEditor(page)).toContainText('Saved paragraph.');
    await expect(pageEditor(page)).not.toContainText(marker);
    expect(readPublishedFile(file)).toBe(saved);
  });
});
