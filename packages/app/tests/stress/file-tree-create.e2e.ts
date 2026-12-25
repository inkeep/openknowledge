import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { withCleanup } from '../with-cleanup.test-helper';
import { createPngBuffer, deleteBrainPath, expect, expectActiveEditorTab, test } from './_helpers';

test.use({ workerServerEnv: { OK_TEST_PRODUCTION_SHELL: '1' } });

type DeleteKind = 'file' | 'folder';

async function deletePathIfExists(baseURL: string, kind: DeleteKind, path: string): Promise<void> {
  await deleteBrainPath(baseURL, kind, path);
}

function sidebarTreeItem(page: Page, name: string) {
  return page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name, exact: true });
}

function editorTabButton(page: Page, name: string) {
  return page.getByRole('main').getByRole('button', { name, exact: true });
}

test('files made in the sidebar are on disk with what was typed in them, and stay after a reload', async ({
  page,
  api,
  workerServer,
}) => {
  const id = randomUUID().slice(0, 8);
  const start = `start-${id}.md`;
  const plan = `plan-${id}`;
  const memo = `memo-${id}`;
  const photo = `photo-${id}`;
  const teammate = `aaa-${id}`;
  const pixels = createPngBuffer(id);
  const onDisk = (path: string) => join(workerServer.contentDir, path);
  const textOnDisk = (path: string) =>
    existsSync(onDisk(path)) ? readFileSync(onDisk(path), 'utf8') : null;
  const tab = (name: string) => editorTabButton(page, name);
  const nameField = page.getByRole('textbox', { name: /^Rename / });
  const editorOf = (path: string) =>
    page.locator(`[data-ok-activity-host="${path}"] .ProseMirror[contenteditable="true"]`);
  const typeInto = async (path: string, text: string) => {
    await expect(editorOf(path)).toBeFocused();
    await page.keyboard.type(text);
    await expect.poll(() => textOnDisk(path)).toBe(`${text}\n`);
  };

  await api.createPage(start);
  writeFileSync(onDisk(`${photo}.png`), pixels);
  await withCleanup(async () => {
    await page.goto(`/#/${start}`);
    await expect(sidebarTreeItem(page, `${photo}.png`)).toBeVisible();

    await page.getByRole('button', { name: 'New file', exact: true }).click();
    await expect(nameField).toBeFocused();
    await page.keyboard.type('plan-');
    await api.createPage(`${teammate}/child.md`);
    await expect(sidebarTreeItem(page, teammate)).toBeVisible();
    await page.keyboard.type(id);
    await expect(nameField).toHaveValue(`${plan}.md`);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`#/${plan}\\.md$`));
    await typeInto(`${plan}.md`, 'The plan');

    await page.getByRole('button', { name: 'New file', exact: true }).click();
    await expect(nameField).toBeFocused();
    await page.keyboard.type(memo);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`#/${memo}\\.md$`));
    await typeInto(`${memo}.md`, 'The memo');

    await page.getByRole('button', { name: 'New folder', exact: true }).click();
    await expect(nameField).toBeFocused();
    await page.keyboard.type(plan);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`#/${plan}/$`));
    await expectActiveEditorTab(page, `${plan}/`);
    await expect.poll(() => existsSync(onDisk(plan)) && readdirSync(onDisk(plan))).toEqual([]);
    expect(existsSync(onDisk('New Folder'))).toBe(false);

    for (const copy of [`${photo} copy.png`, `${photo} copy 2.png`]) {
      await sidebarTreeItem(page, `${photo}.png`).click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Duplicate', exact: true }).click();
      await expect(sidebarTreeItem(page, copy)).toHaveAttribute('aria-selected', 'true');
      await expect(page).toHaveURL(new RegExp(`#/__asset__/${encodeURIComponent(copy)}$`));
      expect(readFileSync(onDisk(copy))).toEqual(pixels);
    }
    expect(
      readdirSync(workerServer.contentDir).filter((name) => name.startsWith(photo)),
    ).toHaveLength(3);

    await page.reload();
    const made = [`${plan}.md`, plan, `${memo}.md`, `${photo} copy.png`, `${photo} copy 2.png`];
    for (const name of made) await expect(sidebarTreeItem(page, name)).toBeVisible();
    await sidebarTreeItem(page, `${plan}.md`).click();
    await expect(page).toHaveURL(new RegExp(`#/${plan}\\.md$`));
    await expect(editorOf(`${plan}.md`)).toHaveText('The plan');
    await expectActiveEditorTab(page, `${plan}.md`);
    await expect(tab(`${memo}.md`)).toBeVisible();

    await sidebarTreeItem(page, plan).click();
    await expect(page).toHaveURL(new RegExp(`#/${plan}/$`));
    await expectActiveEditorTab(page, `${plan}/`);
    for (const name of made.slice(2))
      await sidebarTreeItem(page, name).click({ modifiers: ['ControlOrMeta'] });
    for (const name of made.slice(1))
      await expect(sidebarTreeItem(page, name)).toHaveAttribute('aria-selected', 'true');
    await sidebarTreeItem(page, `${memo}.md`).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Move 4 items to the Trash', exact: true }).click();
    await page
      .getByRole('alertdialog', { name: 'Move selected items to the Trash' })
      .getByRole('button', { name: 'Move to Trash', exact: true })
      .click();
    for (const name of made.slice(1)) {
      await expect(sidebarTreeItem(page, name)).toHaveCount(0);
      await expect.poll(() => existsSync(onDisk(name))).toBe(false);
    }
    await expect(tab(`${plan}/`)).toHaveCount(0);
    await expect(tab(`${memo}.md`)).toHaveCount(0);
    await expect(sidebarTreeItem(page, `${plan}.md`)).toBeVisible();
    expect(textOnDisk(`${plan}.md`)).toBe('The plan\n');
  }, [
    ...[start, `${plan}.md`, `${memo}.md`].map(
      (path) => () => deletePathIfExists(workerServer.baseURL, 'file', path),
    ),
    ...[plan, teammate].map(
      (path) => () => deletePathIfExists(workerServer.baseURL, 'folder', path),
    ),
    async () => {
      for (const name of [`${photo}.png`, `${photo} copy.png`, `${photo} copy 2.png`])
        rmSync(onDisk(name), { force: true });
    },
  ]);
});
