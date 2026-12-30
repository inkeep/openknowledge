import { focusManager } from '@tanstack/react-query';
import { act } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { loadPanzoom } from '@/editor/components/Mermaid';
import { expectMarksTinted } from '@/editor/find-replace/highlight-tint.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import { reportLocalBrainMismatch } from '@/lib/brain-capabilities';
import type { SettingsApiTrashEntry } from '@/lib/data/settings-api.test-helper';
import { activatePseudoLocale } from '@/lib/dev-pseudo-locale';
import { i18n } from '@/lib/i18n';
import { readShownLocalBrainFolder } from '@/lib/local-brain-folder';
import { routeQueryFocusToReturns } from '@/lib/return-refresh';
import type { AwarenessUser } from '@/presence/identity';
import { paneButton } from './pane-window.test-helper';
import {
  editorCard,
  informationPanel,
  shownCovers,
  takesTheClick,
  widthOf,
} from './side-panel-window.test-helper';
import { expectOnScreen, openWebWindow } from './web-window.test-helper';

vi.mock('@inkeep/openknowledge-core/utils/github-stars', () => ({
  getGitHubStars: async () => 1234,
}));

vi.mock(import('@/lib/local-brain-folder'), { spy: true });

routeQueryFocusToReturns(focusManager);

const DOCUMENTS = { 'note.md': 'A note.', 'second.md': 'A second page.' };
const header = page.getByRole('banner', { name: 'Application', exact: true });
const headerButton = (name: string) => header.getByRole('button', { name, exact: true });
const filesToggle = page.getByRole('button', { name: /^(Hide|Show) Files \(/ });

test('Find in a standalone Mermaid file visits labels without offering replacement', async () => {
  await openWebWindow({
    documents: { 'route.mmd': 'flowchart LR\nA[Stop] -->|Stop| B[Destination]' },
  });
  await expect.element(page.getByText('Destination', { exact: true })).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
  const bar = page.getByTestId('find-replace-bar');
  const query = bar.getByRole('textbox', { name: 'Find', exact: true });
  await expect.element(query).toHaveFocus();
  await query.fill('Stop');
  await expect.element(bar).toMatchTextContent(/1 \/ 2/);
  expect(bar.getByRole('button', { name: 'Show replace' }).query()).toBeNull();
  await userEvent.keyboard('{Enter}');
  await expect.element(bar).toMatchTextContent(/2 \/ 2/);
  await loadPanzoom();
  const scale = () => document.querySelector<SVGSVGElement>('.mw-svg-host > svg')?.style.transform;
  await expect.poll(scale).toBeTruthy();
  const beforeZoom = scale();
  await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await expect.poll(scale).not.toBe(beforeZoom);
  expect(bar.getByRole('status').element()).toHaveTextContent('2 / 2 Stop');
  expect(CSS.highlights.get('ok-find-active')?.size).toBe(1);
  expectMarksTinted('ok-find', 'ok-find-active');
  await userEvent.keyboard('{F3}');
  expect(bar.getByRole('status').element()).toHaveTextContent('1 / 2 Stop');
  await query.fill('Absent');
  await bar.getByRole('status').click();
  expect(bar.getByRole('status').element()).toHaveTextContent('No results');
  await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
  await expect.element(query).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(bar).not.toBeInTheDocument();
  expect(CSS.highlights.get('ok-find-active')).toBeUndefined();

  onTestFinished(async () => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await page
    .getByTestId('editor-toolbar')
    .getByRole('button', { name: 'Find', exact: true })
    .click();
  await expect.element(query).toHaveFocus();
  await query.fill('Destination');
  await expect.element(bar).toMatchTextContent(/1 \/ 1/);
  query.element().dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'Escape',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    }),
  );
  await expect.element(query).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  const toolbar = page.getByTestId('editor-toolbar');
  await toolbar.getByRole('button', { name: 'Markdown editor' }).click();
  await toolbar.getByRole('button', { name: 'Find and replace', exact: true }).click();
  await expect.poll(() => document.activeElement?.closest('.cm-search')).toBeTruthy();
});

async function openNote() {
  await openWebWindow({ documents: DOCUMENTS });
  await expect.element(page.getByText('A note.', { exact: true })).toBeVisible();
}

