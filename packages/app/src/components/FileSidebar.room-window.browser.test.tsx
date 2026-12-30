import { beforeEach, expect, onTestFinished, test } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { z } from 'zod';
import { applyToggleAtEveryWidth, readPins } from '@/lib/sidebar-pin-store';
import { LANGUAGE_CACHE_STORAGE_KEY } from '@/lib/use-apply-config-language';
import { folderItem } from '@/test-utils/file-items.test-helper';
import { BRAIN_NOTE_TEXT } from './brain-window.test-helper';
import { openPaneDocument, openPaneWindow, paneButton, paneUnit } from './pane-window.test-helper';

const HEIGHT = 800;
const WIDE = 1700;
const ROOM_FOR_BOTH = 1300;
const ROOM_FOR_FILES = 1100;
const ROOM_FOR_ONE = 800;
const ROOM_FOR_NONE = 560;
const DEFAULT_FILES_WIDTH = 288;
const LONG_PAGE = Array.from({ length: 400 }, (_, index) => `Paragraph ${index}`);
const styleUpdate = z.object({
  elementCount: z.number(),
  beginData: z.object({ frame: z.string() }),
});
const CURSOR_BROWSER = `${navigator.userAgent} Cursor/1.2.3`;

const filesToggle = page.getByRole('button', { name: /^(Hide|Show) Files \(/ });
const panelToggle = page.getByRole('button', { name: /^(Hide|Show) panel \(/ });
const note = page.getByRole('treeitem', { name: 'note.md', exact: true });
const docs = page.getByRole('treeitem', { name: 'docs', exact: true });
const docsHeading = page.getByRole('heading', { level: 1, name: 'docs' });
const content = page.getByRole('textbox', { name: 'Page content' });
const composer = page.getByTestId('bottom-composer');
const aiRow = page.getByRole('option', { name: /^Open with AI .+ Desktop/ }).first();

function elementAt(selector: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(selector);
  if (element === null) throw new Error(`Nothing matches ${selector}`);
  return element;
}

const boxOf = (selector: string) => elementAt(selector).getBoundingClientRect();
const twoFrames = () =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

const FILES = '[data-slot="sidebar-container"]';
const FILES_EDGE = '[data-slot="sidebar-rail"]';
const filesWidth = () => Math.round(boxOf(FILES).width);
const panelWidth = () => Math.round(boxOf('#doc-panel').width);
const documentBox = () => boxOf('[data-editor-workspace-column]');

const setWidth = (width: number) => page.viewport(width, HEIGHT);

beforeEach(({ onTestFinished }) => {
  localStorage.clear();
  onTestFinished(() => cookieStore.delete('sidebar_width'));
});

async function expectOpen(open: { files: boolean; panel: boolean }) {
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', String(open.files));
  await expect.element(panelToggle).toHaveAttribute('aria-expanded', String(open.panel));
}

function insideAnotherApp() {
  const browser = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: CURSOR_BROWSER });
  onTestFinished(() => {
    if (browser === undefined) Reflect.deleteProperty(navigator, 'userAgent');
    else Object.defineProperty(navigator, 'userAgent', browser);
  });
}

async function openPalette() {
  await page
    .getByRole('banner')
    .getByRole('button', { name: /^Search(\s|$)/ })
    .click();
  await expect.element(page.getByRole('option', { name: /^New file/ })).toBeVisible();
}

async function grab(edge: Element) {
  const box = edge.getBoundingClientRect();
  const from = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  await userEvent.pointer([{ coords: from }, { keys: '[MouseLeft>]', coords: from }]);
  onTestFinished(() => userEvent.pointer({ keys: '[/MouseLeft]' }));
  return {
    moveBy: (x: number) => userEvent.pointer({ coords: { x: from.x + x, y: from.y } }),
    release: () => userEvent.pointer({ keys: '[/MouseLeft]' }),
  };
}

async function framesOfThisPage(): Promise<ReadonlySet<string>> {
  type Tree = { frame: { id: string }; childFrames?: Tree[] };
  const idsIn = ({ frame, childFrames = [] }: Tree): string[] => [
    frame.id,
    ...childFrames.flatMap(idsIn),
  ];
  return new Set(idsIn((await cdp().send('Page.getFrameTree')).frameTree));
}

