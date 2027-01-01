import { describe, expect, onTestFinished, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { attachRelaunchStateSubscribers, resetRelaunchStoreForTest } from '@/lib/relaunch-store';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import type { BrainFilesStandIn } from '@/test-utils/brain-files-stand-in.test-helper';
import { assetItem } from '@/test-utils/file-items.test-helper';
import { emulateForcedColors } from '../../tests/foundation/forced-colors.test-helper';
import { markContrast } from '../../tests/foundation/painted-contrast.test-helper';
import { applyTheme, DEFAULT_THEME_CASES } from '../../tests/foundation/theme-cases.test-helper';
import { settleAnimations } from '../../tests/foundation/theme-contrast.test-helper';
import { nameInTheTabMenu, openFilesWindow, shownAddress } from './file-tree-changes.test-helper';
import {
  anotherPersonAdds,
  anotherPersonTrashes,
  changesHaveLanded,
  clickBelowTheRows,
  eventually,
  findInTree,
  focusedInTree,
  focusRow,
  foldFromPinnedHeader,
  HIGHLIGHTED_NAME_COLOR,
  inTree,
  isListingOf,
  markHighlightedNames,
  nameColor,
  pointBelowTheRows,
  scrollTreeBy,
  selectedRowNames,
  toggleFolderByCaret,
  trashQuestion,
  treeRow,
  treeScroller,
  twoFrames,
} from './file-tree-window.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const documentText = (path: string) => `The text of ${path}`;

const numbered = (name: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${name}-${String(index).padStart(2, '0')}.md`);

function openTreeWindow(
  documents: readonly string[],
  options: Pick<Parameters<typeof openPaneWindow>[0] & object, 'viewport' | 'answerRequest'> = {},
) {
  return openPaneWindow({ documents, documentText, ...options });
}

async function pageIsOpen(path: string): Promise<void> {
  await expect.element(page.getByText(documentText(path), { exact: true })).toBeVisible();
}

async function open(address: string, path: string): Promise<void> {
  window.location.hash = address;
  await pageIsOpen(path);
}

function writtenPage(): HTMLElement {
  const editor = page.getByRole('textbox', { name: 'Page content', exact: true }).element();
  if (!(editor instanceof HTMLElement)) throw new Error('No page is open to write in');
  return editor;
}

async function foldAtlasFromPinnedHeader(options?: { modifiers: ['Alt'] }): Promise<void> {
  await expect.element(treeRow('Plan-00.md')).toBeVisible();
  await foldFromPinnedHeader('Atlas', options);
  await twoFrames();
  await expect.element(treeRow('Atlas')).toHaveAttribute('aria-expanded', 'false');
  await expect.element(treeRow('Atlas')).toBeInViewport();
  expect(treeRow('Plan-00.md').elements()).toEqual([]);
}

test('folding a folder from its pinned header brings its row into view and leaves the open page open', async () => {
  await openTreeWindow([
    'Overview.md',
    'Atlas/Section/Reading list.md',
    ...numbered('Atlas/Plan', 60),
    ...numbered('Reference', 40),
  ]);
  await open('#/Overview.md', 'Overview.md');
  await toggleFolderByCaret('Atlas');
  await foldAtlasFromPinnedHeader();
  expect(window.location.hash).toBe('#/Overview.md');
  await pageIsOpen('Overview.md');
  expect(selectedRowNames()).toEqual(['Overview.md']);

  await open('#/Atlas/Plan-00.md', 'Atlas/Plan-00.md');
  await foldAtlasFromPinnedHeader();
  expect(window.location.hash).toBe('#/Atlas/Plan-00.md');
  await pageIsOpen('Atlas/Plan-00.md');
  expect(focusedInTree()).toBe('Atlas');
  expect(selectedRowNames()).toEqual([]);

  await toggleFolderByCaret('Atlas');
  await foldAtlasFromPinnedHeader({ modifiers: ['Alt'] });
  expect(window.location.hash).toBe('#/Atlas/Plan-00.md');
  await pageIsOpen('Atlas/Plan-00.md');

  await toggleFolderByCaret('Atlas');
  await treeRow('Section').click();
  const folderPage = page.getByRole('main').getByRole('table').getByRole('link');
  await expect.element(folderPage).toMatchTextContent('Reading list');
  await foldAtlasFromPinnedHeader();
  expect(window.location.hash).toBe('#/Atlas/Section/');
  await expect.element(folderPage).toMatchTextContent('Reading list');
  expect(document.querySelector('[data-active-tab="true"]')?.textContent).toContain('Section');
});

test('a folder opens and folds on each click, stays as it was left, and opens for a page a person goes to', async () => {
  let listings = 0;
  await openTreeWindow(
    ['Overview.md', 'Field notes/Check in.md', 'Field notes/2026/May.md', 'Other/Note.md'],
    {
      answerRequest: (url, _init, files) => {
        if (isListingOf(url, 'Field notes', files)) listings += 1;
        return undefined;
      },
    },
  );
  const folder = treeRow('Field notes');
  for (const expanded of ['true', 'false', 'true']) {
    await folder.click();
    await expect.element(folder).toHaveAttribute('aria-expanded', expanded);
  }
  await expect.element(treeRow('Check in.md')).toBeVisible();
  expect(listings).toBe(1);
  await treeRow('Check in.md').click();
  await pageIsOpen('Field notes/Check in.md');
  expect(selectedRowNames()).toEqual(['Check in.md']);
  await focusRow('Field notes');
  await userEvent.keyboard('{ArrowLeft}');
  await twoFrames();
  await expect.element(folder).toHaveAttribute('aria-expanded', 'true');
  await expect.element(treeRow('Check in.md')).toBeVisible();
  await folder.click();
  await expect.element(folder).toHaveAttribute('aria-expanded', 'false');
  await eventually(() => window.location.hash).toBe('#/Field%20notes/');
  await twoFrames();
  await expect.element(folder).toHaveAttribute('aria-expanded', 'false');

  await folder.click();
  await toggleFolderByCaret('2026');
  await expect.element(treeRow('May.md')).toBeVisible();
  await open('#/Overview.md', 'Overview.md');
  await eventually(selectedRowNames).toEqual(['Overview.md']);
  await expect.element(treeRow('May.md')).toBeVisible();
  await focusRow('Field notes');
  await userEvent.keyboard('{ArrowLeft}');
  await expect.element(folder).toHaveAttribute('aria-expanded', 'false');
  await focusRow('Other');
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(treeRow('Note.md')).toBeVisible();
  await expect.element(folder).toHaveAttribute('aria-expanded', 'false');
  expect(treeRow('May.md').elements()).toEqual([]);

  await open('#/Field%20notes/Check%20in.md', 'Field notes/Check in.md');
  await expect.element(treeRow('Check in.md')).toHaveAttribute('aria-selected', 'true');
  await toggleFolderByCaret('Field notes');
  await expect.element(treeRow('Check in.md')).not.toBeInTheDocument();
  await pageIsOpen('Field notes/Check in.md');
  expect(window.location.hash).toBe('#/Field%20notes/Check%20in.md');
  await treeRow('Overview.md').click();
  await pageIsOpen('Overview.md');
  await expect.element(folder).toHaveAttribute('aria-expanded', 'false');
  window.history.back();
  await pageIsOpen('Field notes/Check in.md');
  await expect.element(folder).toHaveAttribute('aria-expanded', 'true');
  await expect.element(treeRow('Check in.md')).toHaveAttribute('aria-selected', 'true');
});

test('after a click below the rows New file goes to the top level, until another page opens', async () => {
  const { files } = await openTreeWindow([
    'Overview.md',
    'Notes/Draft.md',
    'Notes/Second.md',
    ...numbered('Atlas/Plan', 60),
  ]);
  const createFile = async (name: string) => {
    await page
      .getByTestId('sidebar-toolbar')
      .getByRole('button', { name: 'New file', exact: true })
      .click();
    await inTree('[data-item-rename-input]');
    await userEvent.keyboard(`${name}{Enter}`);
    await expect.element(treeRow(`${name}.md`)).toBeVisible();
    await eventually(() => files.listed().map((item) => item.path)).toContainEqual(
      expect.stringMatching(new RegExp(`(^|/)${name}\\.md$`)),
    );
    return files.listed().find((item) => item.path.endsWith(`${name}.md`))?.path;
  };
  await open('#/Notes/Draft.md', 'Notes/Draft.md');
  await eventually(selectedRowNames).toEqual(['Draft.md']);
  const { scroller } = await pointBelowTheRows();
  const skills = page.getByTestId('skills-dock').element().getBoundingClientRect();
  const row = treeRow('Draft.md').element().getBoundingClientRect();
  expect(skills.top - scroller.getBoundingClientRect().bottom).toBeLessThan(row.height);

  const nothingChosen = async () => {
    await clickBelowTheRows();
    await eventually(selectedRowNames).toEqual([]);
    await expect.element(treeRow('Draft.md')).toBeVisible();
    expect(window.location.hash).toBe('#/Notes/Draft.md');
  };
  await nothingChosen();
  await open('#/Notes/Second.md', 'Notes/Second.md');
  await eventually(selectedRowNames).toEqual(['Second.md']);
  expect(await createFile('Beside it')).toBe('Notes/Beside it.md');

  await open('#/Notes/Draft.md', 'Notes/Draft.md');
  await eventually(selectedRowNames).toEqual(['Draft.md']);
  await nothingChosen();
  await toggleFolderByCaret('Atlas');
  await foldAtlasFromPinnedHeader();
  await pageIsOpen('Notes/Draft.md');
  expect(await createFile('At the top')).toBe('At the top.md');
});

test('a folder or page dropped below the rows moves to the top level, and the open page goes with it', async () => {
  const { files } = await openTreeWindow(['Overview.md', 'Trip/Photos/Beach.md', 'Trip/Plan.md']);
  await open('#/Trip/Photos/Beach.md', 'Trip/Photos/Beach.md');
  await expect.element(treeRow('Photos')).toHaveAttribute('aria-level', '2');
  await expect.element(treeRow('Beach.md')).toBeVisible();
  const { scroller, position } = await pointBelowTheRows();

  await userEvent.dragAndDrop(treeRow('Photos'), scroller, { targetPosition: position });

  await eventually(() => window.location.hash).toBe('#/Photos/Beach.md');
  await expect.element(treeRow('Photos')).toHaveAttribute('aria-level', '1');
  await eventually(selectedRowNames).toEqual(['Beach.md']);
  await pageIsOpen('Trip/Photos/Beach.md');

  await userEvent.dragAndDrop(treeRow('Plan.md'), scroller, { targetPosition: position });

  await expect.element(treeRow('Plan.md')).toHaveAttribute('aria-level', '1');
  await eventually(() => files.listed().map((item) => item.path)).toEqual([
    'Overview.md',
    'Trip',
    'Photos',
    'Photos/Beach.md',
    'Plan.md',
  ]);
  await changesHaveLanded();
  expect(window.location.hash).toBe('#/Photos/Beach.md');
});

test('Search files finds names with either Unicode spelling of accents', async () => {
  const name = 'Re\u0301sume\u0301.md';
  await openTreeWindow([name, 'Chloé.md', 'Cafe\u0301.md']);
  await page.getByRole('button', { name: 'Search files', exact: true }).click();
  const search = page.getByRole('textbox', { name: 'Search files', exact: true });
  await search.fill('Résumé');
  await expect.element(treeRow('Chloé.md')).not.toBeInTheDocument();
  await expect.element(treeRow(name)).toBeVisible();
  await search.fill('chloe\u0301');
  await expect.element(treeRow(name)).not.toBeInTheDocument();
  await expect.element(treeRow('Chloé.md')).toBeVisible();
  await expect.element(search).toHaveValue('chloe\u0301');
  await search.fill('Re\u0301sume');
  await expect.element(treeRow('Chloé.md')).not.toBeInTheDocument();
  await expect.element(treeRow(name)).toBeVisible();
  await search.fill('cafe');
  await expect.element(treeRow(name)).not.toBeInTheDocument();
  await expect.element(treeRow('Cafe\u0301.md')).toBeVisible();
});

test('the Menu key opens the highlighted file menu from Search files', async () => {
  await openTreeWindow(['Overview.md', 'Plan A.md', 'Plan B.md']);
  await page.getByRole('button', { name: 'Search files', exact: true }).click();
  await eventually(focusedInTree).toBe('Search files');
  await userEvent.keyboard('plan');
  await expect.element(treeRow('Overview.md')).not.toBeInTheDocument();
  await userEvent.keyboard('{ArrowDown}{ContextMenu}');
  await expect.element(page.getByRole('menu')).toHaveFocus();
  await expect.element(treeRow('Overview.md')).toBeVisible();
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  expect(await inTree('[data-item-rename-input]')).toHaveValue('Plan B.md');
});

test('in a contrast theme the open page has a double frame while a search stands on it, and a single one once its words are gone', async () => {
  await openTreeWindow(['Overview.md', 'Plan.md']);
  await treeRow('Plan.md').click();
  await pageIsOpen('Plan.md');
  await focusRow('Plan.md');
  await emulateForcedColors('light');
  const frame = () => getComputedStyle(treeRow('Plan.md').element(), '::before').outlineStyle;

  await userEvent.keyboard('plan');
  await expect.element(treeRow('Overview.md')).not.toBeInTheDocument();
  expect(selectedRowNames()).toEqual(['Plan.md']);
  expect(frame()).toBe('double');

  await userEvent.clear(page.getByRole('textbox', { name: 'Search files', exact: true }));
  await expect.element(treeRow('Overview.md')).toBeVisible();
  expect(selectedRowNames()).toEqual(['Plan.md']);
  expect(frame()).toBe('solid');
});

test('right-click in a rename field leaves the draft and the browser menu alone', async () => {
  const { files } = await openTreeWindow(['Overview.md']);
  await focusRow('Overview.md');
  await userEvent.keyboard('{F2}');
  const input = await inTree('[data-item-rename-input]');
  await userEvent.fill(input, 'Draft.md');
  const menus: Event[] = [];
  input.addEventListener('contextmenu', (event) => menus.push(event), { once: true });
  await userEvent.click(input, { button: 'right' });

  expect(menus.map((menu) => menu.defaultPrevented)).toEqual([false]);
  expect(input.matches(':focus')).toBe(true);
  expect(input).toHaveValue('Draft.md');
  expect(page.getByRole('menu').elements()).toEqual([]);
  expect(files.listed().map((item) => item.path)).toEqual(['Overview.md']);
});

test('typing on a row searches every folder, Delete edits the typed text, and Enter opens the match and brings the rows back', async () => {
  await openTreeWindow(['haystack.md', 'needle two.md', 'Vault/Deep/needle.md', 'Sealed/lost.md'], {
    answerRequest: (url, _init, files) =>
      isListingOf(url, 'Sealed', files) ? new Response('{}', { status: 500 }) : undefined,
  });
  const search = page.getByRole('textbox', { name: 'Search files', exact: true });
  const status = page.getByTestId('file-tree-search-status');
  expect(search.elements()).toEqual([]);
  await expect.element(treeRow('Vault')).toHaveAttribute('aria-expanded', 'false');
  await treeRow('haystack.md').click();
  await pageIsOpen('haystack.md');
  await focusRow('haystack.md');

  await userEvent.keyboard('Xneedle');
  await expect.element(search).toHaveValue('Xneedle');
  await expect
    .element(page.getByRole('status').filter({ hasText: 'results can be incomplete' }))
    .toBeVisible();
  await expect.element(status).toHaveTextContent('');
  expect(selectedRowNames()).toEqual([]);
  await userEvent.keyboard('{Home}{Delete}');
  await expect.element(search).toHaveValue('needle');
  expect(page.getByRole('alertdialog').elements()).toEqual([]);
  await expect.element(treeRow('needle.md')).toBeVisible();
  await expect.element(treeRow('haystack.md')).not.toBeInTheDocument();

  await userEvent.keyboard('{Enter}');

  await pageIsOpen('Vault/Deep/needle.md');
  await expect.element(search).not.toBeInTheDocument();
  await expect.element(treeRow('haystack.md')).toBeVisible();
  await expect.element(treeRow('Deep')).toHaveAttribute('aria-level', '2');
  expect(await trashQuestion()).toBe('Move needle.md to the Trash');

  await userEvent.keyboard('needle');
  await expect.element(treeRow('haystack.md')).not.toBeInTheDocument();
  expect(selectedRowNames()).toEqual(['needle.md']);
  await userEvent.keyboard('{ArrowDown}{Enter}');
  await pageIsOpen('needle two.md');
  await eventually(selectedRowNames).toEqual(['needle two.md']);
});

test('a page another person adds to the folder a person typed on shows in the search that had found nothing, and Enter opens it', async () => {
  const { files } = await openTreeWindow(['Notes.md', 'Vault/Old.md']);
  await focusRow('Vault');
  await userEvent.keyboard('plan');
  const nothing = page.getByRole('status').filter({ hasText: 'No files match' });
  await expect.element(nothing).toBeVisible();

  anotherPersonAdds(files, 'Vault/Plan.md');

  await expect.element(treeRow('Plan.md')).toBeVisible();
  await expect.element(nothing).not.toBeInTheDocument();
  await userEvent.keyboard('{Enter}');
  await pageIsOpen('Vault/Plan.md');
});

test('another person’s changes during a search leave the chosen match and the scroll where they were, and otherwise Enter opens the first match', async () => {
  const { files } = await openTreeWindow(
    [...numbered('Plan', 40), 'Plans/May.md', 'Notes.md', 'Docs/Overview.md'],
    { viewport: SHORT_WINDOW },
  );
  const searchForPlans = async () => {
    await page.getByRole('button', { name: 'Search files', exact: true }).click();
    await page.getByRole('textbox', { name: 'Search files', exact: true }).fill('plan');
    await expect.element(treeRow('Notes.md')).not.toBeInTheDocument();
    await expect.element(treeRow('May.md')).toBeVisible();
  };

  await searchForPlans();
  await userEvent.keyboard('{ArrowDown}'.repeat(30));
  await userEvent.keyboard('{ArrowUp}'.repeat(3));
  await expect.element(treeRow('Plan-26.md')).toBeInViewport();
  const scroller = await treeScroller();
  const scrolled = scroller.scrollTop;
  expect(scrolled).toBeGreaterThan(0);
  anotherPersonAdds(files, 'Plan-26a.md');
  await expect.element(treeRow('Plan-26a.md')).toBeInViewport();
  expect(scroller.scrollTop).toBe(scrolled);
  await userEvent.keyboard('{Enter}');
  await pageIsOpen('Plan-26.md');

  await searchForPlans();
  await userEvent.keyboard('{ArrowDown}{ArrowUp}');
  anotherPersonAdds(files, 'Plans/April.md');
  await expect.element(treeRow('April.md')).toBeVisible();
  await userEvent.keyboard('{Enter}');
  await pageIsOpen('Plans/May.md');

  await searchForPlans();
  anotherPersonAdds(files, 'Plans/A day off.md');
  await expect.element(treeRow('A day off.md')).toBeVisible();
  await userEvent.keyboard('{Enter}');
  await pageIsOpen('Plans/A day off.md');

  await open('#/Notes.md', 'Notes.md');
  await searchForPlans();
  await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
  anotherPersonTrashes(files, 'Plan-00.md');
  await expect.element(treeRow('Plan-00.md')).not.toBeInTheDocument();
  await userEvent.keyboard('{Enter}');
  await pageIsOpen('Plans/A day off.md');

  await searchForPlans();
  await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
  anotherPersonTrashes(files, 'Plan-01.md');
  await expect.element(treeRow('Plan-01.md')).not.toBeInTheDocument();
  anotherPersonAdds(files, 'Plans/A break.md');
  await expect.element(treeRow('A break.md')).toBeVisible();
  await userEvent.keyboard('{Enter}');
  await pageIsOpen('Plans/A break.md');

  await open('#/Docs/Overview.md', 'Docs/Overview.md');
  await searchForPlans();
  await userEvent.keyboard('{ArrowDown}');
  anotherPersonAdds(files, 'Plans/A 1.md');
  await expect.element(treeRow('A 1.md')).toBeVisible();
  await userEvent.keyboard('{Enter}');
  await pageIsOpen('Plans/A day off.md');
});

test('leaving a nested file after folding its page opens the row clicked below it', async () => {
  await openTreeWindow(['A.md', 'A.csv', 'B.md', 'C.md']);
  await page.getByRole('button', { name: 'Tree view options' }).click();
  await page.getByTestId('tree-options-sort').click();
  await page.getByTestId('tree-options-sort-folders_nests_files').click();

  const parent = treeRow('A.md');
  await expect.element(parent).toHaveAttribute('aria-expanded', 'false');
  const toggle = parent.element().querySelector('[data-ok-nest-toggle]');
  if (!toggle) throw new Error('Missing nested file toggle');
  await userEvent.click(toggle);
  await treeRow('A.csv').click();
  await expect.element(treeRow('A.csv')).toHaveAttribute('aria-selected', 'true');
  await userEvent.click(toggle);
  await treeRow('B.md').click();

  expect(window.location.hash).toBe('#/B.md');
  await pageIsOpen('B.md');
});

test('a click opens each kind of file in the one preview tab, or in the blank tab in front, and a double click keeps the tab', async () => {
  await openPaneWindow({
    documents: ['Overview.md', 'plan.md', 'plan.mdx', 'Docs/Guide.md', 'bare/Makefile'],
    items: ['LICENSE', 'VERSION', 'package.json'].map((path) => assetItem(path)),
  });
  const tabs = () => document.querySelectorAll('[data-editor-tab-sortable]').length;
  for (const [row, address] of [
    ['plan.mdx', '#/plan.mdx'],
    ['plan.md', '#/plan.md'],
    ['VERSION', '#/__asset__/VERSION'],
    ['LICENSE', '#/LICENSE'],
    ['package.json', '#/package.json'],
    ['Docs', '#/Docs/'],
  ] as const) {
    await treeRow(row).click();
    await eventually(() => window.location.hash).toBe(address);
    await eventually(selectedRowNames).toEqual([row]);
    await eventually(tabs).toBe(1);
  }
  const tabNames = () =>
    Array.from(document.querySelectorAll('[data-editor-tab-sortable]'), (tab) => tab.textContent);
  await page.getByRole('button', { name: 'New tab', exact: true }).click();
  await eventually(tabNames).toContain('New tab');
  await treeRow('plan.md').click();
  await eventually(() => window.location.hash).toBe('#/plan.md');
  await eventually(tabNames).not.toContain('New tab');
  window.location.hash = '#/bare/Makefile';
  await eventually(selectedRowNames).toEqual(['Makefile']);

  await treeRow('plan.md').dblClick();
  await eventually(() => window.location.hash).toBe('#/plan.md');
  const kept = tabs();
  await treeRow('Docs').dblClick();
  await eventually(() => window.location.hash).toBe('#/Docs/');
  await eventually(tabs).toBe(kept + 1);
  await treeRow('plan.mdx').click();
  await eventually(() => window.location.hash).toBe('#/plan.mdx');
  await eventually(tabs).toBe(kept + 1);
});

test('Files keeps its rows and says why when a folder or the server cannot be read, and is quiet once it can', async () => {
  let refused = true;
  let reachable = true;
  const { files, bridge } = await openTreeWindow(['Overview.md', 'Sealed/Letter.md'], {
    answerRequest: (url, _init, files) => {
      if (!url.pathname.endsWith('/files') && !url.pathname.endsWith('/folders/revisions'))
        return undefined;
      if (!reachable) throw new TypeError('Failed to fetch');
      if (!refused || !isListingOf(url, 'Sealed', files)) return undefined;
      return publicApiError(500, 'INTERNAL_ERROR', 'This folder is sealed.');
    },
  });
  const sidebar = page.getByRole('navigation', { name: 'File sidebar', exact: true });
  const problem = sidebar.getByRole('alert');
  const restart = sidebar.getByRole('button', { name: 'Restart server', exact: true });

  await toggleFolderByCaret('Sealed');
  await expect.element(problem).toMatchTextContent('This folder is sealed.');
  expect(restart.elements()).toEqual([]);
  await expect.element(treeRow('Overview.md')).toBeVisible();
  refused = false;
  await toggleFolderByCaret('Sealed');
  await toggleFolderByCaret('Sealed');
  await expect.element(treeRow('Letter.md')).toBeVisible();
  await expect.element(problem).not.toBeInTheDocument();

  reachable = false;
  anotherPersonAdds(files, 'New.md');
  await expect.element(problem).toMatchTextContent('Could not reach server');
  await expect.element(restart).toBeVisible();
  await expect.element(treeRow('Letter.md')).toBeVisible();
  await expect.element(treeRow('Overview.md')).toBeVisible();

  reachable = true;
  anotherPersonAdds(files, 'Newer.md');
  await expect.element(treeRow('Newer.md')).toBeVisible();
  await expect.element(problem).not.toBeInTheDocument();

  if (window.okDesktop === undefined) throw new Error('This window has no desktop app');
  onTestFinished(attachRelaunchStateSubscribers(window.okDesktop));
  onTestFinished(resetRelaunchStoreForTest);
  bridge.updateEvents.relaunching({ version: '9.9.9' });
  reachable = false;
  anotherPersonAdds(files, 'Newest.md');
  const relaunch = sidebar.getByText('Relaunching to install the update…', { exact: true });
  await expect.element(relaunch).toBeVisible();
  expect(problem.elements()).toEqual([]);
  expect(restart.elements()).toEqual([]);
  reachable = true;
  bridge.updateEvents.relaunchFailed({ version: '9.9.9', message: 'aborted' });
  await expect.element(treeRow('Newest.md')).toBeVisible();
  await expect.element(relaunch).not.toBeInTheDocument();
  expect(problem.elements()).toEqual([]);
});

test('a file search with no match says so right below the search box and shows no row or row menu', async () => {
  await openTreeWindow(['haystack.md', 'Vault/needle.md']);
  await open('#/haystack.md', 'haystack.md');
  await treeRow('haystack.md').hover();
  const menuAnchor = await inTree('[data-type="context-menu-anchor"]');
  expect(menuAnchor.checkVisibility()).toBe(true);
  await page.getByRole('button', { name: 'Search files', exact: true }).click();
  await eventually(focusedInTree).toBe('Search files');
  await userEvent.keyboard('needlezzz');

  const status = page.getByRole('status').filter({ hasText: 'No files match' });
  await expect.element(status).toBeVisible();
  expect(page.getByRole('treeitem').elements()).toEqual([]);
  expect(menuAnchor.checkVisibility()).toBe(false);
  const box = (await inTree('[data-file-tree-search-input]')).getBoundingClientRect();
  const gap = status.element().getBoundingClientRect().top - box.bottom;
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThan(box.height);
  await userEvent.keyboard('{F2}');
  expect(status.element()).toBeVisible();

  await userEvent.keyboard('{Enter}');
  expect(window.location.hash).toBe('#/haystack.md');
  expect(status.element()).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(treeRow('haystack.md')).toBeVisible();
  await expect.element(status).not.toBeInTheDocument();

  for (const key of ['{Shift>}{F10}{/Shift}', '{ContextMenu}']) {
    await page.getByRole('button', { name: 'Search files', exact: true }).click();
    await eventually(focusedInTree).toBe('Search files');
    await userEvent.keyboard('needlezzz');
    await expect.element(status).toBeVisible();
    await userEvent.keyboard(key);
    await expect.element(page.getByRole('menuitem', { name: 'New file' })).toBeVisible();
    expect(page.getByRole('menuitem', { name: 'Rename' }).elements()).toEqual([]);
    await userEvent.keyboard('{Escape}');
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
  }
});

const BESIDE_THE_RESULTS = [
  {
    place: 'on "No files match"',
    query: 'needlezzz',
    press: (button: 'left' | 'right') =>
      page.getByRole('status').filter({ hasText: 'No files match' }).click({ button }),
  },
  {
    place: 'below the one result',
    query: 'Plan-00',
    press: async (button: 'left' | 'right') => {
      const scroller = await treeScroller();
      const { top } = scroller.getBoundingClientRect();
      const [only] = page.getByRole('treeitem').elements();
      const result = only.getBoundingClientRect();
      const position = { x: 40, y: result.bottom + result.height / 2 - top };
      await userEvent.click(scroller, { button, position });
    },
  },
];

interface FilesBeforeSearch {
  count?: number;
  openPage?: string;
  row?: string;
}

async function searchFiles(
  query: string,
  { count = 6, openPage = 'Plan-05.md', row = openPage }: FilesBeforeSearch = {},
) {
  await openTreeWindow(numbered('Plan', count));
  await open(`#/${openPage}`, openPage);
  await expect.element(treeRow(openPage)).toBeVisible();
  if (row !== openPage) {
    treeRow(openPage).element().focus();
    await userEvent.keyboard('{ArrowDown}');
    await eventually(focusedInTree).toBe(row);
  }
  await page.getByRole('button', { name: 'Search files', exact: true }).click();
  await eventually(focusedInTree).toBe('Search files');
  await userEvent.keyboard(query);
  await expect.element(treeRow(openPage)).not.toBeInTheDocument();
}

test.each(BESIDE_THE_RESULTS)(
  'a right-click $place opens the menu of Files, not of a file the search hides',
  async ({ query, press }) => {
    await searchFiles(query);

    await press('right');

    await expect.element(page.getByRole('menuitem', { name: 'New file' })).toBeVisible();
    expect(page.getByRole('menuitem', { name: 'Rename' }).elements()).toEqual([]);
  },
);

test.each([
  ...BESIDE_THE_RESULTS.map((place) => ({ ...place, row: 'Plan-60.md' })),
  { ...BESIDE_THE_RESULTS[1], query: 'Plan-79', row: 'Plan-61.md' },
])(
  'Escape in the menu of Files, opened $place for "$query", leaves the keyboard on $row as before the search, where Cut takes it and typing searches again',
  async ({ query, press, row }) => {
    await searchFiles(query, { count: 80, openPage: 'Plan-60.md', row });
    await press('right');
    const menu = page.getByRole('menu', { name: 'Files', exact: true });
    await expect.element(menu).toHaveFocus();

    await userEvent.keyboard('{Escape}');

    await expect.element(menu).not.toBeInTheDocument();
    await eventually(focusedInTree).toBe(row);
    await userEvent.keyboard('{ControlOrMeta>}x{/ControlOrMeta}');
    await expect.element(page.getByText(`Cut: ${row}`, { exact: true })).toBeInTheDocument();
    await userEvent.keyboard('p');
    await eventually(focusedInTree).toBe('Search files');
  },
);

test.each(BESIDE_THE_RESULTS)('a left-click $place ends the search', async ({ query, press }) => {
  await searchFiles(query);

  await press('left');

  await expect.element(treeRow('Plan-05.md')).toBeVisible();
});

const SHORT_WINDOW = { width: 1600, height: 480 };

function hidingUntilListed(path: string) {
  const state = { listed: false };
  const answerRequest = (url: URL, init: RequestInit, files: BrainFilesStandIn) => {
    if (state.listed || !isListingOf(url, '', files)) return undefined;
    const answered = files.answer(url, init);
    if (answered === undefined) return undefined;
    return answered.json().then((body: { items: { path: string }[] }) =>
      Response.json({
        ...body,
        items: body.items.filter((item) => item.path !== path),
        folderRevision: 'before',
      }),
    );
  };
  return { state, answerRequest };
}

test('selected and hovered file names stay readable in Solarized and after switching back', async () => {
  await openTreeWindow(['Packing.md', 'Hotel.md']);
  await open('#/Packing.md', 'Packing.md');
  await eventually(selectedRowNames).toEqual(['Packing.md']);
  await eventually(() =>
    document.documentElement.hasAttribute('data-theme-color-transitions'),
  ).toBe(true);
  onTestFinished(() => {
    delete document.documentElement.dataset.colorTheme;
    document.documentElement.classList.remove('dark');
  });
  const hotel = treeRow('Hotel.md');
  await hotel.hover();
  await document.fonts.ready;

  for (const theme of [{ id: 'solarized', kind: 'dark' } as const, ...DEFAULT_THEME_CASES]) {
    applyTheme(theme);
    await settleAnimations();
    expect(selectedRowNames()).toEqual(['Packing.md']);
    expect(hotel.element().matches(':hover')).toBe(true);
    for (const path of ['Packing.md', 'Hotel.md']) {
      const name = await inTree(`[data-item-path="${path}"] [data-item-section="content"]`);
      expect
        .soft(await markContrast(name), `${theme.id} ${theme.kind} ${path}`)
        .toBeGreaterThanOrEqual(theme.id === 'default' ? 4.5 : 3);
    }
  }
});

test('a pinned folder under the pointer goes back to its plain look while Files scrolls', async () => {
  await openTreeWindow(['Overview.md', ...numbered('Atlas/Plan', 60)]);
  await open('#/Atlas/Plan-00.md', 'Atlas/Plan-00.md');
  await scrollTreeBy(600);
  const pinned = await inTree('[data-file-tree-sticky-path="Atlas/"]');
  const plain = nameColor(pinned);
  markHighlightedNames();
  await userEvent.hover(pinned);
  await eventually(() => nameColor(pinned)).toBe(HIGHLIGHTED_NAME_COLOR);

  (await treeScroller()).dispatchEvent(new WheelEvent('wheel', { deltaY: 40 }));

  expect(findInTree('[data-is-scrolling]')).not.toBeNull();
  expect(pinned.matches(':hover')).toBe(true);
  expect(nameColor(pinned)).toBe(plain);
});

test('a page opened from anywhere shows as the one selected row in its opened folders, and each row names its full path', async () => {
  await openTreeWindow(
    [
      'Overview.md',
      ...Array.from({ length: 11 }, (_, index) => `Area ${index + 10}/Note.md`),
      'zz Trips/2026/Arrival.md',
      'zz Trips/Home.md',
      ...numbered('zz Trips/2026/Day', 20),
    ],
    { viewport: SHORT_WINDOW },
  );
  await open('#/Overview.md', 'Overview.md');
  await eventually(selectedRowNames).toEqual(['Overview.md']);
  const editor = writtenPage();
  editor.focus();
  expect(document.activeElement).toBe(editor);
  const scroller = await treeScroller();
  const before = scroller.scrollTop;

  await open('#/zz%20Trips/2026/Arrival.md', 'zz Trips/2026/Arrival.md');

  await expect.element(treeRow('Arrival.md')).toBeInViewport();
  await eventually(selectedRowNames).toEqual(['Arrival.md']);
  expect(scroller.scrollTop).toBeGreaterThan(before);
  expect(focusedInTree()).toBeNull();
  const skills = page.getByTestId('skills-dock').element();
  expect(scroller.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    skills.getBoundingClientRect().top + 1,
  );
  await expect.element(treeRow('Arrival.md')).toHaveAttribute('title', 'zz Trips/2026/Arrival.md');
  await expect.element(treeRow('2026')).toHaveAttribute('title', 'zz Trips/2026');
  const fillOf = (name: string) => getComputedStyle(treeRow(name).element()).backgroundColor;
  const selectedFill = fillOf('Arrival.md');
  const restingFill = fillOf('2026');
  expect(selectedFill).not.toBe(restingFill);
  for (const [name, path] of [
    ['Arrival.md', 'zz Trips/2026/Arrival.md'],
    ['2026', 'zz Trips/2026'],
  ] as const) {
    await treeRow(name).hover();
    await eventually(async () => (await inTree('[data-type="context-menu-anchor"]')).title).toBe(
      path,
    );
  }
  expect(fillOf('2026')).not.toBe(restingFill);
  expect(fillOf('Arrival.md')).toBe(selectedFill);
  expect(selectedRowNames()).toEqual(['Arrival.md']);

  await open('#/Overview.md', 'Overview.md');
  await eventually(selectedRowNames).toEqual(['Overview.md']);
  await expect.element(treeRow('Overview.md')).toBeInViewport();
  await expect.element(treeRow('Overview.md')).toHaveAttribute('title', 'Overview.md');
});

test('files that another person adds or trashes leave the keyboard and the scroll where they were', async () => {
  const late = 'zz-late.md';
  const { state, answerRequest } = hidingUntilListed(late);
  const { files } = await openTreeWindow([...numbered('Filler', 20), late, 'Trip/Plan.md'], {
    viewport: SHORT_WINDOW,
    answerRequest,
  });
  const scroller = await treeScroller();
  await open(`#/${late}`, late);
  expect(selectedRowNames()).toEqual([]);
  await focusRow('Trip');

  state.listed = true;
  anotherPersonAdds(files, 'Filler-00a.md');

  await expect.element(treeRow('Filler-00a.md')).toBeVisible();
  await twoFrames();
  expect(focusedInTree()).toBe('Trip');
  expect(scroller.scrollTop).toBe(0);
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(treeRow('Trip')).toHaveAttribute('aria-expanded', 'true');

  await focusRow('Plan.md');
  anotherPersonTrashes(files, 'Trip/Plan.md');
  await expect.element(treeRow('Plan.md')).not.toBeInTheDocument();
  await eventually(focusedInTree).toBe('Trip');
  await scrollTreeBy(2000);
  await eventually(selectedRowNames).toEqual([late]);
  expect(focusedInTree()).toBe('Trip');
});

test('the open page’s row comes into view when it arrives while a person writes, and stays where they scroll it afterwards', async () => {
  const late = 'zz-late.md';
  const { state, answerRequest } = hidingUntilListed(late);
  const { files } = await openTreeWindow([...numbered('Filler', 20), late], {
    viewport: SHORT_WINDOW,
    answerRequest,
  });
  const scroller = await treeScroller();
  await open(`#/${late}`, late);
  const editor = writtenPage();
  editor.focus();
  expect(treeRow(late).elements()).toEqual([]);
  expect(scroller.scrollTop).toBe(0);

  state.listed = true;
  anotherPersonAdds(files, 'Filler-00a.md');

  await expect.element(treeRow(late)).toBeInViewport();
  await eventually(selectedRowNames).toEqual([late]);
  expect(scroller.scrollTop).toBeGreaterThan(0);
  expect(document.activeElement).toBe(editor);
  const settings = page.getByRole('link', { name: 'Brain settings', exact: true }).element();
  if (settings instanceof HTMLElement) settings.focus();
  await userEvent.keyboard('{Tab}');
  await eventually(focusedInTree).toBe(late);

  scroller.scrollTop = 0;
  await expect.element(treeRow('Filler-00.md')).toBeInViewport();
  anotherPersonAdds(files, 'Filler-00b.md');
  await expect.element(treeRow('Filler-00b.md')).toBeVisible();
  await twoFrames();
  expect(scroller.scrollTop).toBe(0);
  expect(focusedInTree()).toBe(late);
});

test('End in Files loads one more page without another scroll', async () => {
  const cursors: string[] = [];
  await openTreeWindow(numbered('Page', 450), {
    answerRequest: (url, _init, files) => {
      const cursor = url.searchParams.get('cursor');
      if (cursor !== null && isListingOf(url, '', files)) cursors.push(cursor);
      return undefined;
    },
  });
  await focusRow('Page-00.md');
  await userEvent.keyboard('{End}');
  await expect.element(treeRow('Page-200.md')).toBeVisible();
  expect(cursors).toEqual(['200']);
});

test('a next page the server refused is asked for again at the end of the list, not while a person scrolls the rows above', async () => {
  let asked = 0;
  await openTreeWindow(numbered('Page', 450), {
    answerRequest: (url, _init, files) => {
      if (url.searchParams.get('cursor') === null || !isListingOf(url, '', files)) return undefined;
      asked += 1;
      return publicApiError(500, 'INTERNAL_ERROR', 'The next page is sealed.');
    },
  });
  await focusRow('Page-00.md');
  await userEvent.keyboard('{End}');
  await expect.element(page.getByText('The next page is sealed.').first()).toBeVisible();
  const scroller = await treeScroller();
  const end = scroller.scrollTop;
  const askedAtTheEnd = asked;

  for (const [top, name] of [
    [0, 'Page-00.md'],
    [end / 2, 'Page-100.md'],
    [0, 'Page-00.md'],
  ] as const) {
    scroller.scrollTop = top;
    await expect.element(treeRow(name)).toBeInViewport();
    await twoFrames();
  }
  expect(asked).toBe(askedAtTheEnd);

  scroller.scrollTop = end;
  await expect.poll(() => asked).toBeGreaterThan(askedAtTheEnd);
});

test.for([
  { way: 'scrolling', moves: -1, browse: () => scrollTreeBy(-160) },
  {
    way: 'the arrow keys',
    moves: 0,
    browse: async () => {
      await focusRow('Overview.md');
      await userEvent.keyboard('{ArrowUp}');
    },
  },
  {
    way: 'a jump to the top and back',
    moves: 0,
    browse: async () => {
      const scroller = await treeScroller();
      const end = scroller.scrollTop;
      scroller.scrollTop = 0;
      await expect.element(treeRow('Note-00.md')).toBeInViewport();
      await twoFrames();
      scroller.scrollTop = end;
    },
  },
])(
  'returning to a tab below a long folder leaves the next page for $way',
  async ({ moves, browse }) => {
    const listings: (string | null)[] = [];
    await openTreeWindow(['Overview.md', ...numbered('Archive/Note', 450)], {
      answerRequest: (url, _init, files) => {
        if (isListingOf(url, 'Archive', files)) listings.push(url.searchParams.get('cursor'));
        return undefined;
      },
    });
    await open('#/Overview.md', 'Overview.md');
    await toggleFolderByCaret('Archive');
    await treeRow('Note-00.md').click();
    await pageIsOpen('Archive/Note-00.md');
    await page.getByRole('button', { name: 'Overview.md', exact: true }).click();
    await pageIsOpen('Overview.md');
    await expect.element(treeRow('Overview.md')).toBeInViewport();
    await eventually(selectedRowNames).toEqual(['Overview.md']);
    await twoFrames();
    expect(listings).toEqual([null]);

    const scroller = await treeScroller();
    const position = scroller.scrollTop;
    await browse();
    await eventually(() => listings).toEqual([null, '200']);
    await expect.element(treeRow('Note-180.md')).toHaveAttribute('aria-setsize', '400');
    expect(Math.sign(scroller.scrollTop - position)).toBe(moves);
  },
);

test('names that arrive above a tab’s page after the switch leave its row in view', async () => {
  const listings: (string | null)[] = [];
  const late = Promise.withResolvers<void>();
  onTestFinished(() => late.resolve());
  await openTreeWindow(['Overview.md', ...numbered('Archive/Note', 650)], {
    answerRequest: (url, init, files) => {
      if (!isListingOf(url, 'Archive', files)) return undefined;
      const cursor = url.searchParams.get('cursor');
      listings.push(cursor);
      const answered = cursor === '200' ? files.answer(url, init) : undefined;
      return answered && late.promise.then(() => answered);
    },
  });
  await open('#/Overview.md', 'Overview.md');
  await toggleFolderByCaret('Archive');
  await treeRow('Note-00.md').click();
  await pageIsOpen('Archive/Note-00.md');
  const scroller = await treeScroller();
  scroller.scrollTop = scroller.scrollHeight;
  await eventually(() => listings).toEqual([null, '200']);
  await page.getByRole('button', { name: 'Overview.md', exact: true }).click();
  await pageIsOpen('Overview.md');
  await eventually(selectedRowNames).toEqual(['Overview.md']);
  const height = scroller.scrollHeight;

  late.resolve();

  await eventually(() => scroller.scrollHeight).toBeGreaterThan(height);
  await expect.element(treeRow('Overview.md')).toBeInViewport();
  await twoFrames();
  expect(listings).toEqual([null, '200']);
});

test.for([
  { failure: 'a refused next page', name: 'Note-185.md' },
  { failure: 'a refused next page', name: 'Note-198.md' },
  { failure: 'a lost connection', name: 'Note-185.md' },
  { failure: 'a lost connection', name: 'Note-198.md' },
])('$failure keeps $name under the pointer', async ({ failure, name }) => {
  const refusal = Promise.withResolvers<void>();
  onTestFinished(() => refusal.resolve());
  let requested = false;
  await openTreeWindow(numbered('Note', 201), {
    answerRequest: (url, init, files) => {
      if (init.method !== 'GET' || !url.searchParams.has('cursor') || !isListingOf(url, '', files))
        return undefined;
      requested = true;
      return refusal.promise.then(() =>
        publicApiError(500, 'INTERNAL_ERROR', 'The next page is sealed.'),
      );
    },
  });
  await scrollTreeBy(10_000);
  await eventually(() => requested).toBe(true);
  const note = treeRow(name);
  await note.hover();
  expect(note.element().matches(':hover')).toBe(true);

  const sidebar = page.getByRole('navigation', { name: 'File sidebar' });
  const alert = sidebar.getByRole('alert');
  expect(alert.elements()).toEqual([]);

  const disconnected = failure === 'a lost connection';
  if (disconnected) refusal.reject(new TypeError('Failed to fetch'));
  else refusal.resolve();

  await expect.element(alert).toMatchTextContent(/\S/);
  await expect.element(alert).toBeInViewport();
  const restart = sidebar.getByRole('button', { name: 'Restart server', exact: true });
  expect(restart.elements()).toHaveLength(disconnected ? 1 : 0);
  await commands.mouse(['down', 'up']);
  await eventually(() => window.location.hash).toBe('#/' + name);
  await pageIsOpen(name);
});

test('names the server refused are asked for again when the arrow keys reach them, not when a person switches tabs', async () => {
  let asked = 0;
  await openTreeWindow(['Overview.md', ...numbered('Archive/Note', 450)], {
    answerRequest: (url, _init, files) => {
      if (url.searchParams.get('cursor') === null || !isListingOf(url, 'Archive', files))
        return undefined;
      asked += 1;
      return publicApiError(500, 'INTERNAL_ERROR', 'The next page is sealed.');
    },
  });
  await open('#/Overview.md', 'Overview.md');
  await toggleFolderByCaret('Archive');
  await expect.element(treeRow('Note-00.md')).toBeVisible();
  await scrollTreeBy(10_000);
  await expect.element(page.getByText('The next page is sealed.').first()).toBeVisible();
  await treeRow('Note-199.md').click();
  await pageIsOpen('Archive/Note-199.md');
  const askedByScrolling = asked;

  for (const path of ['Overview.md', 'Archive/Note-199.md']) {
    await page.getByRole('button', { name: path, exact: true }).click();
    await pageIsOpen(path);
    await eventually(selectedRowNames).toEqual([path.replace('Archive/', '')]);
    await twoFrames();
  }
  expect(asked).toBe(askedByScrolling);

  await scrollTreeBy(-10_000);
  await treeRow('Note-00.md').click();
  await pageIsOpen('Archive/Note-00.md');
  await page.getByRole('button', { name: 'Overview.md', exact: true }).click();
  await pageIsOpen('Overview.md');
  await expect.element(treeRow('Overview.md')).toBeInViewport();
  await focusRow('Overview.md');
  await twoFrames();
  expect(asked).toBe(askedByScrolling);

  await userEvent.keyboard('{ArrowUp}');
  await eventually(focusedInTree).toBe('Note-199.md');
  await eventually(() => asked).toBeGreaterThan(askedByScrolling);
});

test('a file that arrives after a person scrolled away and back leaves the list where they put it', async () => {
  const { files } = await openTreeWindow([...numbered('Filler', 40), 'zz-last.md'], {
    viewport: SHORT_WINDOW,
  });
  await open('#/zz-last.md', 'zz-last.md');
  await expect.element(treeRow('zz-last.md')).toBeInViewport();
  const scroller = await treeScroller();
  const end = scroller.scrollTop;
  await scrollTreeBy(-2000);
  await scrollTreeBy(2000);
  expect(scroller.scrollTop).toBe(end);
  const height = scroller.scrollHeight;

  anotherPersonAdds(files, 'Filler-00a.md');

  await eventually(() => scroller.scrollHeight).toBeGreaterThan(height);
  await twoFrames();
  expect(scroller.scrollTop).toBe(end);
});

test('a linked page past the first names of a folder that shows few of them gets its row', async () => {
  await openTreeWindow([
    'Overview.md',
    ...numbered('Archive/.hidden', 195),
    ...numbered('Archive/Note', 40),
  ]);
  await open('#/Overview.md', 'Overview.md');
  await eventually(selectedRowNames).toEqual(['Overview.md']);

  await open('#/Archive/Note-30.md', 'Archive/Note-30.md');

  await expect.element(treeRow('Note-30.md')).toBeInViewport();
  await eventually(selectedRowNames).toEqual(['Note-30.md']);
});

describe('from the tab of a file past the first names of a long folder', () => {
  async function openLongFolder(from: string, address = from) {
    const logs = Array.from({ length: 230 }, (_, index) => `Log ${index + 100}.txt`);
    const opened = await openFilesWindow({
      documents: ['Atlas.md', ...logs, 'Zebra.md'],
      items: [assetItem('Zinc.txt'), assetItem('Zoom.md')],
      documentText,
      trashRetentionDays: 30,
    });
    window.location.hash = `#/${address}`;
    await eventually(shownAddress).toBe(address);
    await expect.element(treeRow('Atlas.md')).toBeVisible();
    expect(treeRow(from).elements()).toEqual([]);
    return opened;
  }

  test.each([
    { what: 'a text file', from: 'Log 329.txt', to: 'Yield.txt' },
    { what: 'a page that becomes a text file', from: 'Zebra.md', to: 'Zone.txt' },
  ])('$what takes a new name, and Undo in Files gives the old one back', async ({ from, to }) => {
    const { files, sentPaths } = await openLongFolder(from);
    const id = files.idAt(from);

    await nameInTheTabMenu(from, to);
    await userEvent.keyboard('{Enter}');
    await eventually(() => files.idAt(to)).toBe(id);
    await eventually(shownAddress).toBe(to);

    await focusRow('Atlas.md');
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    await eventually(() => files.idAt(from)).toBe(id);
    expect(sentPaths('rename')).toEqual([to, from]);
  });

  test.each([
    { named: 'a text file', from: 'Zinc.txt', address: 'Zinc.txt', to: 'Zinc.bin' },
    { named: 'a page', from: 'Zoom.md', address: '__asset__/Zoom.md', to: 'Zoom.bin' },
  ])('an attachment named like $named takes a new name', async ({ from, address, to }) => {
    const { files } = await openLongFolder(from, address);
    const id = files.idAt(from);

    await nameInTheTabMenu(from, to);
    await userEvent.keyboard('{Enter}');

    await eventually(() => files.idAt(to)).toBe(id);
  });

  test('a page keeps its name when the new one would make it a stored file', async () => {
    const { paths, sentPaths } = await openLongFolder('Zebra.md');

    await nameInTheTabMenu('Zebra.md', 'Zebra.png');
    await userEvent.keyboard('{Enter}');

    await expect.element(page.getByText(/^Zebra\.md is a page/)).toBeVisible();
    expect(paths()).toContain('Zebra.md');
    expect(sentPaths('rename')).toEqual([]);
  });
});

test('a long folder loads as a person scrolls to its end', async () => {
  const pages = Array.from({ length: 450 }, (_, index) => `Archive/${index + 100}.md`);
  const listings: (string | null)[] = [];
  await openTreeWindow(['Overview.md', ...pages], {
    answerRequest: (url, _init, files) => {
      if (isListingOf(url, 'Archive', files)) listings.push(url.searchParams.get('cursor'));
      return undefined;
    },
  });
  await focusRow('Archive');
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(treeRow('100.md')).toBeVisible();
  await eventually(() => listings).toEqual([null]);

  const scroller = await treeScroller();
  await eventually(() => {
    scroller.scrollTop = scroller.scrollHeight;
    return treeRow('549.md').elements().length;
  }).toBe(1);

  expect(listings).toEqual([null, '200', '400']);
  expect(page.getByText(/Showing the first/).elements()).toEqual([]);
});

test('a Skills section taller than the room left stays on screen below Files and gives the room back when folded', async () => {
  localStorage.setItem('ok-skills-dock-expanded-v1', 'true');
  localStorage.setItem('ok-skills-dock-height-v1', '560');
  await openTreeWindow(['Overview.md'], { viewport: { width: 1280, height: 700 } });
  const skills = page.getByTestId('skills-dock');
  await eventually(() => localStorage.getItem('ok-skills-dock-expanded-v1')).toBeNull();
  await expect.element(skills.getByTestId('skills-dock-resize')).toBeVisible();
  const body = skills.element().closest('[data-slot="sidebar-content"]');
  if (body === null) throw new Error('The sidebar has no body');
  const scroller = await treeScroller();
  const bottomOf = (element: Element) => element.getBoundingClientRect().bottom;

  await eventually(() => bottomOf(skills.element()) - bottomOf(body)).toBeLessThanOrEqual(1);
  expect(body.scrollHeight).toBeLessThanOrEqual(body.clientHeight + 1);
  const beside = scroller.clientHeight;
  expect(beside).toBeGreaterThan(4 * treeRow('Overview.md').element().clientHeight);

  const toggle = skills.getByRole('button', { name: 'Skills Studio', exact: true });
  await toggle.click();
  await eventually(() => scroller.clientHeight).toBeGreaterThan(beside);
  const alone = scroller.clientHeight;
  await toggle.click();
  await eventually(() => scroller.clientHeight).toBe(beside);
  await toggle.click();
  await eventually(() => scroller.clientHeight).toBe(alone);
  await toggle.click();
  await page.viewport(1280, 1400);
  const rows = () => skills.element().querySelector('[data-slot="collapsible-content"]');
  await eventually(() => rows()?.clientHeight).toBe(560);
});

test('file and folder names stay out of browser translation in Files and on tabs', async () => {
  await openTreeWindow(['Intro.md', 'Atlas/Index.md']);
  await open('#/Atlas/Index.md', 'Atlas/Index.md');

  await expect.element(treeRow('Index.md')).toBeVisible();
  expect.soft(treeRow('Atlas').element()).toHaveAttribute('translate', 'no');
  expect.soft(treeRow('Index.md').element()).toHaveAttribute('translate', 'no');
  const tab = page.getByRole('button', { name: 'Atlas/Index.md', exact: true });
  expect.soft(tab.getByText('Index', { exact: true }).element()).toHaveProperty('translate', false);
  await tab.hover();
  const tooltip = page.getByRole('tooltip');
  await expect.element(tooltip).toBeVisible();
  expect(tooltip.element()).toHaveProperty('translate', false);
});