function boxOf(selector: string): DOMRect {
  const element = document.querySelector(selector);
  if (element === null) throw new Error(`${selector} is not on the page`);
  return element.getBoundingClientRect();
}

function windowTroubles(): string[] {
  const row = boxOf('header[data-app-header]');
  const card = boxOf('[data-slot="pane-card"][data-pane="editor"]');
  const tabs = boxOf('header[data-editor-header]');
  const files = boxOf('[data-slot="sidebar-container"]');
  const strip = boxOf('[data-editor-header-tabs]');
  const column = boxOf('[data-editor-workspace-column]');
  const root = document.documentElement;
  const checks: Record<string, boolean> = {
    'the header does not start at the top': row.top !== 0,
    'the header is not as wide as the window': row.left !== 0 || row.right !== innerWidth,
    'the editor starts under the header': card.top < row.bottom,
    'the tabs start under the header': tabs.top < row.bottom,
    'Files starts under the header': files.width > 0 && files.top < row.bottom,
    'Files ends below the window': files.width > 0 && files.bottom > innerHeight,
    'Files and the page overlap':
      files.width > 0 && document.querySelector('[data-files-cover]') === null
        ? files.right > column.left + 1
        : false,
    'the tabs run past the page': strip.right > column.right + 1,
    'the editor ends below the window': card.bottom > innerHeight,
    'the page scrolls down': root.scrollHeight > root.clientHeight,
    'the page scrolls sideways': root.scrollWidth > root.clientWidth,
  };
  return Object.keys(checks).filter((trouble) => checks[trouble]);
}

function headerTroubles(): string[] {
  const row = boxOf('header[data-app-header]');
  const controls = [
    ...document.querySelectorAll<HTMLElement>(
      'header[data-app-header] :is(button, a[href], [data-testid="header-pane-divider"])',
    ),
  ]
    .filter((control) => control.checkVisibility())
    .map((control) => ({
      control,
      stack: control.closest('.presence-stack'),
      name: control.getAttribute('aria-label') ?? control.dataset.testid ?? control.outerHTML,
      box: control.getBoundingClientRect(),
    }));
  const found = controls.flatMap(({ control, stack, name, box }, index) => {
    const troubles = controls
      .slice(index + 1)
      .filter(
        (other) =>
          (stack === null || stack !== other.stack) &&
          Math.min(box.right, other.box.right) - Math.max(box.left, other.box.left) > 1 &&
          Math.min(box.bottom, other.box.bottom) - Math.max(box.top, other.box.top) > 1,
      )
      .map((other) => `${name} overlaps ${other.name}`);
    if (
      box.width <= 0 ||
      box.left < row.left ||
      box.right > row.right ||
      box.top < row.top ||
      box.bottom > row.bottom
    )
      troubles.push(`${name} leaves the row`);
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + 0.5);
    if (control.matches('button, a') && !control.contains(hit))
      troubles.push(`${name} is covered at its top edge`);
    return troubles;
  });
  for (const stays of ['header-pane-divider', 'header-pane-button-agents'])
    if (!controls.some(({ control }) => control.dataset.testid === stays))
      found.push(`${stays} left the row`);
  return found;
}

const headerNames = () =>
  [...document.querySelectorAll('header[data-app-header] button')].map(
    (button) => button.getAttribute('aria-label') ?? button.textContent ?? '',
  );

function collaboratorJoins(name: string) {
  const provider = window.__providerPool?.getActive()?.provider;
  if (provider?.awareness == null) throw new Error('The shown page has no awareness');
  const document = new Y.Doc();
  onTestFinished(() => document.destroy());
  const awareness = new Awareness(document);
  onTestFinished(() => awareness.destroy());
  awareness.setLocalStateField('user', {
    type: 'human',
    name,
    color: '#2563eb',
    tabId: 'their-tab',
    principalId: 'them',
  } satisfies AwarenessUser);
  applyAwarenessUpdate(
    provider.awareness,
    encodeAwarenessUpdate(awareness, [awareness.clientID]),
    'server',
  );
}

