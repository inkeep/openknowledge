import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { cleanup } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { joinQuickChangesIntoOneUndoStep, pageEditorAround } from '@/editor/editor-rig.test-helper';
import {
  addressedSession,
  docTabId,
  editorTabSessionItem,
  readEditorTabSession,
  writeEditorTabSession,
} from '@/editor/editor-tabs';
import { layOutEveryBlock } from '@/editor/lay-out-every-block.test-helper';
import { localBrainScope } from '@/editor/stored-names.test-helper';
import {
  documentItem,
  isFileListRequest,
  isWholeBrainListing,
} from '@/test-utils/file-items.test-helper';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { applyTheme, DEFAULT_THEME_CASES } from '../../tests/foundation/theme-cases.test-helper';
import { textMeasurement } from '../../tests/foundation/theme-contrast.test-helper';
import { openBrainWindow } from './brain-window.test-helper';
import { loadOmnibarRecents } from './command-palette-recents';

const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
const tab = (name: string) => page.getByRole('button', { name, exact: true });
const pane = (position: number) =>
  page.getByRole('region', { name: `pane ${position}`, exact: true });

function focusableAround(element: Element): HTMLElement {
  const editor = element.closest<HTMLElement>('[contenteditable="true"]');
  if (editor === null) throw new Error('The page cannot be edited');
  return editor;
}

async function pressBefore(line: Locator, word: string) {
  const element = line.element();
  const text = element.firstChild;
  const offset = text?.textContent?.indexOf(word) ?? -1;
  if (text === null || offset < 0) throw new Error(`The line has no "${word}"`);
  const range = document.createRange();
  range.setStart(text, offset);
  range.setEnd(text, offset + 1);
  const target = range.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  await line.click({
    position: { x: target.left + 1 - box.left, y: target.top + target.height / 2 - box.top },
  });
}

function calloutIconIn(element: Element): Element {
  const icon = element.querySelector('.callout-icon');
  if (icon === null) throw new Error('The page shows no callout');
  return icon;
}

function holdDeferredRenderWhile(landing: () => boolean) {
  const held: (() => void)[] = [];
  const deliver = MessagePort.prototype.postMessage;
  let holding = true;
  const posted = vi.spyOn(MessagePort.prototype, 'postMessage').mockImplementation(function (
    this: MessagePort,
    message: unknown,
  ) {
    const send = () => deliver.call(this, message);
    if (holding && message === null && landing()) held.push(send);
    else send();
  });
  const release = () => {
    holding = false;
    posted.mockRestore();
    for (const send of held.splice(0)) send();
  };
  onTestFinished(release);
  return { held, release };
}

