import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './_helpers';

const DOC_CM_CONTENT = '[data-text-doc-editor] .cm-content';
const TEXT_VIEWER = '[data-text-viewer][data-text-viewer-state="loaded"]';

const assetHash = (assetPath: string) =>
  `/#/__asset__/${assetPath.split('/').map(encodeURIComponent).join('/')}`;
const docHash = (path: string) => `#/${path}`;

const CLEANUP_PATHS = [
  'prd-9613-settings.json',
  'prd-9613-plain.json',
  'prd-9613-sidebar.json',
  'prd-9613-dot.png',
] as const;

async function expectDocumentEditor(page: Page) {
  await expect(page.locator(`${DOC_CM_CONTENT}:visible`)).toContainText('"title"', {
    timeout: 20_000,
  });
}

test.describe('PRD-9613 a file link to a listed document opens the document', () => {
  test.beforeEach(async ({ workerServer }) => {
    writeFileSync(
      join(workerServer.contentDir, 'prd-9613-settings.json'),
      '{\n  "title": "settings"\n}\n',
      'utf-8',
    );
  });

  test.afterEach(({ workerServer }) => {
    for (const rel of CLEANUP_PATHS) {
      rmSync(join(workerServer.contentDir, rel), { force: true });
    }
  });

  test('a cold load of the old asset deep link lands on the document editor', async ({ page }) => {
    await page.goto(assetHash('prd-9613-settings.json'));
    await expect(page).toHaveURL(/#\/prd-9613-settings\.json$/, { timeout: 20_000 });
    await expectDocumentEditor(page);
    await expect(page.locator(TEXT_VIEWER)).toHaveCount(0);
  });

  test('a warm hash change to the old asset deep link lands on the document editor', async ({
    page,
  }) => {
    await page.goto(docHash('prd-9613-settings.json'));
    await expect(page.locator(DOC_CM_CONTENT).first()).toBeVisible({ timeout: 20_000 });
    await page.evaluate(() => {
      window.location.hash = '#/__asset__/prd-9613-settings.json';
    });
    await expect(page).toHaveURL(/#\/prd-9613-settings\.json$/, { timeout: 20_000 });
    await expectDocumentEditor(page);
  });

  test('an asset link to another json lands on its document editor too', async ({
    page,
    workerServer,
  }) => {
    writeFileSync(join(workerServer.contentDir, 'prd-9613-plain.json'), '{"name":"x"}\n');
    await page.goto(docHash('prd-9613-settings.json'));
    await expect(page.locator(DOC_CM_CONTENT).first()).toBeVisible({ timeout: 20_000 });
    await page.evaluate(() => {
      window.location.hash = '#/__asset__/prd-9613-plain.json';
    });
    await expect(page).toHaveURL(/#\/prd-9613-plain\.json$/, { timeout: 20_000 });
    await expect(page.locator(`${DOC_CM_CONTENT}:visible`)).toContainText('"name"', {
      timeout: 20_000,
    });
  });

  test('opening a json file from the sidebar opens its document', async ({
    page,
    workerServer,
  }) => {
    writeFileSync(join(workerServer.contentDir, 'prd-9613-sidebar.json'), '{"name":"x"}\n');
    await page.goto(docHash('prd-9613-settings.json'));
    await expect(page.locator(DOC_CM_CONTENT).first()).toBeVisible({ timeout: 20_000 });
    const row = page
      .locator('[data-slot="sidebar-container"]')
      .getByRole('treeitem', { name: /prd-9613-sidebar/ });
    await expect(row).toBeVisible({ timeout: 20_000 });
    await row.click();
    await expect(page).toHaveURL(/#\/prd-9613-sidebar\.json$/, { timeout: 20_000 });
    await expect(page.locator(DOC_CM_CONTENT)).toContainText('"name"', { timeout: 20_000 });
  });

  test('an asset link to a real image asset keeps the image preview', async ({
    page,
    workerServer,
  }) => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    writeFileSync(join(workerServer.contentDir, 'prd-9613-dot.png'), png);
    await page.goto(docHash('prd-9613-settings.json'));
    await expect(page.locator(DOC_CM_CONTENT).first()).toBeVisible({ timeout: 20_000 });
    await page.evaluate(() => {
      window.location.hash = '#/__asset__/prd-9613-dot.png';
    });
    await expect(page).toHaveURL(/#\/__asset__\/prd-9613-dot\.png$/, { timeout: 20_000 });
    await expect(page.locator('img[src*="prd-9613-dot.png"]').first()).toBeVisible({
      timeout: 20_000,
    });
  });
});