async function expectClearLayout() {
  await expect.poll(() => [...windowTroubles(), ...headerTroubles()], { interval: 16 }).toEqual([]);
}

async function tabThroughZones(): Promise<string[]> {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  const reached: string[] = [];
  while (reached.length < 40 && !(reached.includes('Files') && reached.includes('tabs'))) {
    await userEvent.tab();
    const focused = document.activeElement;
    if (focused?.closest('header[data-app-header]')) reached.push('header');
    else if (focused?.closest('[data-slot="sidebar"]')) reached.push('Files');
    else if (focused?.closest('header[data-editor-header]')) reached.push('tabs');
    else reached.push('elsewhere');
  }
  return reached;
}

test('the web page keeps its header first for the keyboard and clear of Files, the tabs and the editor, wide and on a phone, in English and in longer words', async () => {
  await openNote();
  const english = ['Search Field Notes', 'Settings', 'Resources', 'Agents'];
  await expect.poll(headerNames).toEqual(english);
  await expectClearLayout();
  const zones = await tabThroughZones();
  expect(zones.slice(0, 4)).toEqual(['header', 'header', 'header', 'header']);
  expect(zones.slice(4)).not.toContain('header');
  expect(zones).toEqual(expect.arrayContaining(['Files', 'tabs']));

  const places = () =>
    header
      .getByRole('button')
      .elements()
      .map((button) => button.getBoundingClientRect().left);
  const placesBeside = places();
  await filesToggle.click();
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'false');
  await expectClearLayout();
  expect(places(), 'the header stays put as Files closes').toEqual(placesBeside);
  await filesToggle.click();
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'true');

  await page.viewport(393, 852);
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'false');
  await filesToggle.click();
  const cover = page.getByRole('region', { name: 'Files', exact: true });
  await expect.element(cover.getByRole('treeitem', { name: 'second.md' })).toBeVisible();
  await expectClearLayout();
  await cover.getByRole('button', { name: 'Back to editor' }).click();
  await expect.element(cover).not.toBeInTheDocument();
  await expectClearLayout();

  onTestFinished(() => act(() => i18n.activate('en')));
  await act(() => activatePseudoLocale());
  await expect.element(header).not.toBeInTheDocument();
  await expectClearLayout();
  await page.viewport(1280, 800);
  await expectClearLayout();
  const names = headerNames();
  expect(names).toHaveLength(english.length);
  expect(names.filter((name) => name === '' || english.includes(name))).toEqual([]);
});

test('while the brain server does not answer, the web page says so in a notice, and an empty brain then offers search, New file and New folder', async () => {
  const { promise: connected, resolve: connect } = Promise.withResolvers<void>();
  onTestFinished(() => connect());
  await openWebWindow({ documents: {}, connected });
  const notice = page.getByText(/waiting for collab server/);
  await expect.element(notice).toBeVisible();
  connect();
  await expect.element(headerButton('Search Field Notes')).toBeVisible();
  await expect.element(notice).not.toBeInTheDocument();
  const files = page.getByRole('navigation', { name: 'File sidebar' });
  for (const name of ['New file', 'New folder', 'Tree view options'])
    await expect.element(files.getByRole('button', { name, exact: true })).toBeVisible();
});

