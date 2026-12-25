import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page, Request } from '@playwright/test';
import { withCleanup } from '../with-cleanup.test-helper';
import {
  deleteBrainPath,
  expect,
  isBrainMutationResponse,
  routeBrainMutation,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

const NEW_FILE_DIALOG = /New file/i;

function savingDot(page: Page) {
  return page.locator('[data-testid="sync-status-dot"][aria-label="Saving…"]');
}

function readIfPresent(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf-8') : null;
}

async function gotoSynced(page: Page, hash: string): Promise<void> {
  await page.goto(hash);
  await page.waitForLoadState('domcontentloaded');
  await waitForActiveProviderSynced(page);
}

async function keptCopiesOfUntitled(): Promise<string[]> {
  const names = (await indexedDB.databases()).flatMap(({ name }) =>
    name?.endsWith(':recovered-edits-v2') === true ? [name] : [],
  );
  const kept: string[] = [];
  for (const name of names) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    if (db.objectStoreNames.contains('edits')) {
      const rows = await new Promise<
        Array<{ docName: string; markdown: string; resume?: unknown }>
      >((resolve, reject) => {
        const request = db.transaction('edits').objectStore('edits').getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      for (const row of rows)
        if (row.docName === 'untitled.md' && row.resume !== undefined) kept.push(row.markdown);
    }
    db.close();
  }
  return kept;
}

async function pressNewItemShortcut(page: Page): Promise<void> {
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.waitForFunction(
    () => document.activeElement === null || document.activeElement === document.body,
    null,
    { timeout: 1_000 },
  );
  await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+Alt+KeyN`);
}

test.describe('new-item shortcut fast path', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeEach(async ({ workerServer }) => {
    await deleteBrainPath(workerServer.baseURL, 'file', 'untitled.md');
    await deleteBrainPath(workerServer.baseURL, 'file', 'untitled-2.md');
  });

  test('what is typed before the create answers is saved under the next free name when someone took the name meanwhile, and leaves their page alone', async ({
    page,
    api,
    workerServer,
  }) => {
    await withCleanup(async () => {
      await gotoSynced(page, '/#/test-doc.md');
      const { promise: createHeld, resolve: holdCreate } = Promise.withResolvers<void>();
      const { promise: releaseCreate, resolve: letCreateThrough } = Promise.withResolvers<void>();
      await routeBrainMutation(
        page,
        'create-page',
        async (route) => {
          holdCreate();
          await releaseCreate;
          await route.continue();
        },
        { times: 1 },
      );

      await pressNewItemShortcut(page);
      await createHeld;
      await expect(page).toHaveURL(/#\/untitled\.md$/);
      const editor = page.locator('.ProseMirror:focus');
      await expect(editor).toHaveCount(1);
      await page.keyboard.type('Typed before the create answered');
      await expect(editor).toHaveText('Typed before the create answered');
      expect(existsSync(join(workerServer.contentDir, 'untitled.md'))).toBe(false);
      await api.seedDocs([{ name: 'untitled', markdown: 'Theirs\n' }]);
      const taken = page.waitForResponse(
        (response) => isBrainMutationResponse('create-page')(response) && response.status() === 409,
      );

      letCreateThrough();

      await taken;
      await expect(page).toHaveURL(/#\/untitled-2\.md$/);
      await expect(
        page.locator('[data-ok-activity-host="untitled-2.md"] .ProseMirror:focus'),
      ).toHaveText('Typed before the create answered');
      await page.keyboard.type(' and after');
      await expect
        .poll(() => readIfPresent(join(workerServer.contentDir, 'untitled-2.md')))
        .toBe('Typed before the create answered and after\n');
      await expect(savingDot(page)).toHaveCount(0);
      await expect(page.getByRole('dialog', { name: NEW_FILE_DIALOG })).toBeHidden();
      expect(readIfPresent(join(workerServer.contentDir, 'untitled.md'))).toBe('Theirs\n');
    }, [
      () => deleteBrainPath(workerServer.baseURL, 'file', 'untitled.md'),
      () => deleteBrainPath(workerServer.baseURL, 'file', 'untitled-2.md'),
    ]);
  });

  test('a renderer that crashes after its create reached the server reopens the page with what was typed, and creates it once', async ({
    page,
    workerServer,
  }) => {
    await withCleanup(async () => {
      await gotoSynced(page, '/#/test-doc.md');
      const keys: string[] = [];
      const createsSent: string[] = [];
      const countCreates = (request: Request) => {
        if (request.method() !== 'POST' || !request.url().endsWith('/documents')) return;
        const body = request.postDataJSON() as Record<string, unknown>;
        if (body.path === 'untitled.md') createsSent.push(String(body.idempotencyKey));
      };
      page.on('request', countCreates);
      const { promise: createLanded, resolve: landCreate } = Promise.withResolvers<number>();
      await routeBrainMutation(
        page,
        'create-page',
        async (route) => {
          keys.push(
            String((route.request().postDataJSON() as Record<string, unknown>).idempotencyKey),
          );
          landCreate((await route.fetch()).status());
        },
        { times: 1 },
      );

      await pressNewItemShortcut(page);
      const editor = page.locator('.ProseMirror:focus');
      await expect(editor).toHaveCount(1, { timeout: 10_000 });
      await page.keyboard.type('Typed before the crash');
      await expect(editor).toHaveText('Typed before the crash');
      expect(await createLanded).toBe(201);
      await expect
        .poll(() => page.evaluate(keptCopiesOfUntitled), { timeout: 10_000 })
        .toEqual(['Typed before the crash\n']);

      const cdp = await page.context().newCDPSession(page);
      const crashed = page.waitForEvent('crash', { timeout: 10_000 });
      void cdp.send('Page.crash').catch(() => undefined);
      await crashed;
      const reopened = await page.context().newPage();
      reopened.on('request', countCreates);
      await routeBrainMutation(
        reopened,
        'create-page',
        async (route) => {
          keys.push(
            String((route.request().postDataJSON() as Record<string, unknown>).idempotencyKey),
          );
          await route.continue();
        },
        { times: 1 },
      );
      await reopened.goto('/#/untitled.md');

      await expect
        .poll(() => readIfPresent(join(workerServer.contentDir, 'untitled.md')), {
          timeout: 20_000,
        })
        .toBe('Typed before the crash\n');
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);
      expect(createsSent).toEqual([keys[0], keys[0]]);
      expect(readIfPresent(join(workerServer.contentDir, 'untitled-2.md'))).toBeNull();
      await expect(
        reopened.locator('[data-ok-activity-host="untitled.md"] .ProseMirror'),
      ).toHaveText('Typed before the crash', { timeout: 10_000 });
      await expect
        .poll(() => reopened.evaluate(keptCopiesOfUntitled), { timeout: 15_000 })
        .toEqual([]);
      await reopened.close();
    }, [
      () => deleteBrainPath(workerServer.baseURL, 'file', 'untitled.md'),
      () => deleteBrainPath(workerServer.baseURL, 'file', 'untitled-2.md'),
    ]);
  });
});
