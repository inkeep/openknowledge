import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import {
  dragTreeRowToEmptyRootArea,
  expect,
  isBrainMutationResponse,
  routeBrainMutation,
  test,
} from './_helpers';
import { brainFileActions } from './_helpers/brain-mutation-requests.ts';

const FOLDER = 'zz-trash-trip';
const PAGE = 'zz-undo-page';
const RENAMED = 'zz-undo-renamed';
const TRIP = 'zz-undo-trip';
const INNER = 'zz-undo-inner';
const NUDGE = 'zz-undo-nudge';
const CREATED = 'zz-undo-new';

interface TrashEntry {
  readonly kind: string;
  readonly path: string;
}

function sidebarTreeItem(page: Page, name: string) {
  return page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name, exact: true });
}

function sidebarRowAt(page: Page, treePath: string) {
  return page
    .locator('[data-slot="sidebar-container"]')
    .locator(`[role="treeitem"][data-item-path="${treePath}"]`);
}

function toast(page: Page, text: string) {
  return page
    .locator('[data-slot="toast-viewport"] [data-slot="notice-card"]')
    .filter({ hasText: text });
}

async function recordNoticeTitles(page: Page): Promise<() => Promise<string[]>> {
  const titles = await page.evaluateHandle(() => {
    const seen = new Map<Element, string>();
    new MutationObserver(() => {
      for (const title of document.querySelectorAll(
        '[data-slot="toast-viewport"] [data-slot="notice-title"]',
      ))
        if (!seen.has(title)) seen.set(title, title.textContent ?? '');
    }).observe(document.body, { childList: true, subtree: true });
    return seen;
  });
  return () => titles.evaluate((seen) => [...seen.values()]);
}

function leafHeading(page: Page) {
  return page.getByRole('main').getByRole('heading', { name: 'Leaf', exact: true });
}

async function pressOutsideTextFields(page: Page, chord: string): Promise<void> {
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(chord);
}

async function listTrash(baseURL: string): Promise<readonly TrashEntry[]> {
  const listed = (await (
    await fetch(`${baseURL}/v1/brains/local/trash?limit=100`, {
      headers: { 'openknowledge-connection-type': 'browser' },
    })
  ).json()) as {
    items: TrashEntry[];
  };
  return listed.items;
}

async function removeAndEmptyTrash(
  baseURL: string,
  targets: readonly { kind: 'file' | 'folder'; path: string }[],
): Promise<void> {
  for (const target of targets) {
    await brainFileActions(baseURL).delete(target);
  }
  await fetch(`${baseURL}/v1/brains/local/trash`, {
    method: 'DELETE',
    headers: { 'openknowledge-connection-type': 'browser', 'Content-Type': 'application/json' },
  });
}

async function deleteFolderFromSidebar(page: Page): Promise<string> {
  await sidebarTreeItem(page, FOLDER).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Move to Trash$/ }).click({ timeout: 5_000 });
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('the Trash in brain settings for 30 days');
  await expect(dialog).not.toContainText('cannot be undone');
  const deleted = page.waitForResponse(isBrainMutationResponse('delete-path'));
  await dialog.getByRole('button', { name: /^Move to Trash$/ }).click();
  const response = await deleted;
  expect(response.status(), await response.text()).toBe(200);
  const body = (await response.json()) as {
    trashEntryId?: string;
    trashEntry?: { id: string } | null;
  };
  const trashEntryId = body.trashEntryId ?? body.trashEntry?.id;
  expect(trashEntryId).toEqual(expect.any(String));
  await expect(sidebarTreeItem(page, FOLDER)).toHaveCount(0, { timeout: 10_000 });
  return trashEntryId as string;
}