test('a narrowing web header folds Settings and Resources away beside a collaborator, never the Agents button, and Settings and Search work from it', async () => {
  await openNote();
  collaboratorJoins('Sam Lee');
  const avatar = headerButton('Follow Sam Lee');
  await expect.element(avatar).toBeVisible();
  const moreActions = headerButton('More actions');
  expect(moreActions.query()).toBeNull();
  for (let width = 800; width >= 240; width -= 40) {
    await page.viewport(width, 800);
    await expectClearLayout();
  }
  await expect.element(moreActions).toBeVisible();
  await expect
    .poll(headerNames)
    .toEqual(['Search Field Notes', 'More actions', 'Editor', 'Agents']);
  await moreActions.click();
  const panel = page.getByRole('dialog', { name: 'More actions', exact: true });
  await expect.element(panel.getByRole('button', { name: 'Follow Sam Lee' })).toBeVisible();
  await panel.getByRole('button', { name: 'Resources' }).click();
  const resources = page.getByRole('dialog', { name: 'Resources', exact: true });
  await expect.element(resources).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(resources).not.toBeInTheDocument();
  await panel.getByRole('button', { name: 'Settings' }).click();
  const settings = page.getByRole('dialog', { name: 'Brain settings' });
  await expect.element(settings.getByRole('heading', { name: 'Files and links' })).toBeVisible();
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(settings).not.toBeInTheDocument();

  await page.viewport(1280, 800);
  await expect.element(headerButton('Settings')).toBeVisible();
  expect(moreActions.query()).toBeNull();
  await headerButton('Agents').click();
  await expect.element(page.getByRole('region', { name: 'Agent panel' })).toBeVisible();
  await expectClearLayout();
  await headerButton('Settings').click();
  await expect.element(settings.getByRole('heading', { name: 'Files and links' })).toBeVisible();
  await expect.poll(() => document.title).toBe('Settings · Field Notes · OpenKnowledge');
  await settings.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(settings).not.toBeInTheDocument();
  expect(location.hash).toBe('#/note.md');
  await expect.element(page.getByText('A note.', { exact: true })).toBeVisible();

  await headerButton('Search Field Notes').click();
  const search = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await expect.element(search.getByRole('combobox')).toHaveFocus();
  expect(document.title).toBe('note · Field Notes · OpenKnowledge');
  await userEvent.keyboard('second');
  await expect.element(search.getByRole('option', { name: /^second/ })).toBeVisible();
  await userEvent.keyboard('{Enter}');
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(page.getByText('A second page.', { exact: true })).toBeVisible();
  expect(location.hash).toBe('#/second.md');
  expect(document.title).toBe('second · Field Notes · OpenKnowledge');
});

test('the browser tab names the page alone until the name of its brain arrives', async () => {
  const { promise: brainName, resolve: answerBrainName } = Promise.withResolvers<string>();
  onTestFinished(() => answerBrainName('Field Notes'));
  await openWebWindow({ documents: DOCUMENTS, readBrainName: () => brainName });
  await expect.element(page.getByText('A note.', { exact: true })).toBeVisible();
  await expect.poll(() => document.title).toBe('note · OpenKnowledge');
  const files = page.getByRole('navigation', { name: 'File sidebar' });
  await expect.element(headerButton('Search')).toBeVisible();
  await expect.element(files.getByRole('button', { name: 'Files', exact: true })).toBeVisible();
  answerBrainName('Field Notes');
  await expect.poll(() => document.title).toBe('note · Field Notes · OpenKnowledge');
  await expect.element(files.getByRole('button', { name: 'Field Notes' })).toBeVisible();
  await expect.element(headerButton('Search Field Notes')).toBeVisible();
});

test('Files, Search and the tab name the folder only once the name of the brain could not be read, keep it while the name is read again, and show a hidden character in the name', async () => {
  const folderRead = vi
    .mocked(readShownLocalBrainFolder)
    .mockResolvedValue({ contentDir: '/brain', pathSeparator: '/' });
  onTestFinished(() => void folderRead.mockRestore());
  const nameReads: PromiseWithResolvers<string>[] = [];
  onTestFinished(() => {
    for (const { resolve } of nameReads) resolve('Field Notes');
  });
  await openWebWindow({
    documents: DOCUMENTS,
    readBrainName: () => {
      const read = Promise.withResolvers<string>();
      nameReads.push(read);
      return read.promise;
    },
  });
  await expect.poll(() => folderRead.mock.settledResults).not.toEqual([]);
  await expect.poll(() => nameReads.length).toBe(1);
  await expect.element(page.getByText('A note.', { exact: true })).toBeVisible();
  const files = page.getByRole('navigation', { name: 'File sidebar' });
  const filesNamed = (name: string) => files.getByRole('button', { name, exact: true });
  await expect.element(headerButton('Search')).toBeVisible();
  await expect.element(filesNamed('Files')).toBeVisible();
  expect(document.title).toBe('note · OpenKnowledge');

  nameReads[0]?.reject(new TypeError('Failed to fetch'));
  await expect.element(headerButton('Search brain')).toBeVisible();
  await expect.element(filesNamed('brain')).toBeVisible();
  await expect.poll(() => document.title).toBe('note · brain · OpenKnowledge');

  const titles: string[] = [];
  const titleChanges = new MutationObserver(() => titles.push(document.title));
  onTestFinished(() => titleChanges.disconnect());
  titleChanges.observe(document.head, { childList: true, characterData: true, subtree: true });
  window.dispatchEvent(new Event('focus'));
  await expect.poll(() => nameReads.length).toBe(2);
  nameReads[1]?.resolve('Field\u202eNotes');
  await expect.element(headerButton('Search Field\\u202eNotes')).toBeVisible();
  await expect.element(filesNamed('Field\\u202eNotes')).toBeVisible();
  await expect.poll(() => titles).toEqual(['note · Field\\u202eNotes · OpenKnowledge']);
});

