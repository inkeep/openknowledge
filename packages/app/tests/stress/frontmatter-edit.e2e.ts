import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { withCleanup } from '../with-cleanup.test-helper';
import {
  documentContentUrl,
  expect,
  resetContentToFixtureBaseline,
  test,
  type WorkerServer,
} from './_helpers';

const diskSeededFiles: string[] = [];

function propertyOrder(panel: Locator): Promise<string[]> {
  return panel
    .locator('[data-testid="property-row"]')
    .filter({ hasNot: panel.page().getByTestId('property-placeholder-name') })
    .evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.key ?? ''));
}

function dragAnnouncement(panel: Locator): Locator {
  return panel.locator('[role="status"][aria-live="assertive"]');
}

function dragHandle(panel: Locator, key: string): Locator {
  return panel.getByRole('button', { name: `Drag ${key} to reorder` });
}

async function expectMovedOver(panel: Locator, targetKey: string): Promise<void> {
  const over = new RegExp(` is over ${targetKey}\\. \\d+ of \\d+$`);
  await expect(dragAnnouncement(panel).filter({ hasText: over })).toHaveCount(1);
}

function centerDragPath(handle: Locator, travel: number): Promise<{ x: number; y: number }> {
  return handle.evaluate((element, distance) => {
    let scroller = element.parentElement;
    while (
      scroller &&
      !(
        scroller.scrollHeight > scroller.clientHeight &&
        ['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)
      )
    ) {
      scroller = scroller.parentElement;
    }
    if (scroller) {
      const view = scroller.getBoundingClientRect();
      const start = element.getBoundingClientRect();
      const midway = start.top + start.height / 2 + distance / 2;
      scroller.scrollBy({ top: midway - (view.top + view.height / 2), behavior: 'instant' });
    }
    const box = element.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  }, travel);
}

async function dragWithMouse(panel: Locator, key: string, targetKey: string): Promise<void> {
  const page = panel.page();
  await dragHandle(panel, targetKey).scrollIntoViewIfNeeded();
  await dragHandle(panel, key).scrollIntoViewIfNeeded();
  const from = await dragHandle(panel, key).boundingBox();
  const to = await dragHandle(panel, targetKey).boundingBox();
  if (!from || !to) throw new Error('drag handles not measurable');
  const across = to.x + to.width / 2 - (from.x + from.width / 2);
  const travel = to.y + to.height / 2 - (from.y + from.height / 2);
  const start = await centerDragPath(dragHandle(panel, key), travel);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + across, start.y + travel, { steps: 10 });
  await expectMovedOver(panel, targetKey);
  await page.mouse.up();
}

async function moveWithKeyboard(
  panel: Locator,
  key: string,
  arrow: 'ArrowUp' | 'ArrowDown',
  passedKey: string,
): Promise<void> {
  const page = panel.page();
  await liftWithKeyboard(dragHandle(panel, key));
  await afterKeyboardSensorAttaches(page);
  await page.keyboard.press(arrow);
  await expectMovedOver(panel, passedKey);
  await page.keyboard.press('Space');
}

function savedKeys(file: string): readonly string[] | null {
  return readSavedFile(file)?.match(/^\w+(?=: )/gm) ?? null;
}

