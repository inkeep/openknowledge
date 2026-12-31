import { act } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { cdp, type Locator, page, userEvent } from 'vitest/browser';
import { deepActiveElement } from '@/lib/focus-return';
import { browserPoint } from '@/test-utils/chromium-touch.test-helper';
import { folderItem } from '@/test-utils/file-items.test-helper';
import {
  advanceTime,
  framesPassed,
  useControlledTime,
} from '../../tests/foundation/controlled-time.test-helper';
import { filesSidebar, openCloudBrainWindow } from './cloud-brain-window.test-helper';
import {
  sidebarBrainMenuButton,
  sidebarBrainNames,
  sidebarBrainRow,
  sidebarBrainRowLocator,
} from './shell-brain-tree.test-helper';
import { openWorkspaceSidebar, workspaceSidebar } from './shell-rail.test-helper';

const LONG_PRESS_MS = 600;

const ROADMAP = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c61',
  name: 'Roadmap',
  alias: 'roadmap',
  pages: ['launch-plan.md', 'notes.md', 'overview.md'],
};
const LAUNCH = {
  brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c62',
  name: 'Launch',
  alias: 'launch',
  pages: ['checklist.md', 'press.md'],
};

beforeEach(async () => {
  await page.viewport(1600, 900);
});

const searchButton = filesSidebar.getByRole('button', { name: 'Search files', exact: true });
const searchField = filesSidebar.getByRole('textbox', { name: 'Search files', exact: true });
const rowMenu = page.getByRole('menu');
const fileRow = (name: string) => filesSidebar.getByRole('treeitem', { name, exact: true });

function shownFiles(): (string | null)[] {
  return filesSidebar
    .getByRole('treeitem')
    .elements()
    .map((row) => row.getAttribute('data-item-path'));
}

async function filterFiles(name: string): Promise<void> {
  await searchButton.click();
  await expect.element(searchField).toBeVisible();
  await expect.poll(deepActiveElement).toBe(searchField.element());
  await userEvent.keyboard(name);
  await expect.poll(shownFiles).toEqual([`${name}.md`]);
}

async function openFileMenu(name: string): Promise<void> {
  await fileRow(`${name}.md`).hover();
  await filesSidebar.getByRole('button', { name: 'Options', exact: true }).click();
  await expect.element(rowMenu).toHaveFocus();
}

async function expectSearchClosed(files: readonly string[]): Promise<void> {
  await expect.element(rowMenu).not.toBeInTheDocument();
  await expect.element(searchField).not.toBeInTheDocument();
  await expect.poll(shownFiles).toEqual(files);
}

let fingersDown = 0;

afterEach(async () => {
  if (fingersDown > 0) await touch('touchEnd');
});

function pointOn(target: Locator, along = 0.5) {
  const box = target.element().getBoundingClientRect();
  return browserPoint(box.left + box.width * along, box.top + box.height / 2);
}

async function touch(
  type: 'touchStart' | 'touchMove' | 'touchEnd',
  ...points: readonly { readonly x: number; readonly y: number }[]
): Promise<void> {
  fingersDown = points.length;
  await cdp().send('Input.dispatchTouchEvent', {
    type,
    touchPoints: points.map((point, id) => ({ id, ...point })),
  });
}