test('the browser tab of a file opened on its own names the file', async () => {
  await openWebWindow({ documents: { 'note.md': 'A note.' }, singleFile: true });
  await expect.element(page.getByText('A note.', { exact: true })).toBeVisible();
  await expect.poll(() => document.title).toBe('note · OpenKnowledge');
});

const SAME_IN_CHINESE = [
  'Field Notes',
  'OpenKnowledge',
  'Markdown',
  'GitHub',
  'Claude',
  'Codex',
  'Cursor',
  'Control',
  'Alt',
];
const NOT_INTERFACE_TEXT =
  'bdi, [dir="auto"], code, pre, kbd, samp, [data-slot$="-shortcut"], .ProseMirror, .cm-editor, script, style';

function interfaceText() {
  const english = new Set<string>();
  let chinese = 0;
  const read = (element: Element, text: string) => {
    if (element.closest(NOT_INTERFACE_TEXT) !== null) return;
    if (!element.checkVisibility({ visibilityProperty: true })) return;
    if (/\p{Script=Han}/u.test(text)) chinese += 1;
    const prose = SAME_IN_CHINESE.reduce((rest, name) => rest.replaceAll(name, ''), text);
    for (const [words] of prose.matchAll(/[A-Za-z]+(?:\s+[A-Za-z]+)+/g)) english.add(words);
  };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode())
    if (node.parentElement !== null) read(node.parentElement, node.textContent ?? '');
  for (const element of document.querySelectorAll('[aria-label]'))
    read(element, element.getAttribute('aria-label') ?? '');
  return { english: [...english], chinese };
}

function trashed(kind: SettingsApiTrashEntry['kind'], path: string): SettingsApiTrashEntry {
  const deletedAt = new Date(2026, 10, 3).toISOString();
  return {
    id: `trash-${kind}`,
    kind,
    path,
    deletedAt,
    createdAt: deletedAt,
    expiresAt: new Date(2126, 10, 3).toISOString(),
    bytes: 1024,
    fileCount: 1,
  };
}