async function fewestElementsRestyledBy(change: (pass: number) => Promise<unknown>) {
  const session = cdp();
  const frames = await framesOfThisPage();
  const passes: number[] = [];
  for (const pass of [0, 1, 2]) {
    let most = 0;
    const collect = ({ value }: { value: Record<string, unknown>[] }) => {
      for (const { name, args } of value) {
        const update = name === 'UpdateLayoutTree' ? styleUpdate.safeParse(args).data : undefined;
        if (update !== undefined && frames.has(update.beginData.frame))
          most = Math.max(most, update.elementCount);
      }
    };
    session.on('Tracing.dataCollected', collect);
    await session.send('Tracing.start', {
      categories: 'devtools.timeline',
      transferMode: 'ReportEvents',
    });
    try {
      await change(pass);
    } finally {
      const complete = new Promise((resolve) => session.once('Tracing.tracingComplete', resolve));
      await session.send('Tracing.end');
      await complete;
      session.off('Tracing.dataCollected', collect);
    }
    passes.push(most);
  }
  return Math.min(...passes);
}

async function restyle(selector: string) {
  elementAt(selector).style.setProperty('--ok-restyle-probe', crypto.randomUUID());
  await twoFrames();
}

test('a window that opens narrow gives Files and the side panel their places as it widens, and Files slides only where motion is welcome', async () => {
  await openPaneWindow({ viewport: { width: 900, height: HEIGHT } });
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'false');

  await setWidth(ROOM_FOR_FILES);
  await openPaneDocument();
  await expectOpen({ files: true, panel: false });
  expect(panelWidth()).toBe(0);

  await setWidth(ROOM_FOR_BOTH);
  await expectOpen({ files: true, panel: true });
  await expect.element(elementAt('#doc-panel')).toBeVisible();
  expect(panelToggle.element().getAttribute('aria-controls')).toBe('doc-panel');
  await setWidth(ROOM_FOR_FILES);
  await expectOpen({ files: true, panel: true });

  for (let pass = 0; pass < 3; pass += 1) {
    await setWidth(ROOM_FOR_ONE);
    await setWidth(ROOM_FOR_BOTH);
  }
  await expectOpen({ files: true, panel: true });
  await setWidth(ROOM_FOR_ONE);
  await expectOpen({ files: true, panel: false });
  await setWidth(ROOM_FOR_BOTH);
  await expectOpen({ files: true, panel: true });
  expect(readPins()).toEqual({});

  const files = elementAt(FILES);
  let slides = 0;
  files.addEventListener('transitionrun', ({ target }) => {
    if (target === files) slides += 1;
  });
  await filesToggle.click();
  await expect.poll(() => slides).toBeGreaterThan(0);
  await expect.poll(() => files.getAnimations()).toEqual([]);
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await expect.poll(() => matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
  slides = 0;
  await filesToggle.click();
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'true');
  await twoFrames();
  expect(slides).toBe(0);
});

test('a sidebar you open or close stays that way at every width, and one without room only steps aside', async () => {
  const opened = await openPaneWindow({
    viewport: { width: ROOM_FOR_BOTH, height: HEIGHT },
    items: [folderItem('docs')],
  });
  await openPaneDocument();
  await expectOpen({ files: true, panel: true });

  await panelToggle.click();
  await setWidth(ROOM_FOR_FILES);
  await expectOpen({ files: true, panel: false });
  await panelToggle.click();
  await expectOpen({ files: true, panel: true });
  await setWidth(ROOM_FOR_BOTH);
  await expectOpen({ files: true, panel: true });
  await setWidth(ROOM_FOR_FILES);
  await expectOpen({ files: true, panel: true });

  await docs.click();
  await expect.element(docsHeading).toBeVisible();
  await expect.element(composer).toBeVisible();
  opened.sendMenuAction('toggle-doc-panel');
  await openPaneDocument();
  await expectOpen({ files: true, panel: true });

  await filesToggle.click();
  await setWidth(ROOM_FOR_ONE);
  await expectOpen({ files: false, panel: true });
  await expect.poll(panelWidth).toBeGreaterThanOrEqual(280);
  expect(documentBox().right).toBeLessThanOrEqual(boxOf('#doc-panel').left);
  await content.click();
  await expect.element(content).toHaveFocus();
  await setWidth(ROOM_FOR_NONE);
  await expectOpen({ files: false, panel: false });
  await setWidth(ROOM_FOR_ONE);
  await expectOpen({ files: false, panel: true });
  await expect.poll(panelWidth).toBeGreaterThanOrEqual(280);

  opened.sendMenuAction('toggle-doc-panel');
  await expectOpen({ files: false, panel: false });
  await setWidth(ROOM_FOR_BOTH);
  await expectOpen({ files: false, panel: false });
});