function readSavedFile(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/* UPSTREAM(@dnd-kit/core@6.3.1): KeyboardSensor.attach adds its keydown listener in a
   zero-delay setTimeout after the key that lifts the item, so a key sent before that timer
   has run never reaches the sensor. */
function afterKeyboardSensorAttaches(page: Page): Promise<void> {
  return page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
}

async function liftWithKeyboard(handle: Locator): Promise<void> {
  await handle.focus();
  await handle.page().keyboard.press('Space');
  await expect(handle).toHaveAttribute('aria-pressed', 'true');
}

async function servedSource(page: Page, pageName: string): Promise<string> {
  const response = await page.request.get(documentContentUrl(`${pageName}.md`), {
    headers: { 'openknowledge-connection-type': 'browser' },
  });
  if (!response.ok()) return `HTTP ${response.status()}`;
  const { content } = (await response.json()) as { content?: unknown };
  return typeof content === 'string' ? content : `no content string: ${JSON.stringify(content)}`;
}

async function seedOnDisk(
  page: Page,
  workerServer: WorkerServer,
  documentPath: string,
  markdown: string,
): Promise<void> {
  await resetContentToFixtureBaseline(workerServer.baseURL, workerServer.contentDir);
  const filePath = join(workerServer.contentDir, `${documentPath}.md`);
  diskSeededFiles.push(filePath);
  writeFileSync(filePath, markdown, 'utf-8');
  const rescan = await page.request.post('/api/test-rescan-files');
  expect(rescan.status()).toBe(200);
  await expect.poll(() => servedSource(page, documentPath)).toBe(markdown);
}

function clientSource(page: Page): Promise<string> {
  return page.evaluate(() => window.__activeProvider?.document.getText('source').toString() ?? '');
}

async function rewriteOnDisk(
  page: Page,
  workerServer: WorkerServer,
  documentPath: string,
  markdown: string,
): Promise<void> {
  const filePath = join(workerServer.contentDir, `${documentPath}.md`);
  const staging = `${filePath}.staging`;
  diskSeededFiles.push(staging);
  writeFileSync(staging, markdown, 'utf-8');
  renameSync(staging, filePath);
  expect((await page.request.post('/api/test-rescan-files')).status()).toBe(200);
  await expect.poll(() => clientSource(page)).toBe(markdown);
}

async function reconnectAndResync(page: Page): Promise<void> {
  await page.evaluate(() => {
    const provider = window.__activeProvider;
    if (!provider) throw new Error('Active provider is missing');
    provider.configuration.websocketProvider.disconnect();
  });
  await expect.poll(() => page.evaluate(() => window.__activeProvider?.isSynced)).toBe(false);
  await page.evaluate(
    (timeoutMs) =>
      new Promise<void>((resolve, reject) => {
        const provider = window.__activeProvider;
        if (!provider) {
          reject(new Error('Active provider is missing'));
          return;
        }
        const socket = provider.configuration.websocketProvider;
        const finish = (failure: Error | null) => {
          clearTimeout(deadline);
          provider.off('synced', onSynced);
          if (failure === null) resolve();
          else reject(failure);
        };
        const onSynced = () => finish(null);
        const deadline = setTimeout(
          () =>
            finish(
              new Error(
                `No sync ${timeoutMs} ms after reconnecting: socket ${socket.status}, synced ${provider.isSynced}`,
              ),
            ),
          timeoutMs,
        );
        provider.on('synced', onSynced);
        socket
          .connect()
          .catch((error: unknown) =>
            finish(error instanceof Error ? error : new Error(String(error))),
          );
      }),
    30_000,
  );
}

test.describe('PropertyPanel — realtime frontmatter', () => {
  test.afterEach(async ({ page, workerServer }) => {
    const files = diskSeededFiles.splice(0);
    if (files.length === 0) return;
    await page.close();
    const settled = await fetch(`${workerServer.baseURL}/api/test-settle`, {
      method: 'POST',
      signal: AbortSignal.timeout(30_000),
    });
    expect(settled.ok, await settled.text()).toBe(true);
    for (const filePath of files) rmSync(filePath, { force: true });
  });

  test('on a skill page a moved property stays, and the file keeps every entry', async ({
    page,
    workerServer,
  }) => {
    test.setTimeout(180_000);
    const folder = join(workerServer.contentDir, '.agents', 'skills', 'ordered-skill');
    const file = join(folder, 'SKILL.md');
    const created = mkdirSync(folder, { recursive: true }) ?? folder;
    let failed = true;
    await withCleanup(async () => {
      writeFileSync(
        file,
        '---\nname: ordered-skill\ndescription: Checks the order.\n42: keep\nlicense: MIT\nowner: Alex\n---\n\n# Ordered skill\n',
      );
      expect((await page.request.post('/api/test-rescan-files')).status()).toBe(200);
      await expect
        .poll(
          async () =>
            JSON.stringify(
              await (
                await page.request.get('/v1/brains/local/skills', {
                  headers: { 'openknowledge-connection-type': 'browser' },
                })
              ).json(),
            ),
          {
            timeout: 20_000,
          },
        )
        .toContain('ordered-skill');
      await page.goto('/#/__skills__/.agents/skills/ordered-skill/SKILL.md');
      const panel = page.getByTestId('property-panel');
      const shown = ['description', 'license', 'owner'];
      const order = async () => (await propertyOrder(panel)).filter((key) => shown.includes(key));
      await expect.poll(order).toEqual(['description', 'license', 'owner']);
      await expect(panel.getByTestId('skill-cost-value')).toBeVisible({ timeout: 90_000 });

      await dragWithMouse(panel, 'owner', 'license');
      await expect.poll(order).toEqual(['description', 'owner', 'license']);

      await moveWithKeyboard(panel, 'description', 'ArrowDown', 'owner');
      await expect.poll(order).toEqual(['owner', 'description', 'license']);
      await expect(dragHandle(panel, 'description')).toBeFocused();

      await expect
        .poll(() => savedKeys(file), { timeout: 20_000 })
        .toEqual(['name', 'owner', '42', 'description', 'license']);
      expect(readFileSync(file, 'utf8')).toContain('\n42: keep\n');
      failed = false;
    }, [
      async () => {
        if (!failed) return;
        const body = await page.screenshot();
        await test.info().attach('skill page before close', { body, contentType: 'image/png' });
      },
      async () => {
        await page.close();
        const settled = await fetch(`${workerServer.baseURL}/api/test-settle`, { method: 'POST' });
        expect(settled.ok, await settled.text()).toBe(true);
        rmSync(created, { recursive: true, force: true });
      },
    ]);
  });

  test('a drag of a repeated name is cancelled when its entry changes on disk, and lasts through a first paragraph and a reconnect', async ({
    page,
    workerServer,
  }) => {
    const documentPath = `fm-reorder-dup-${crypto.randomUUID()}`;
    const markdown = '---\nstatus: draft\nowner: Alex\nstatus: final\n---';
    await seedOnDisk(page, workerServer, documentPath, markdown);
    await page.goto(`/#/${documentPath}.md`);

    const panel = page.getByTestId('property-panel');
    await expect.poll(() => propertyOrder(panel)).toEqual(['status', 'owner', 'status']);
    const grip = panel.getByTestId('property-drag-handle').first();
    const dropOverOwner = async () => {
      await afterKeyboardSensorAttaches(page);
      await page.keyboard.press('ArrowDown');
      await expect(dragAnnouncement(panel)).toContainText('status is over owner. 2 of 3');
      await page.keyboard.press('Space');
    };

    await liftWithKeyboard(grip);
    const edited = markdown.replace('status: draft', 'status: review');
    await rewriteOnDisk(page, workerServer, documentPath, edited);
    await dropOverOwner();

    await expect(dragAnnouncement(panel)).toContainText('Cancelled moving status.');
    expect(await clientSource(page)).toBe(edited);
    expect(await servedSource(page, documentPath)).toBe(edited);

    await liftWithKeyboard(grip);
    const withParagraph = `${edited}\n\nA paragraph added during the drag.\n`;
    await rewriteOnDisk(page, workerServer, documentPath, withParagraph);
    await reconnectAndResync(page);
    await expect(grip).toHaveAttribute('aria-pressed', 'true');
    await dropOverOwner();

    await expect(
      panel.getByRole('status').filter({ hasText: 'Moved status to position 2 of 3' }),
    ).toHaveCount(1);
    const moved = withParagraph.replace(
      'status: review\nowner: Alex\n',
      'owner: Alex\nstatus: review\n',
    );
    await expect.poll(() => clientSource(page)).toBe(moved);
    const filePath = join(workerServer.contentDir, `${documentPath}.md`);
    await expect.poll(() => readSavedFile(filePath), { timeout: 15_000 }).toBe(moved);
  });
});