test('a folder deleted from the sidebar and a page created there go to the trash and come back with Cmd/Ctrl+Z and Shift+Cmd/Ctrl+Z', async ({
  page,
  workerServer,
}) => {
  const folder = join(workerServer.contentDir, FOLDER);
  const created = join(workerServer.contentDir, `${CREATED}.md`);
  const map = randomBytes(4096);
  await mkdir(join(folder, 'photos'), { recursive: true });
  await writeFile(join(folder, 'notes.md'), '# Trip notes\n\n![Map](map.png)\n');
  await writeFile(join(folder, 'map.png'), map);
  await writeFile(join(folder, 'photos/beach.jpg'), randomBytes(10_000));
  await removeAndEmptyTrash(workerServer.baseURL, []);

  try {
    await page.goto('/');
    await expect(sidebarTreeItem(page, FOLDER)).toBeVisible({ timeout: 20_000 });

    await deleteFolderFromSidebar(page);
    expect(existsSync(folder)).toBe(false);
    const deleted = toast(page, `Moved ${FOLDER}/ to the Trash`);
    await expect(deleted).toBeVisible();
    await expect(deleted.getByRole('button', { name: 'Undo' })).toBeVisible();

    await pressOutsideTextFields(page, 'ControlOrMeta+z');
    await expect(sidebarTreeItem(page, FOLDER)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => existsSync(join(folder, 'notes.md')), { timeout: 15_000 }).toBe(true);
    expect(await readFile(join(folder, 'map.png'))).toEqual(map);
    await expect(toast(page, `Restored ${FOLDER}/`)).toBeVisible();

    await page
      .getByTestId('sidebar-toolbar')
      .getByRole('button', { name: 'New file', exact: true })
      .click();
    const input = page.getByRole('textbox', { name: /rename Untitled\.md/i });
    await input.fill(CREATED);
    await input.press('Enter');
    await expect(sidebarTreeItem(page, `${CREATED}.md`)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => existsSync(created)).toBe(true);
    await expect(page.locator(`[data-ok-activity-host="${CREATED}.md"] .ProseMirror`)).toBeFocused({
      timeout: 15_000,
    });

    await pressOutsideTextFields(page, 'ControlOrMeta+z');
    await expect(sidebarTreeItem(page, `${CREATED}.md`)).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(() => existsSync(created), { timeout: 15_000 }).toBe(false);
    await expect(toast(page, `Undid creation of ${CREATED}.md`)).toBeVisible();
    expect(await listTrash(workerServer.baseURL)).toContainEqual(
      expect.objectContaining({
        kind: 'document',
        path: `${CREATED}.md`,
      }),
    );

    await pressOutsideTextFields(page, 'ControlOrMeta+Shift+z');
    await expect(sidebarTreeItem(page, `${CREATED}.md`)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => existsSync(created), { timeout: 15_000 }).toBe(true);
    await expect(toast(page, `Redid creation of ${CREATED}.md`)).toBeVisible();
    expect(await listTrash(workerServer.baseURL)).not.toContainEqual(
      expect.objectContaining({ path: `${CREATED}.md` }),
    );
  } finally {
    await removeAndEmptyTrash(workerServer.baseURL, [
      ...(existsSync(folder) ? [{ kind: 'folder' as const, path: FOLDER }] : []),
      { kind: 'file', path: `${CREATED}.md` },
    ]);
  }
});