test('a file row menu keeps the typed search under it while a folder is still being read, and Escape brings back every file', async () => {
  const { fake } = await openCloudBrainWindow({
    ...ROADMAP,
    pages: [...ROADMAP.pages, 'archive/2025/old.md'],
  });
  const folderRead = fake.hold('brains.files.list', {
    only: ({ params }) => params.folderId === folderItem('archive/2025').id,
  });
  onTestFinished(folderRead.release);
  const everyFile = ['archive/', ...ROADMAP.pages];
  await expect.poll(shownFiles).toEqual(everyFile);
  const searchingFolders = filesSidebar.getByText('Searching all folders…', { exact: true });

  await filterFiles('notes');
  await openFileMenu('notes');
  const menu = rowMenu.element();
  await expect.element(searchField).toHaveValue('notes');
  expect(shownFiles()).toEqual(['notes.md']);
  await expect.element(searchingFolders).toBeInTheDocument();

  await folderRead.reached;
  folderRead.release();
  await expect.element(searchingFolders).not.toBeInTheDocument();
  expect(rowMenu.element()).toBe(menu);
  await expect.element(rowMenu).toHaveFocus();
  await expect.element(searchField).toHaveValue('notes');
  expect(shownFiles()).toEqual(['notes.md']);

  await userEvent.keyboard('{Escape}');
  await expectSearchClosed(everyFile);
});

test('Search files pressed over an open file row menu starts a fresh search that keeps the first key, and a second finger during the press leaves every file listed', async () => {
  await openCloudBrainWindow(ROADMAP);
  await filterFiles('notes');
  await openFileMenu('notes');

  const left = { ...pointOn(searchButton), button: 'left', clickCount: 1 } as const;
  const key = { key: 'l', code: 'KeyL', windowsVirtualKeyCode: 76 } as const;
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...pointOn(searchButton) });
  await cdp().send('Input.dispatchMouseEvent', { type: 'mousePressed', ...left, buttons: 1 });
  await Promise.all([
    cdp().send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...left, buttons: 0 }),
    cdp().send('Input.dispatchKeyEvent', { type: 'keyDown', ...key, text: 'l' }),
  ]);
  await cdp().send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });

  await expect.element(rowMenu).not.toBeInTheDocument();
  await expect.element(searchField).toHaveValue('l');
  await userEvent.keyboard('aunch-plan');
  await expect.poll(shownFiles).toEqual(['launch-plan.md']);

  await openFileMenu('launch-plan');
  const onSearch = pointOn(searchButton);
  await touch('touchStart', onSearch);
  await expectSearchClosed(ROADMAP.pages);
  await touch('touchStart', onSearch, pointOn(page.getByRole('main')));
  await touch('touchEnd');
  await expectSearchClosed(ROADMAP.pages);

  await searchButton.click();
  await expect.element(searchField).toHaveValue('');
});

function emptySidebarPoint() {
  const content = filesSidebar.element().querySelector('[data-slot="sidebar-content"]');
  const tree = content?.querySelector('file-tree-container');
  if (content == null || tree == null) throw new Error('no Files tree in the sidebar');
  const { left, width, bottom } = content.getBoundingClientRect();
  const x = left + width / 2;
  for (let y = tree.getBoundingClientRect().bottom + 8; y < bottom - 8; y += 4) {
    const at = document.elementFromPoint(x, y);
    if (at !== null && content.contains(at) && !at.closest('file-tree-container, button, a'))
      return browserPoint(x, y);
  }
  throw new Error('no empty space below the Files tree');
}

test('a long press on empty Files space or the brain heading opens the sidebar menu, and one on Search files or with a second finger does not', async () => {
  await openCloudBrainWindow(ROADMAP);
  const newFile = page.getByTestId('empty-space-menu-new-file');
  const blank = emptySidebarPoint();
  const heading = pointOn(filesSidebar.getByRole('button', { name: ROADMAP.name, exact: true }));
  const onSearch = pointOn(searchButton);
  useControlledTime();
  const expectMenuFrom = async (point: typeof blank, place: string) => {
    let followUpClickPrevented: boolean | undefined;
    window.addEventListener(
      'touchend',
      (event) => {
        followUpClickPrevented = event.defaultPrevented;
      },
      { once: true },
    );
    await touch('touchStart', point);
    await advanceTime(LONG_PRESS_MS);
    await expect.element(newFile, { message: `held on ${place}` }).toBeVisible();
    await touch('touchEnd');
    expect(followUpClickPrevented, `let go on ${place}`).toBe(true);
    await advanceTime(LONG_PRESS_MS);
    await expect.element(newFile, { message: `let go on ${place}` }).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(newFile).not.toBeInTheDocument();
  };

  await expectMenuFrom(blank, 'empty space');

  await touch('touchStart', blank);
  await touch('touchStart', blank, onSearch);
  await advanceTime(LONG_PRESS_MS);
  expect(newFile.query(), 'after a second finger').toBeNull();
  await touch('touchEnd');

  await touch('touchStart', onSearch);
  await advanceTime(LONG_PRESS_MS);
  expect(newFile.query(), 'after a long press on Search files').toBeNull();
  await touch('touchEnd');

  await expectMenuFrom(heading, 'the brain heading');
});

