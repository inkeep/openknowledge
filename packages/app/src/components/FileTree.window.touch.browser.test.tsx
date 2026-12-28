import { expect, onTestFinished, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { browserPoint, tapElementCenter } from '@/test-utils/chromium-touch.test-helper';
import {
  eventually,
  findInTree,
  HIGHLIGHTED_NAME_COLOR,
  inTree,
  markHighlightedNames,
  nameColor,
  selectedRowNames,
  treeRow,
  treeScroller,
  twoFrames,
} from './file-tree-window.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const documentText = (path: string) => `The text of ${path}`;

const openTabs = () => document.querySelectorAll('[data-editor-tab-sortable]').length;

function centerOf(element: Element) {
  const box = element.getBoundingClientRect();
  return browserPoint(box.left + box.width / 2, box.top + box.height / 2);
}

function touch(type: 'touchStart' | 'touchMove' | 'touchEnd', at?: { x: number; y: number }) {
  return cdp().send('Input.dispatchTouchEvent', { type, touchPoints: at ? [at] : [] });
}

async function holdFinger(at: { x: number; y: number }, meanwhile: () => Promise<void>) {
  await touch('touchStart', at);
  try {
    await meanwhile();
  } finally {
    await touch('touchEnd');
  }
}

function caretOf(name: string): Element {
  const caret = treeRow(name).element().querySelector('[data-item-section="icon"]');
  if (caret === null) throw new Error(`${name} has no caret`);
  return caret;
}

function look(row: Element) {
  return { fill: getComputedStyle(row).backgroundColor, text: nameColor(row) };
}

async function startForcingStyles(): Promise<void> {
  await cdp().send('DOM.enable');
  await cdp().send('CSS.enable');
  onTestFinished(async () => {
    await cdp().send('CSS.disable');
    await cdp().send('DOM.disable');
  });
}

async function leaveHoverOn(row: Element): Promise<void> {
  const chromium = cdp();
  await chromium.send('DOM.getDocument', { depth: 0 });
  const { x, y } = centerOf(row);
  const { backendNodeId } = await chromium.send('DOM.getNodeForLocation', {
    x: Math.round(x),
    y: Math.round(y),
  });
  const { object } = await chromium.send('DOM.resolveNode', { backendNodeId });
  const { result } = await chromium.send('Runtime.callFunctionOn', {
    objectId: object.objectId,
    functionDeclaration: 'function () { return this.closest(\'[role="treeitem"]\'); }',
  });
  if (result.objectId === undefined) throw new Error('No row lies under the touch point');
  const { nodeId } = await chromium.send('DOM.requestNode', { objectId: result.objectId });
  await chromium.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
  expect(row.matches(':hover')).toBe(true);
}

test('a touch context menu in a rename field leaves the draft and the browser menu alone', async () => {
  const { files } = await openPaneWindow({ documents: ['Overview.md'], documentText });
  await treeRow('Overview.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  const input = await inTree('[data-item-rename-input]');
  await userEvent.fill(input, 'Draft.md');
  const menu = new PointerEvent('contextmenu', {
    pointerType: 'touch',
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  await holdFinger(centerOf(input), async () => {
    input.dispatchEvent(menu);
  });

  expect(menu.defaultPrevented).toBe(false);
  expect(input.matches(':focus')).toBe(true);
  expect(input).toHaveValue('Draft.md');
  expect(page.getByRole('menu').elements()).toEqual([]);
  expect(files.listed().map((item) => item.path)).toEqual(['Overview.md']);
});

test('holding a file and dragging it into a folder by finger moves it and opens nothing', async () => {
  const { files } = await openPaneWindow({
    documents: ['Overview.md', 'Packing.md', 'Trip/Plan.md'],
    documentText,
  });
  const address = window.location.hash;
  expect(openTabs()).toBe(0);

  markHighlightedNames();
  await holdFinger(centerOf(treeRow('Packing.md').element()), async () => {
    await inTree('[data-item-path="Packing.md"][data-item-dragging="true"]');
    await touch('touchMove', centerOf(treeRow('Trip').element()));
    const folder = await inTree('[data-item-path="Trip/"][data-item-drag-target="true"]');
    await eventually(() => nameColor(folder)).toBe(HIGHLIGHTED_NAME_COLOR);
    expect(openTabs()).toBe(0);
  });

  await eventually(() => files.listed().map((item) => item.path)).toEqual([
    'Overview.md',
    'Trip',
    'Trip/Plan.md',
    'Trip/Packing.md',
  ]);
  await eventually(() => findInTree('[data-item-path="Packing.md"]')).toBeNull();
  expect(openTabs()).toBe(0);
  expect(window.location.hash).toBe(address);

  await tapElementCenter(treeRow('Overview.md').element());
  await expect.element(page.getByText(documentText('Overview.md'), { exact: true })).toBeVisible();
  await eventually(selectedRowNames).toEqual(['Overview.md']);
});

test('swiping through Files opens nothing and leaves no row looking picked', async () => {
  await openPaneWindow({
    documents: [
      'Overview.md',
      'Chosen/Child.md',
      ...Array.from({ length: 16 }, (_, index) => `Folder ${index + 10}/Page.md`),
      ...Array.from({ length: 60 }, (_, index) => `Page ${index + 10}.md`),
    ],
    documentText,
  });
  expect(matchMedia('(any-hover: none)').matches).toBe(true);
  window.location.hash = '#/Chosen/';
  await eventually(selectedRowNames).toEqual(['Chosen']);
  const chosen = treeRow('Chosen').element();
  const chosenLook = look(chosen);
  expect(chosenLook.fill).not.toBe(look(treeRow('Folder 10').element()).fill);
  await tapElementCenter(caretOf('Chosen'));
  await expect.element(treeRow('Child.md')).toBeVisible();
  expect(selectedRowNames()).toEqual(['Chosen']);
  expect(look(chosen)).toEqual(chosenLook);

  const scroller = await treeScroller();
  const pane = scroller.getBoundingClientRect();
  const from = { x: pane.left + pane.width / 2, y: pane.bottom - 40 };
  let scrollEnded = false;
  scroller.addEventListener(
    'scrollend',
    () => {
      scrollEnded = true;
    },
    { once: true },
  );
  const point = (step: number) => browserPoint(from.x, from.y - (step * pane.height) / 36);
  try {
    await Promise.all([touch('touchStart', point(0)), touch('touchMove', point(1))]);
    for (let step = 2; step <= 12; step += 1) {
      await touch('touchMove', point(step));
      await twoFrames();
    }
  } finally {
    await touch('touchEnd');
  }
  await eventually(() => scrollEnded).toBe(true);
  const list = await inTree('[data-file-tree-virtualized-root]');
  await eventually(() => list.hasAttribute('data-is-scrolling')).toBe(false);
  expect(scroller.scrollTop).toBeGreaterThan(0);
  expect(window.location.hash).toBe('#/Chosen/');
  expect(openTabs()).toBe(1);

  markHighlightedNames();
  document.documentElement.style.setProperty('--sidebar-hover-muted-foreground', 'rgb(1, 2, 3)');
  onTestFinished(() => {
    document.documentElement.style.removeProperty('--sidebar-hover-muted-foreground');
  });
  const inView = [...scroller.querySelectorAll('[role="treeitem"]')].filter((row) => {
    const { top, bottom } = row.getBoundingClientRect();
    return top >= pane.top && bottom <= pane.bottom;
  });
  const folders = inView.filter((row) => row.getAttribute('data-item-type') === 'folder');
  const pages = inView.filter((row) => row.getAttribute('data-item-type') === 'file');
  const [offline, uploading, localOnly, page_] = pages;
  const [folder] = folders;
  if (!offline || !uploading || !localOnly || !page_ || !folder)
    throw new Error('The swipe did not end where folders and pages show together');
  offline.setAttribute('data-ok-offline-unavailable', '');
  uploading.setAttribute('data-ok-upload-state', 'uploading');
  localOnly.setAttribute('data-ok-local-only', '');
  await startForcingStyles();
  for (const row of [folder, page_, offline, uploading, localOnly]) {
    const resting = look(row);
    await leaveHoverOn(row);
    expect(look(row), `${row.getAttribute('aria-label')} after a finger left it`).toEqual(resting);
  }
});

test('on a phone a tap on a page in Files shows that page in place of the list', async () => {
  await openPaneWindow({
    viewport: { width: 390, height: 800 },
    documents: ['Overview.md', 'Packing.md'],
    documentText,
  });
  const showFiles = page.getByRole('button', { name: /^Show Files/ });
  const back = page.getByRole('button', { name: 'Back to editor', exact: true });
  for (const path of ['Overview.md', 'Packing.md']) {
    await showFiles.click();
    await expect.element(back).toBeVisible();
    await expect.element(treeRow(path)).toBeInViewport();

    await tapElementCenter(treeRow(path).element());

    await expect.element(back).not.toBeInTheDocument();
    await expect.element(page.getByText(documentText(path), { exact: true })).toBeVisible();
  }
});

test('the row whose menu is open on a touch screen stands out until the menu closes', async () => {
  await openPaneWindow({ documents: ['Overview.md', 'Menu target.md'], documentText });
  expect(matchMedia('(hover: hover)').matches).toBe(false);
  const row = treeRow('Menu target.md').element();
  const resting = look(row).fill;
  if (!(row instanceof HTMLElement)) throw new Error('The row cannot take focus');
  markHighlightedNames();
  row.focus();

  await userEvent.keyboard('{Shift>}{F10}{/Shift}');

  const rename = page.getByRole('menuitem', { name: 'Rename', exact: true });
  await expect.element(rename).toBeVisible();
  expect(selectedRowNames()).toEqual([]);
  await eventually(() => look(row).fill).not.toBe(resting);
  await eventually(() => nameColor(row)).toBe(HIGHLIGHTED_NAME_COLOR);
  await userEvent.keyboard('{Escape}');
  await expect.element(rename).not.toBeInTheDocument();
  await eventually(() => look(row).fill).toBe(resting);
});