test('in Chinese the page, the create page, Resources, the palette and the settings with their Trash show no English prose', async () => {
  await openWebWindow({
    documents: DOCUMENTS,
    trash: [trashed('document', 'Shelf/Notes.md'), trashed('folder', 'Drafts')],
  });
  await expect.element(page.getByText('A note.', { exact: true })).toBeVisible();
  const dialog = page.getByRole('dialog');
  const trashedPage = dialog.getByRole('row', { name: /Notes/ });
  const closeDialog = async () => {
    await userEvent.keyboard('{Escape}');
    await expect.element(dialog).not.toBeInTheDocument();
  };
  const openSettings = async () => {
    await userEvent.keyboard('{ControlOrMeta>},{/ControlOrMeta}');
    await expect.element(dialog.getByRole('combobox').first()).toBeVisible();
    await expect.element(trashedPage).toBeVisible();
  };
  await openSettings();
  expect(interfaceText().english).toEqual(
    expect.arrayContaining(['Files and links', 'Tree view options']),
  );
  await closeDialog();

  onTestFinished(() => act(() => i18n.activate('en')));
  await act(() => dynamicActivate('zh-Hans'));
  const expectChineseOnly = (surface: string) => {
    const { english, chinese } = interfaceText();
    expect(english, surface).toEqual([]);
    expect(chinese, surface).toBeGreaterThan(10);
  };
  await expect.element(page.getByRole('button', { name: '在 Field Notes 中搜索' })).toBeVisible();
  expectChineseOnly('the page');
  await page.getByTestId('editor-new-tab-button').click();
  await expect.element(page.getByTestId('empty-editor-state')).toBeVisible();
  expectChineseOnly('the create page');
  await page.getByRole('banner').getByRole('button').nth(2).click();
  await expect.element(dialog.getByRole('button').first()).toBeVisible();
  expectChineseOnly('Resources');
  await closeDialog();
  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
  await expect.element(dialog.getByRole('option').first()).toBeVisible();
  expectChineseOnly('the palette');
  await closeDialog();
  await openSettings();
  expectChineseOnly('the settings');
  await expect.element(trashedPage).toMatchTextContent(/来自 Shelf\//);
});

test('Find follows the pointer in use and fits a zoomed phone, and a More actions menu that is open keeps its items and focus until it opens again', async () => {
  const useTouch = async (touch: boolean) => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: touch, maxTouchPoints: 1 });
    const buttonOfNarrowMouseLayout = paneButton('Editor');
    if (innerWidth < 640)
      await expect.element(buttonOfNarrowMouseLayout).toHaveLength(touch ? 0 : 1);
    expect(matchMedia('(pointer: coarse)').matches).toBe(touch);
  };
  onTestFinished(async () => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });
  await openWebWindow({
    documents: { 'note.md': 'Word and word.' },
    viewport: { width: 1180, height: 820 },
  });
  const toolbar = page.getByTestId('editor-toolbar');
  const action = (name: string) => toolbar.getByRole('button', { name, exact: true });
  await expect.element(action('Copy page')).toBeVisible();
  expect(action('Find and replace').query()).toBeNull();
  await useTouch(true);
  await expect.element(action('Find and replace')).toBeVisible();

  await page.viewport(201, 437);
  const more = action('More actions');
  const menu = page.getByRole('menu');
  const find = menu.getByRole('menuitem', { name: 'Find and replace', exact: true });
  const copy = menu.getByRole('menuitem', { name: 'Copy page', exact: true });
  const focusIsInTheMenu = () => menu.element().contains(document.activeElement);
  await more.click();
  await expect.element(find).toBeVisible();
  await expect.poll(focusIsInTheMenu).toBe(true);
  await userEvent.keyboard('{End}');
  await expect.element(menu.getByRole('menuitemcheckbox').last()).toHaveFocus();
  await userEvent.keyboard('{ArrowUp}');
  await expect.element(find).toHaveFocus();
  await useTouch(false);
  expect(find.element()).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}');
  await expect.element(copy).toHaveFocus();
  expect(find.query()).not.toBeNull();
  await userEvent.keyboard('{Escape}');
  await expect.element(menu).not.toBeInTheDocument();
  await expect.element(action('Copy page')).toBeVisible();
  expect(action('Find and replace').query()).toBeNull();

  await page.viewport(150, 437);
  await more.click();
  await expect.element(copy).toBeVisible();
  await expect.poll(focusIsInTheMenu).toBe(true);
  await userEvent.keyboard('{Home}');
  await expect.element(copy).toHaveFocus();
  expect(find.query()).toBeNull();
  await useTouch(true);
  expect(find.query()).toBeNull();
  expect(copy.element()).toHaveFocus();
  const slowExit = document.createElement('style');
  slowExit.textContent = '[role="menu"][data-closed] { animation-duration: 600s !important; }';
  document.head.append(slowExit);
  onTestFinished(() => slowExit.remove());
  await userEvent.keyboard('{Escape}');
  await expect.element(menu).toHaveAttribute('data-ending-style');
  await more.click();
  await expect.element(menu).not.toHaveAttribute('data-ending-style');
  await expect.element(find).toBeVisible();

  slowExit.remove();
  await find.click();
  await page.viewport(230, 436);
  const bar = page.getByTestId('find-replace-bar');
  await expect.element(bar.getByRole('textbox', { name: 'Find' })).toHaveFocus();
  await bar.getByRole('button', { name: 'Show replace' }).click();
  await expect.element(bar.getByRole('textbox', { name: 'Replace' })).toBeVisible();
  expectOnScreen(bar.element(), ...bar.element().querySelectorAll('input, button'));
});

