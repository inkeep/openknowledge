import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './_helpers';

const ownedContentPaths: string[] = [];

test.afterEach(() => {
  for (const path of ownedContentPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function uniqueStamp(): string {
  return `${Date.now().toString(36)}${Math.floor(Math.random() * 1e8).toString(36)}`;
}

function fileRow(page: Page, filename: string) {
  return page.getByRole('treeitem', {
    name: new RegExp(`^${RegExp.escape(filename)}(?:\\s|$)`),
  });
}

function folderRow(page: Page, folderName: string) {
  return page.getByRole('treeitem', {
    name: new RegExp(`^${RegExp.escape(folderName)}/?(?:\\s|$)`),
  });
}

async function expandFolder(page: Page, folderName: string): Promise<void> {
  const row = folderRow(page, folderName);
  await expect(row).toHaveAttribute('aria-expanded', 'false');
  await row.focus();
  await row.press('ArrowRight');
  await expect(row).toHaveAttribute('aria-expanded', 'true');
}

test('folder containing same-name .md and .mdx lists and edits both independently', async ({
  page,
  workerServer,
}) => {
  const stamp = uniqueStamp();
  const folder = `showall-dupe-${stamp}`;
  const stem = `foo-${stamp}`;
  const mdxSentinel = `edited-mdx-${stamp}`;
  const mdPath = join(workerServer.contentDir, folder, `${stem}.md`);
  const mdxPath = join(workerServer.contentDir, folder, `${stem}.mdx`);

  ownedContentPaths.push(join(workerServer.contentDir, folder));
  mkdirSync(join(workerServer.contentDir, folder), { recursive: true });
  writeFileSync(mdPath, '# Markdown sibling\n', 'utf-8');
  writeFileSync(mdxPath, '# MDX sibling\n', 'utf-8');
  const mdBytes = readFileSync(mdPath);

  await page.goto('/');
  await page.waitForLoadState('domcontentloaded');

  await expect(folderRow(page, folder)).toBeVisible({ timeout: 15_000 });
  await expandFolder(page, folder);

  const mdRow = fileRow(page, `${stem}.md`);
  const mdxRow = fileRow(page, `${stem}.mdx`);
  await expect(mdRow).toHaveCount(1);
  await expect(mdxRow).toHaveCount(1);
  await mdxRow.click();
  await expect(page.locator('.ProseMirror', { hasText: 'MDX sibling' })).toBeVisible({
    timeout: 30_000,
  });
  const editor = page.locator('.ProseMirror').first();
  await editor.click();
  await page.keyboard.insertText(`\n${mdxSentinel}`);
  await expect(editor).toContainText(mdxSentinel);
  await expect
    .poll(() => readFileSync(mdxPath, 'utf-8'), { timeout: 15_000 })
    .toContain(mdxSentinel);
  expect(readFileSync(mdPath)).toEqual(mdBytes);

  await mdRow.click();
  await expect(page.locator('.ProseMirror', { hasText: 'Markdown sibling' })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.locator('[data-slot="sidebar-container"]')).toBeVisible();
});