test('a rename and a drag move in the sidebar undo with Cmd/Ctrl+Z, the rename redoes with Shift+Cmd/Ctrl+Z, and the open page goes with its folder', async ({
  page,
  workerServer,
}) => {
  const root = workerServer.contentDir;
  await mkdir(join(root, TRIP, INNER), { recursive: true });
  await writeFile(join(root, TRIP, INNER, 'leaf.md'), '# Leaf\n');
  await writeFile(join(root, `${PAGE}.md`), '# Page\n');

  try {
    await page.goto('/');
    await expect(sidebarTreeItem(page, `${PAGE}.md`)).toBeVisible({ timeout: 20_000 });

    const { promise: renameHeld, resolve: releaseRename } = Promise.withResolvers<void>();
    const { promise: renameSent, resolve: markRenameSent } = Promise.withResolvers<void>();
    await routeBrainMutation(
      page,
      'rename-path',
      async (route) => {
        const response = await route.fetch();
        markRenameSent();
        await renameHeld;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    await sidebarTreeItem(page, `${PAGE}.md`).click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Rename/ }).click({ timeout: 5_000 });
    const input = page.getByRole('textbox', { name: new RegExp(`rename ${PAGE}\\.md`, 'i') });
    await input.fill(RENAMED);
    await input.press('Enter');
    await renameSent;
    await expect(sidebarTreeItem(page, `${RENAMED}.md`)).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => existsSync(join(root, `${RENAMED}.md`)), { timeout: 15_000 })
      .toBe(true);

    await pressOutsideTextFields(page, 'ControlOrMeta+z');
    releaseRename();
    await expect(sidebarTreeItem(page, `${PAGE}.md`)).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => existsSync(join(root, `${PAGE}.md`)), { timeout: 15_000 }).toBe(true);
    await expect
      .poll(() => existsSync(join(root, `${RENAMED}.md`)), { timeout: 15_000 })
      .toBe(false);
    await expect(toast(page, `Undid rename of ${PAGE}.md`)).toBeVisible();

    await pressOutsideTextFields(page, 'ControlOrMeta+Shift+z');
    await expect(sidebarTreeItem(page, `${RENAMED}.md`)).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => existsSync(join(root, `${RENAMED}.md`)), { timeout: 15_000 })
      .toBe(true);
    await expect.poll(() => existsSync(join(root, `${PAGE}.md`)), { timeout: 15_000 }).toBe(false);
    await expect(toast(page, `Redid rename of ${PAGE}.md`)).toBeVisible();

    await sidebarTreeItem(page, TRIP).click();
    await sidebarTreeItem(page, INNER).click();
    await sidebarTreeItem(page, 'leaf.md').dblclick();
    await expect(page).toHaveURL(new RegExp(`#/${TRIP}/${INNER}/leaf\\.md$`));
    await expect(leafHeading(page)).toBeVisible();
    await dragTreeRowToEmptyRootArea(page, `${TRIP}/${INNER}`, true);
    await expect
      .poll(() => existsSync(join(root, INNER, 'leaf.md')), { timeout: 15_000 })
      .toBe(true);
    await expect(sidebarRowAt(page, `${INNER}/`)).toBeVisible({ timeout: 10_000 });
    await expect(page).toHaveURL(new RegExp(`#/${INNER}/leaf\\.md$`));
    await expect(leafHeading(page)).toBeVisible();

    const { promise: undoHeld, resolve: releaseUndo } = Promise.withResolvers<void>();
    const { promise: undoSent, resolve: markUndoSent } = Promise.withResolvers<void>();
    await routeBrainMutation(
      page,
      'rename-path',
      async (route) => {
        markUndoSent();
        await undoHeld;
        await route.continue();
      },
      { times: 1 },
    );
    await pressOutsideTextFields(page, 'ControlOrMeta+z');
    await undoSent;
    await expect(sidebarRowAt(page, `${TRIP}/${INNER}/`)).toBeVisible({ timeout: 10_000 });
    await writeFile(join(root, `${NUDGE}.md`), '# Nudge\n');
    await expect(sidebarTreeItem(page, `${NUDGE}.md`)).toBeVisible({ timeout: 15_000 });
    releaseUndo();
    await expect
      .poll(() => existsSync(join(root, TRIP, INNER, 'leaf.md')), { timeout: 15_000 })
      .toBe(true);
    await expect.poll(() => existsSync(join(root, INNER)), { timeout: 15_000 }).toBe(false);
    await expect(toast(page, `Undid move of ${INNER}/`)).toBeVisible();
    await expect(sidebarRowAt(page, `${TRIP}/${INNER}/`)).toBeVisible({ timeout: 10_000 });
    await expect(sidebarRowAt(page, `${INNER}/`)).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`#/${TRIP}/${INNER}/leaf\\.md$`));
    const tabs = page.locator('[data-editor-tab-sortable]');
    const openTabs = await tabs.count();

    await page.reload();
    await expect(page).toHaveURL(new RegExp(`#/${TRIP}/${INNER}/leaf\\.md$`));
    await expect(leafHeading(page)).toBeVisible();
    await expect(sidebarTreeItem(page, 'leaf.md')).toHaveAttribute('aria-selected', 'true');
    await expect(
      page
        .locator('[data-active-tab="true"]')
        .getByRole('button', { name: `${TRIP}/${INNER}/leaf.md`, exact: true }),
    ).toBeVisible();
    await expect(tabs).toHaveCount(openTabs);
  } finally {
    await removeAndEmptyTrash(workerServer.baseURL, [
      { kind: 'file', path: `${PAGE}.md` },
      { kind: 'file', path: `${RENAMED}.md` },
      { kind: 'folder', path: TRIP },
      { kind: 'folder', path: INNER },
      { kind: 'file', path: NUDGE },
    ]);
  }
});

test('Back to a page in a folder just trashed here leaves only the Trash notice', async ({
  page,
  api,
  workerServer,
}) => {
  await api.seedDocs([
    { name: PAGE, markdown: '# Page\n' },
    { name: `${FOLDER}/leaf`, markdown: '# Leaf\n' },
  ]);
  await page.goto(`/#/${PAGE}.md`);
  await sidebarTreeItem(page, FOLDER).click();
  await sidebarTreeItem(page, 'leaf.md').dblclick();
  await expect(leafHeading(page)).toBeVisible();
  const noticesSoFar = await recordNoticeTitles(page);
  await deleteFolderFromSidebar(page);
  await expect.poll(noticesSoFar).toEqual([`Moved ${FOLDER}/ to the Trash`]);
  await expect(page).toHaveURL(`/#/${PAGE}.md`);

  const returning = page.waitForURL(`/#/${FOLDER}/leaf.md`);
  await page.goBack();
  await returning;
  await expect(page).toHaveURL(`/#/${PAGE}.md`);

  await pressOutsideTextFields(page, 'ControlOrMeta+z');
  await expect(sidebarTreeItem(page, FOLDER)).toBeVisible();
  await page.goto(`/#/${FOLDER}/leaf.md`);
  await expect(leafHeading(page)).toBeVisible();
  await brainFileActions(workerServer.baseURL).delete({ kind: 'file', path: `${FOLDER}/leaf.md` });
  await expect
    .poll(noticesSoFar)
    .toEqual([
      `Moved ${FOLDER}/ to the Trash`,
      `Restored ${FOLDER}/`,
      'Closed leaf.md because it was deleted elsewhere.',
    ]);
});