test('a heading picked in the panel cover focuses the page that was just split off, and a press in the pane beside it lands where it was aimed', async () => {
  localStorage.setItem('ok-doc-panel-width-v1', '600');
  onTestFinished(() => {
    localStorage.removeItem('ok-doc-panel-width-v1');
    delete document.documentElement.dataset.colorTheme;
    document.documentElement.classList.remove('dark');
  });
  await openBrainWindow({
    viewport: { width: 1440, height: 800 },
    documents: ['first.md', 'second.md'],
    documentText: (path) =>
      `# Heading of ${path}\n\n> [!NOTE] Callout\n> Its text.\n\nWords in ${path}`,
  });
  for (const path of ['first.md', 'second.md']) await row(path).dblClick();
  await expect.element(page.getByRole('heading', { name: 'Heading of second.md' })).toBeVisible();
  const current = page.getByRole('button', { name: 'Heading of second.md', exact: true });
  await expect.element(current).toHaveAttribute('aria-current', 'location');
  const noFades = document.createElement('style');
  noFades.textContent = '* { transition: none !important; }';
  document.head.append(noFades);
  onTestFinished(() => noFades.remove());
  for (const theme of DEFAULT_THEME_CASES) {
    applyTheme(theme);
    expect(textMeasurement(current.element()).ratio, theme.kind).toBeGreaterThanOrEqual(4.5);
  }

  noFades.remove();
  await page.viewport(850, 800);
  const landing = () => {
    const mounts = [...document.querySelectorAll<HTMLElement>('[data-editor-activity-mount]')];
    const moving = mounts.find((mount) =>
      mount.querySelector('[data-ok-activity-host="second.md"]'),
    );
    return mounts.length === 2 ? moving : undefined;
  };
  const { held, release } = holdDeferredRenderWhile(() => landing() !== undefined);
  await tab('second.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();
  await expect.poll(() => held.length).toBeGreaterThan(0);
  expect(landing()?.dataset.docName).toBe('second.md');

  await page.getByRole('button', { name: /^Show panel \(/ }).click();
  const back = page.getByRole('button', { name: 'Back to editor', exact: true });
  await expect.element(back).toBeVisible();
  await current.click();
  await expect.element(back).not.toBeInTheDocument();
  release();
  const heading = pane(2).getByRole('heading', { name: 'Heading of second.md' });
  await expect.element(heading).toBeVisible();
  await expect
    .element(pane(2).getByRole('region', { name: 'second.md', exact: true }))
    .toHaveFocus();

  await pressBefore(pane(1).getByText('Words in first.md', { exact: true }), 'in');
  await userEvent.keyboard('x');
  await expect.element(pane(1).getByText('Words xin first.md', { exact: true })).toBeVisible();

  await pressBefore(pane(2).getByText('Words in second.md', { exact: true }), 'in');
  await userEvent.keyboard('a');
  await pane(1).getByText('Words xin first.md', { exact: true }).click();
  await page.elementLocator(calloutIconIn(pane(2).element())).click();
  await expect.element(pane(2)).toHaveAttribute('aria-current', 'true');
  focusableAround(heading.element()).focus({ preventScroll: true });
  await expect.poll(() => getSelection()?.anchorNode?.textContent).toBe('Words ain second.md');
  await userEvent.keyboard('b');
  await expect.element(pane(2).getByText('Words abin second.md', { exact: true })).toBeVisible();
});

const PAGES = ['alpha', 'bravo', 'charlie', 'delta'] as const;
type PageName = (typeof PAGES)[number];

async function openPagesSideBySide(sizes: readonly number[]) {
  const brainId = crypto.randomUUID();
  const session = editorTabSessionItem(localBrainScope(brainId));
  onTestFinished(() => {
    session?.remove();
  });
  await openBrainWindow({
    viewport: { width: 2400, height: 900 },
    brainId,
    documents: PAGES.map((name) => `${name}.md`),
    documentText: (path) =>
      Array.from({ length: 50 }, (_, line) => `${path.replace('.md', '')} line ${line}`).join(
        '\n\n',
      ),
    beforeStart() {
      writeEditorTabSession(session, {
        updatedAt: null,
        focusedPaneId: 'pane-2',
        panes: PAGES.map((name, index) => ({
          id: `pane-${index + 1}`,
          openTabs: [docTabId(`${name}.md`)],
          pinnedTabIds: [],
          activeTabId: docTabId(`${name}.md`),
          size: sizes[index] ?? 0,
        })),
      });
    },
  });
  await expect
    .poll(() => PAGES.map((name) => editorOf(name).querySelectorAll('p').length), {
      timeout: 10_000,
    })
    .toEqual(PAGES.map(() => 50));
}

const PANE = 'section[data-editor-pane-id]';
const paneOf = (name: PageName) => pane(PAGES.indexOf(name) + 1);
const lineOf = (name: PageName, line: number | string) =>
  paneOf(name).getByText(`${name} line ${line}`, { exact: true });

function shownPages(): string[] {
  return [...document.querySelectorAll(PANE)].flatMap((section, index) =>
    section.checkVisibility({ visibilityProperty: true }) ? [PAGES[index] ?? ''] : [],
  );
}

function paneEdges() {
  const edges = (element: Element | null | undefined) => {
    const box = element?.getBoundingClientRect();
    return [Math.round(box?.left ?? -1), Math.round(box?.right ?? -1)];
  };
  const tabGroups = document.querySelectorAll('[data-editor-pane-tab-group]');
  return [...document.querySelectorAll(PANE)].map((section, index) => ({
    page: edges(section),
    tabs: edges(tabGroups[index]),
  }));
}

function farthestMove(from: ReturnType<typeof paneEdges>, to: ReturnType<typeof paneEdges>) {
  const flat = (panes: ReturnType<typeof paneEdges>) =>
    panes.flatMap(({ page: shown, tabs }) => [...shown, ...tabs]);
  const now = flat(to);
  return Math.max(...flat(from).map((edge, index) => Math.abs(edge - (now[index] ?? Infinity))));
}

const picker = page.getByRole('combobox', { name: 'Editor pane' });
const focusedTab = () => document.activeElement?.getAttribute('data-editor-tab-id');

async function pickPane(name: PageName) {
  await picker.click();
  await page.getByRole('option', { name: `Pane ${PAGES.indexOf(name) + 1}`, exact: true }).click();
  await expect.poll(shownPages).toEqual([name]);
}

function editorOf(name: PageName): HTMLElement {
  const editor = document
    .querySelectorAll(PANE)
    [PAGES.indexOf(name)]?.querySelector<HTMLElement>('.ProseMirror');
  if (!editor) throw new Error(`${name} has no editor`);
  return editor;
}

function lineAtTop(name: PageName): number {
  const port = editorOf(name).closest('[data-testid="editor-scroll-container"]');
  const top = port?.getBoundingClientRect().top ?? 0;
  return [...editorOf(name).querySelectorAll('p')].findIndex(
    (line) => line.getBoundingClientRect().bottom > top + 100,
  );
}

test('restored pages share the row with their tabs above them, and a narrow window shows one at a time with its place, caret and undo', async () => {
  layOutEveryBlock();
  await openPagesSideBySide([55, 20, 12.5, 12.5]);
  const edges = paneEdges();
  expect(shownPages()).toEqual(PAGES);
  for (const { page: shown, tabs } of edges) {
    expect(tabs).toEqual(shown);
    expect((shown[1] ?? 0) - (shown[0] ?? 0)).toBeGreaterThanOrEqual(299);
  }
  for (const [index, name] of PAGES.entries())
    editorOf(name).querySelectorAll('p')[10 + 5 * index]?.scrollIntoView();
  const places = PAGES.map(lineAtTop);
  expect(new Set(places).size).toBe(PAGES.length);

  await page.viewport(767, 800);
  await expect.element(picker).toHaveTextContent('Pane 2');
  expect(shownPages()).toEqual(['bravo']);
  await pickPane('charlie');
  await expect.poll(focusedTab).toBe('charlie.md');
  await picker.click();
  await expect.element(page.getByRole('option', { selected: true })).toHaveFocus();
  await userEvent.keyboard('{Home}{Enter}');
  await expect.poll(shownPages).toEqual(['alpha']);
  await expect.poll(focusedTab).toBe('alpha.md');
  expect(PAGES.map(lineAtTop)).toEqual(places);

  await lineOf('alpha', places[0] ?? 0).click();
  joinQuickChangesIntoOneUndoStep(pageEditorAround(editorOf('alpha')));
  await userEvent.keyboard('{End} written here');
  for (let press = 0; press < 5; press += 1)
    await userEvent.keyboard('{Shift>}{ArrowLeft}{/Shift}');
  await pickPane('delta');
  await lineOf('delta', places[3] ?? 0).click();
  await userEvent.keyboard('{End} and there');
  await expect.element(lineOf('delta', `${places[3]} and there`)).toBeVisible();
  expect(editorOf('delta').textContent).not.toContain('written');

  await pickPane('alpha');
  editorOf('alpha').focus({ preventScroll: true });
  await expect.poll(() => getSelection()?.toString()).toBe(' here');
  await userEvent.keyboard('!');
  await expect.element(lineOf('alpha', `${places[0]} written!`)).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}zzz{/ControlOrMeta}');
  await expect.element(lineOf('alpha', places[0] ?? 0)).toBeVisible();

  await page.viewport(2400, 900);
  await expect.poll(shownPages).toEqual(PAGES);
  await expect.poll(() => farthestMove(edges, paneEdges())).toBeLessThanOrEqual(2);
  expect(PAGES.map(lineAtTop)).toEqual(places);
  await expect.element(lineOf('delta', `${places[3]} and there`)).toBeVisible();
});

async function openPlanBesideNotesAgain(
  address: string,
  { plan, notes }: { readonly plan: string; readonly notes: string },
): Promise<{ readonly listFiles: () => void }> {
  const brainId = crypto.randomUUID();
  const session = editorTabSessionItem(localBrainScope(brainId));
  onTestFinished(() => {
    session?.remove();
  });
  const savedPanes = () =>
    addressedSession(readEditorTabSession(session)).panes.map(({ openTabs }) => openTabs);
  const visit = {
    brainId,
    viewport: { width: 1440, height: 900 },
    documentText: (path: string) => `Words of ${path}`,
  };
  const { files, served } = await openBrainWindow({ ...visit, documents: ['plan.md', 'notes.md'] });
  served.stampsLineage = true;
  for (const path of ['plan.md', 'notes.md']) {
    await row(path).dblClick();
    await expect.element(page.getByText(`Words of ${path}`)).toBeVisible();
  }
  await tab('plan.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();
  await expect.element(pane(2).getByText('Words of plan.md')).toBeVisible();
  await pane(1).getByText('Words of notes.md').click();
  await expect.poll(savedPanes).toEqual([['notes.md'], ['plan.md']]);
  const pool = window.__providerPool;
  cleanup();
  await expect.poll(() => pool?.isDisposed).toBe(true);

  const list = Promise.withResolvers<void>();
  onTestFinished(() => list.resolve());
  await openBrainWindow({
    ...visit,
    served,
    address: storedDocumentPath(address),
    documents: ['other.md'],
    items: [
      documentItem(notes, { id: files.idAt('notes.md') }),
      documentItem(plan, { id: files.idAt('plan.md') }),
    ],
    answerRequest(url, init, opened) {
      if (!isFileListRequest(url) || !isWholeBrainListing(url)) return undefined;
      return list.promise.then(() => {
        const listed = opened.answer(url, init);
        if (listed === undefined) throw new Error('the server does not list its files');
        return listed;
      });
    },
  });
  return { listFiles: list.resolve };
}

const shownAddress = () => decodeURIComponent(location.hash);

test.each([
  { link: 'old address', address: 'plan.md' },
  {
    link: 'old address, which Cloud answers before it lists the files',
    address: 'plan.md',
    cloudAnswersFirst: true,
  },
  {
    link: 'old address, when it has the name that the other page gave up',
    address: 'plan.md',
    plan: 'notes.md',
    notes: 'archive.md',
  },
  { link: 'new address', address: 'roadmap.md' },
])(
  'a page renamed while the app was closed is back beside the other one after a link to its $link',
  async ({ address, cloudAnswersFirst = false, plan = 'roadmap.md', notes = 'notes.md' }) => {
    const { listFiles } = await openPlanBesideNotesAgain(address, { plan, notes });
    const visited = history.length;
    if (!cloudAnswersFirst) listFiles();
    else {
      const underOldName = await vi.waitFor(
        () =>
          window.__providerPool?.peek('plan.md')?.provider ??
          Promise.reject(new Error('not asked')),
      );
      emitProviderEvent(underOldName, 'authenticationFailed', {
        reason: 'rename-redirect:roadmap.md',
      });
      await expect.poll(shownAddress).toBe('#/roadmap.md');
      listFiles();
    }

    await expect.element(pane(2).getByText('Words of plan.md')).toBeVisible();
    await expect.element(pane(1).getByText('Words of notes.md')).toBeVisible();
    await expect.element(tab(plan).first()).toBeVisible();
    await expect.element(tab(notes).first()).toBeVisible();
    await expect.poll(shownAddress).toBe(`#/${plan}`);
    expect(history.length).toBe(visited);
    expect(loadOmnibarRecents()[0]?.path).toBe(plan);
  },
);

test('a page asked for while the window still opens a link to a renamed one opens', async () => {
  const { listFiles } = await openPlanBesideNotesAgain('plan.md', {
    plan: 'roadmap.md',
    notes: 'notes.md',
  });
  location.hash = '#/other.md';

  listFiles();

  await expect.element(page.getByText('Words of other.md')).toBeVisible();
  expect(shownAddress()).toBe('#/other.md');
});

test('Back after the open page gets a new name leads to the page before it', async () => {
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['first.md', 'second.md'],
    documentText: (path) => `Words of ${path}`,
  });
  for (const path of ['first.md', 'second.md']) {
    await row(path).dblClick();
    await expect.element(page.getByText(`Words of ${path}`)).toBeVisible();
    await expect.poll(shownAddress).toBe(`#/${path}`);
  }
  const renamed = window.__providerPool?.peek('second.md')?.provider;
  if (renamed === undefined) throw new Error('The page is not open');
  emitProviderEvent(renamed, 'authenticationFailed', { reason: 'rename-redirect:third.md' });
  await expect.poll(shownAddress).toBe('#/third.md');

  history.back();

  await expect.element(page.getByText('Words of first.md')).toBeVisible();
  expect(shownAddress()).toBe('#/first.md');
});

test('searching for print exports the focused pane as a PDF', async () => {
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['first.md', 'second.md'],
    documentText: (path) => `Words in ${path}`,
  });
  if (!window.okDesktop) throw new Error('Missing desktop bridge');
  let printed: string | undefined;
  window.okDesktop.shell.savePagePdf = async (_, frameId) => {
    const frame = document.querySelector<HTMLIFrameElement>(
      `iframe[data-ok-print-frame="${frameId}"]`,
    );
    printed = frame?.contentDocument?.body.innerText;
    return { status: 'saved', name: 'Page.pdf', id: 'receipt' };
  };
  for (const path of ['first.md', 'second.md']) {
    await row(path).dblClick();
    await expect.element(page.getByText(`Words in ${path}`)).toBeVisible();
  }
  await tab('second.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();
  await pane(1).getByText('Words in first.md').click();

  await userEvent.keyboard('{ControlOrMeta>}p{/ControlOrMeta}');
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  const input = palette.getByRole('combobox');
  await expect.element(input).toHaveFocus();
  await input.fill('print');
  await palette.getByText('Export as PDF', { exact: true }).click();
  await expect.element(page.getByText('PDF saved', { exact: true })).toBeVisible();
  expect(printed).toContain('Words in first.md');
});