test('Files that closes for lack of room hands its focus to its button, and Escape closes it only from outside its search', async () => {
  await openPaneWindow({ viewport: { width: ROOM_FOR_BOTH, height: HEIGHT } });
  await openPaneDocument();
  await expect.element(composer).toBeVisible();
  await openPalette();
  await expect.element(aiRow).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(aiRow).not.toBeInTheDocument();
  await note.click({ button: 'right' });
  await expect.element(page.getByRole('menuitem', { name: 'Open with AI' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('menuitem').first()).not.toBeInTheDocument();
  await content.click();
  await setWidth(ROOM_FOR_NONE);
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'false');
  await expect.element(content).toHaveFocus();

  await setWidth(ROOM_FOR_ONE);
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'true');
  await expect
    .element(page.getByRole('main').getByRole('button', { name: 'note.md', exact: true }))
    .toBeVisible();
  await page.getByRole('button', { name: 'Search files', exact: true }).click();
  const search = page.getByRole('textbox', { name: 'Search files' });
  await expect.element(search).toBeVisible();
  await userEvent.keyboard('note');
  await expect.element(search).toHaveValue('note');
  await userEvent.keyboard('{Escape}');
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'true');

  page.getByRole('button', { name: 'New file', exact: true }).element().focus();
  await setWidth(ROOM_FOR_NONE);
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'false');
  await expect.element(filesToggle).toHaveFocus();

  await setWidth(ROOM_FOR_ONE);
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'true');
  await content.click();
  await userEvent.keyboard('{Escape}');
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'false');
});

test('dragging the edge of Files sets its width, and past the minimum closes it', async () => {
  await cookieStore.set('sidebar_width', 'calc(100vw)');
  await openPaneWindow({
    viewport: { width: WIDE, height: HEIGHT },
    documentText: () => [BRAIN_NOTE_TEXT, ...LONG_PAGE].join('\n\n'),
  });
  await openPaneDocument();
  await expect.poll(filesWidth).toBe(DEFAULT_FILES_WIDTH);
  const list = elementAt(`${FILES} [data-slot="sidebar-inner"]`);
  const faded = () => Number(getComputedStyle(list).opacity) < 1;
  const overDocument = () => {
    const { left, top, width, height } = documentBox();
    const hit = document.elementFromPoint(left + width / 2, top + height / 2);
    if (hit === null) throw new Error('The document is outside the window');
    return {
      inDocument: elementAt('[data-editor-workspace-column]').contains(hit),
      cursor: getComputedStyle(hit).cursor,
    };
  };
  expect(overDocument().inDocument).toBe(true);

  const drag = await grab(elementAt(FILES_EDGE));
  await drag.moveBy(16);
  await expect.poll(overDocument).toEqual({ inDocument: false, cursor: 'w-resize' });
  expect(faded()).toBe(false);
  const dragStep = await fewestElementsRestyledBy(async (pass) => {
    const by = 32 + 16 * pass;
    await drag.moveBy(by);
    await expect.poll(filesWidth).toBe(DEFAULT_FILES_WIDTH + by);
  });
  const files = await fewestElementsRestyledBy(() => restyle('[data-slot="file-sidebar-frame"]'));
  const wholePage = await fewestElementsRestyledBy(() => restyle('body'));
  expect(files).toBeGreaterThan(0);
  expect(wholePage).toBeGreaterThanOrEqual(files + LONG_PAGE.length);
  expect(dragStep, 'a drag step restyles Files and leaves the page alone').toBeLessThan(
    files + LONG_PAGE.length,
  );

  await drag.moveBy(-120);
  await expect.poll(faded).toBe(true);
  await drag.moveBy(-20);
  await expect.poll(faded).toBe(false);
  await drag.moveBy(-120);
  await expect.poll(faded).toBe(true);
  await drag.release();
  await expect.poll(faded).toBe(false);
  await expect.poll(() => overDocument().inDocument).toBe(true);
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'true');

  const besideFiles = documentBox().width;
  const past = await grab(elementAt(FILES_EDGE));
  await past.moveBy(-220);
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(overDocument).toEqual({ inDocument: false, cursor: 'e-resize' });
  await expect.poll(faded).toBe(false);
  await past.release();
  await expect.poll(() => overDocument().inDocument).toBe(true);
  await expect.poll(() => documentBox().width).toBeGreaterThan(besideFiles + 200);
});