async function expectBothBrainsListed(): Promise<void> {
  await expect.poll(() => sidebarBrainNames().toSorted()).toEqual([LAUNCH.name, ROADMAP.name]);
}

async function findBrain(query: string): Promise<void> {
  await workspaceSidebar.getByText('Brains', { exact: true }).hover();
  await findButton.click();
  const field = workspaceSidebar.getByRole('textbox', { name: 'Find a brain', exact: true });
  await expect.element(field).toBeVisible();
  await expect.poll(deepActiveElement).toBe(field.element());
  await userEvent.keyboard(query);
}

async function openBrainMenu(name: string): Promise<void> {
  await sidebarBrainRowLocator(name).hover();
  await expect.poll(sidebarBrainMenuButton).toBeVisible();
  await userEvent.click(sidebarBrainMenuButton());
  await expect.element(rowMenu).toHaveFocus();
}

const findButton = workspaceSidebar.getByRole('button', { name: 'Find a brain', exact: true });

test('a brain search goes on in its field when Files is redrawn beside it after a tablet was turned while writing', async ({
  signal,
}) => {
  await page.viewport(440, 763);
  await openCloudBrainWindow(ROADMAP, LAUNCH);
  await page.getByRole('button', { name: /^Show Files/ }).click();
  await fileRow('notes.md').click();
  const written = page.getByRole('textbox', { name: 'Page content', exact: true });
  await written.click();
  await expect.element(written).toHaveFocus();
  await page.viewport(1024, 768);
  await expect.element(fileRow('notes.md')).toBeVisible();
  await framesPassed(signal);

  await openWorkspaceSidebar();
  await findBrain('Lau');
  await page.viewport(1024, 600);
  await framesPassed(signal);
  await expect.element(filesSidebar).not.toHaveAttribute('inert');
  await userEvent.keyboard('nch');

  await expect
    .element(workspaceSidebar.getByRole('textbox', { name: 'Find a brain', exact: true }))
    .toHaveValue('Launch');
});

test('a row menu in one list closes the search in the other', async () => {
  await openCloudBrainWindow(ROADMAP, LAUNCH);
  await openWorkspaceSidebar();

  await filterFiles('notes');
  await openBrainMenu(LAUNCH.name);
  await expect.element(searchField).not.toBeInTheDocument();
  await expect.poll(shownFiles).toEqual(ROADMAP.pages);
  await expect.element(rowMenu).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await searchButton.click();
  await expect.element(searchField).toHaveValue('');

  await findBrain(LAUNCH.name);
  await expect.poll(sidebarBrainNames).toEqual([LAUNCH.name]);
  await openFileMenu('notes');
  await expect.element(findButton).toHaveAttribute('aria-pressed', 'false');
  await expectBothBrainsListed();
  await expect.element(rowMenu).toHaveFocus();
});