test('when another brain answers, the frame stays visible but only the page and reload remain usable', async () => {
  await openNote();
  await page.viewport(1800, 900);
  await headerButton('Agents').click();
  const editor = page.getByRole('textbox', { name: 'Page content' });
  const controls = [
    headerButton('Settings'),
    page.getByRole('treeitem', { name: 'second.md' }),
    page.getByRole('button', { name: 'note.md', exact: true }),
    page.getByTestId('editor-toolbar'),
    page.getByRole('tab', { name: 'Outline' }),
    page.getByRole('textbox', { name: 'Ask AI' }),
    page.getByRole('button', { name: 'Chat history' }),
    page.getByRole('separator', { name: 'Resize Agents' }),
  ];
  for (const control of controls) await expect.element(control).toBeVisible();
  const frame = controls.map((control) => control.element());
  const targets = frame.map((control) => {
    const root = control.getRootNode();
    return root instanceof ShadowRoot ? root.host : control;
  });
  for (const target of targets) expect(takesTheClick(target)).toBe(true);
  const text = page.getByText('A note.', { exact: true });
  const textPosition = () => {
    const range = document.createRange();
    range.selectNodeContents(text.element());
    const { left, top } = range.getBoundingClientRect();
    return { left, top };
  };
  await document.fonts.ready;
  const position = textPosition();
  const panelWidth = widthOf(informationPanel());
  const divider = page
    .getByRole('separator', { name: 'Resize document panel' })
    .element()
    .getBoundingClientRect();
  headerButton('Settings').element().focus();
  await expect.element(headerButton('Settings')).toHaveFocus();

  act(() => reportLocalBrainMismatch());
  const reload = page.getByRole('button', { name: 'Reload tab' });
  await expect.element(reload).toBeVisible();
  await expect.element(editor).toHaveAttribute('aria-readonly', 'true');
  await expect
    .poll(() => targets.some((target) => target.contains(document.activeElement)))
    .toBe(false);
  expectOnScreen(...frame);
  for (const target of targets)
    expect(takesTheClick(target), target.getAttribute('aria-label') ?? target.tagName).toBe(false);
  await expect.element(text).toBeVisible();
  expect(textPosition()).toEqual(position);
  const edge = { x: divider.left + divider.width / 2, y: divider.top + divider.height / 2 };
  await userEvent.pointer([{ coords: edge }, { keys: '[MouseLeft>]', coords: edge }]);
  await userEvent.pointer({ coords: { x: edge.x - 100, y: edge.y } });
  const widthWhileHeld = widthOf(informationPanel());
  await userEvent.pointer({ keys: '[/MouseLeft]' });
  expect(widthWhileHeld).toBe(panelWidth);
  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
  await expect.element(page.getByRole('dialog')).toHaveLength(1);
  await expect.element(reload).toBeVisible();
});

test.each([
  ['Files', () => page.getByRole('button', { name: /^Show Files / }).click()],
  ['the document panel', () => page.getByRole('button', { name: /^Show panel / }).click()],
  ['Agents', () => paneButton('Agents').click()],
  ['Brain settings', () => userEvent.keyboard('{ControlOrMeta>},{/ControlOrMeta}')],
] as const)(
  'when another brain answers, a narrow window that shows %s goes back to the readable page',
  async (_name, open) => {
    await openNote();
    await page.viewport(510, 820);
    const text = page.getByText('A note.', { exact: true });
    await expect.poll(() => takesTheClick(text.element())).toBe(true);
    const pageWidth = widthOf(editorCard());
    const agents = paneButton('Agents').element();
    await open();
    await expect.poll(() => takesTheClick(text.element())).toBe(false);

    act(() => reportLocalBrainMismatch());
    await expect.element(page.getByRole('button', { name: 'Reload tab' })).toBeVisible();
    await expect.poll(() => takesTheClick(text.element())).toBe(true);
    await expect.element(text).toBeVisible();
    await expect.poll(() => widthOf(editorCard())).toBe(pageWidth);
    expect(shownCovers()).toEqual([]);
    await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  },
);