test('the side panel keeps the width you gave it as the window grows, and has no edge to drag once it is closed', async () => {
  localStorage.setItem('ok-doc-panel-width-v1', '340');
  await cookieStore.set('sidebar_width', '17.5rem');
  await openPaneWindow({ viewport: { width: 1400, height: HEIGHT } });
  await openPaneDocument();
  await expect.poll(filesWidth).toBe(280);
  await expect.poll(panelWidth).toBe(340);
  await setWidth(WIDE);
  await expect.poll(() => documentBox().width).toBeGreaterThan(900);
  await expect.poll(panelWidth).toBe(340);

  const panelEdge = page.getByRole('separator', { name: 'Resize document panel' });
  const drag = await grab(panelEdge.element());
  await drag.moveBy(-100);
  await drag.release();
  await expect.poll(panelWidth).toBeGreaterThanOrEqual(430);
  await expect.poll(() => Number(localStorage.getItem('ok-doc-panel-width-v1'))).toBe(panelWidth());
  const given = panelWidth();
  await setWidth(1400);
  await expect.poll(() => documentBox().width).toBeLessThan(900);
  await expect.poll(panelWidth).toBe(given);

  await panelToggle.click();
  await expect.poll(panelWidth).toBe(0);
  await expect.element(panelEdge).not.toBeInTheDocument();
  await panelToggle.click();
  await expect.poll(panelWidth).toBe(given);
  await expect.element(panelEdge).toHaveAttribute('tabindex', '0');
});

test('inside another app both sides start closed, nothing offers its own AI, and a side you open stays open', async () => {
  insideAnotherApp();
  await openPaneWindow({
    viewport: { width: ROOM_FOR_BOTH, height: HEIGHT },
    items: [folderItem('docs')],
  });
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'false');
  await filesToggle.click();
  await docs.click();
  await expect.element(docsHeading).toBeVisible();
  await expect.element(composer).not.toBeInTheDocument();
  await openPaneDocument();
  await expectOpen({ files: true, panel: false });
  await expect.element(composer).not.toBeInTheDocument();
  await openPalette();
  await expect.element(aiRow).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');
  await note.click({ button: 'right' });
  await expect.element(page.getByRole('menuitem', { name: 'Rename' })).toBeVisible();
  await expect
    .element(page.getByRole('menuitem', { name: 'Open with AI' }))
    .not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(paneUnit('agents')).not.toBeVisible();
  await paneButton('Agents').click();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(paneUnit('agents')).toBeVisible();
  await paneButton('Agents').click();
  await panelToggle.click();
  await expectOpen({ files: true, panel: true });
  const open = { above: 'open', below: 'open', embedded: 'open' };
  expect(readPins()).toEqual({ left: open, right: open });
  await setWidth(ROOM_FOR_ONE);
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'true');
});

test('inside another app the sides you opened are open again the next time', async () => {
  insideAnotherApp();
  applyToggleAtEveryWidth('left', 'open');
  applyToggleAtEveryWidth('right', 'open');
  await openPaneWindow({ viewport: { width: ROOM_FOR_BOTH, height: HEIGHT } });
  await openPaneDocument();
  await expectOpen({ files: true, panel: true });
});

test.each(['ltr', 'rtl'])(
  'the control at the edge of Files lies beside the list and its scrollbar in a %s window',
  async (dir) => {
    const root = document.documentElement;
    const initialDirection = root.dir;
    onTestFinished(() => {
      root.dir = initialDirection;
    });
    await openPaneWindow({ viewport: { width: WIDE, height: HEIGHT } });
    await openPaneDocument();
    await expect.poll(() => localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY)).not.toBeNull();
    root.dir = dir;
    await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(() => boxOf(FILES).left < WIDE / 2).toBe(dir === 'ltr');
    const list = elementAt('file-tree-container').getBoundingClientRect();
    const [listEdge, outwards] = dir === 'ltr' ? [list.right, 1] : [list.left, -1];
    const controlIsAt = (offset: number) =>
      document
        .elementFromPoint(listEdge + offset * outwards, HEIGHT / 2)
        ?.closest(FILES_EDGE) instanceof HTMLElement;
    expect([-5, -3, -1].map(controlIsAt)).toEqual([false, false, false]);
    expect([1, 4, 7].map(controlIsAt)).toEqual([true, true, true]);
  },
);

test('a Files search keeps the keyboard as the window narrows and widens again', async () => {
  await openPaneWindow({ viewport: { width: ROOM_FOR_BOTH, height: HEIGHT } });
  await openPaneDocument();
  await page.getByRole('button', { name: 'Search files', exact: true }).click();
  const search = page.getByRole('textbox', { name: 'Search files' });
  await expect.poll(() => search.query()?.matches(':focus')).toBe(true);
  await userEvent.keyboard('no');
  await setWidth(ROOM_FOR_NONE);
  const filesInFront = page.getByRole('region', { name: 'Files', exact: true });
  await expect.element(filesInFront).toBeVisible();
  await userEvent.keyboard('t');

  await setWidth(ROOM_FOR_BOTH);
  await expect.element(filesInFront).not.toBeInTheDocument();
  await expect.element(content).toBeVisible();
  await userEvent.keyboard('e');
  expect(search.element()).toHaveValue('note');
});