test('a touch drag of a file closes an open brain row menu and Find as it starts, and leaves them closed', async () => {
  await openCloudBrainWindow(ROADMAP, LAUNCH);
  await openWorkspaceSidebar();
  await findBrain(LAUNCH.name);
  await expect.poll(sidebarBrainNames).toEqual([LAUNCH.name]);
  await openBrainMenu(LAUNCH.name);
  const file = fileRow('notes.md').element();
  const start = pointOn(fileRow('notes.md'));

  useControlledTime();
  await touch('touchStart', start);
  await expect.element(rowMenu).not.toBeInTheDocument();
  await expectBothBrainsListed();
  await advanceTime(LONG_PRESS_MS);
  await expect.poll(() => getComputedStyle(file).touchAction, { message: 'the drag' }).toBe('none');
  await touch('touchMove', { x: start.x + 36, y: start.y });
  await touch('touchMove', start);
  await touch('touchEnd');

  await expectBothBrainsListed();
  await expect.element(findButton).toHaveAttribute('aria-pressed', 'false');
  await expect.element(rowMenu).not.toBeInTheDocument();
});

test('a brain clicked after an Enter that found nothing keeps the focus on its row once its files show', async () => {
  const { router } = await openCloudBrainWindow(ROADMAP, LAUNCH);
  await openWorkspaceSidebar();
  await findBrain('zzz');
  await expect.element(page.getByText('No brains match')).toBeVisible();
  await userEvent.keyboard('{Enter}');
  await userEvent.keyboard('{Escape}');
  await expectBothBrainsListed();

  await sidebarBrainRowLocator(LAUNCH.name).click();

  await expect.element(fileRow('press.md')).toBeVisible();
  expect(router.state.location.pathname).toBe('/acme/launch/');
  await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  expect(deepActiveElement()).toBe(sidebarBrainRow(LAUNCH.name));
});

function holdLaunchAccessCheck(fake: Awaited<ReturnType<typeof openCloudBrainWindow>>['fake']) {
  const check = fake.hold('brains.get', { only: ({ url }) => url.endsWith('/brains/launch') });
  onTestFinished(check.release);
  return check;
}

async function pickBrainWithEnter(name: string): Promise<void> {
  await findBrain(name);
  await expect.poll(sidebarBrainNames).toEqual([name]);
  await userEvent.keyboard('{Enter}');
}

function brainsMarkedOpen(): string[] {
  return sidebarBrainNames().filter(
    (name) => sidebarBrainRow(name).getAttribute('aria-selected') === 'true',
  );
}

test('a brain picked with Enter in Find shows as the open one while its access is still being checked, and its files take the focus once it opens', async () => {
  const { fake, router } = await openCloudBrainWindow(ROADMAP, LAUNCH);
  await openWorkspaceSidebar();
  const accessCheck = holdLaunchAccessCheck(fake);

  await pickBrainWithEnter(LAUNCH.name);
  await accessCheck.reached;
  await expect.poll(brainsMarkedOpen).toEqual([LAUNCH.name]);
  await expect.element(fileRow('launch-plan.md')).not.toBeInTheDocument();
  expect(router.state.location.pathname).toBe('/acme/launch/');

  accessCheck.release();
  await expect.element(fileRow('press.md')).toBeVisible();
  await expect
    .poll(() => LAUNCH.pages.filter((name) => fileRow(name).element() === deepActiveElement()))
    .toHaveLength(1);
  await expect
    .element(workspaceSidebar.getByRole('textbox', { name: 'Find a brain', exact: true }))
    .not.toBeInTheDocument();
});

test('focus moved to the sidebar button while a brain picked in Find opens stays there', async () => {
  const { fake } = await openCloudBrainWindow(ROADMAP, LAUNCH);
  await openWorkspaceSidebar();
  const accessCheck = holdLaunchAccessCheck(fake);
  await pickBrainWithEnter(LAUNCH.name);
  await accessCheck.reached;
  const sidebarToggle = page.getByRole('button', { name: 'Workspace sidebar', exact: true });
  sidebarToggle.element().focus();

  accessCheck.release();
  await expect.element(fileRow('press.md')).toBeVisible();
  await expect
    .poll(() => LAUNCH.pages.filter((name) => fileRow(name).element().tabIndex === 0).length)
    .toBe(1);
  await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  expect(deepActiveElement()).toBe(sidebarToggle.element());
});
