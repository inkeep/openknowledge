import { act } from '@testing-library/react';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { joinQuickChangesIntoOneUndoStep, pageEditorAround } from '@/editor/editor-rig.test-helper';
import { getPageListCache, subscribePageListCache } from '@/editor/page-list-cache';
import { getRenameFocusTarget } from '@/editor/rename-focus-intent';
import { setBrowserBrainEntryAccess, VIEW_ONLY_ACCESS } from '@/lib/brain-capabilities';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import { undoOrRedoFileOp } from '@/lib/content-trash';
import { emitCreateUntitledFile } from '@/lib/create-file-events';
import { emitDocumentsChanged } from '@/lib/documents-events';
import {
  emitFileTreeMenuActionDelete,
  emitFileTreeMenuActionRename,
} from '@/lib/file-tree-menu-action-events';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { installTextHistoryGuard } from '@/lib/text-history-guard';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  assetItem,
  documentItem,
  folderItem,
  uploadingAssetItem,
} from '@/test-utils/file-items.test-helper';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { BRAIN_NOTE_TEXT } from './brain-window.test-helper';
import {
  addFromOutside,
  answerTrashQuestion,
  type ChangeAnswer,
  chooseFromRowMenu,
  focusedEditorPage,
  held,
  inTree,
  inTurn,
  lost,
  menuItem,
  moveFromOutside,
  nameField,
  nameInTheTabMenu,
  openFilesWindow,
  refused,
  renameFromOutside,
  renameInline,
  row,
  shownAddress,
  tab,
  trashQuestion,
  treeRoot,
} from './file-tree-changes.test-helper';
import {
  changesHaveLanded,
  clickBelowTheRows,
  eventually,
  focusedInTree,
  focusRow,
  selectedRowNames,
} from './file-tree-window.test-helper';
import { openPaneWindow } from './pane-window.test-helper';
import { shownNoticeCards } from './ui/base-toast.test-helper';

const CHECK_FILES = 'Could not confirm the change. Check Files before trying again.';
const NAME_TAKEN = 'File already exists.';
const PAGE_MAY_EXIST = 'Your page may already be created. Check Files before trying again.';

function notice(text: string) {
  return page.getByText(text, { exact: true }).first();
}

async function renameFromItsTab(path: string, name: string): Promise<void> {
  await row(path.split('/').pop() ?? path).click();
  await nameInTheTabMenu(path, name);
  const dialog = page.getByRole('dialog', { name: 'Rename', exact: true });
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.element(dialog).not.toBeInTheDocument();
}

function renameFromElsewhere(path: string, name: string): void {
  emitFileTreeMenuActionRename({ kind: 'doc', target: path, documentPath: path }, name);
}

beforeEach(() => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  return () => online.mockRestore();
});

test('a folder refused while the brain opens says that it was not made', async () => {
  await openFilesWindow({
    changes: {
      'create folder': () => publicApiError(429, 'BRAIN_BUSY', 'The brain is still opening.'),
    },
  });
  onTestFinished(() => setBrainOpenState(BRAIN_OPEN));
  setBrainOpenState({ phase: 'checking', done: 1, total: 10 });
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await nameField('New Folder').fill('Plans');
  await userEvent.keyboard('{Enter}');

  await expect
    .poll(() => shownNoticeCards().map((card) => card.innerText))
    .toContain("This change wasn't made. You can edit once this brain has opened.");
});

test('Duplicate shows a placeholder beside the source before the server answers, a click on it opens nothing, then the copy the server named opens', async ({
  signal,
}) => {
  const copying = held();
  const { files, holdListings } = await openFilesWindow({
    changes: { duplicate: copying.answer },
  });
  await row('source.md').dblClick();
  await expect.element(tab('source.md')).toBeVisible();

  await chooseFromRowMenu('source.md', 'Duplicate');
  await expect.element(row('source.md (duplicating…)')).toBeVisible();
  await row('source.md (duplicating…)').click();
  await framesPassed(signal);
  expect(shownAddress()).toBe('source.md');
  await addFromOutside(files, 'arrived.md');
  await expect.element(row('source.md (duplicating…)')).toBeVisible();
  expect(row('source copy.md').elements()).toHaveLength(0);

  holdListings();
  copying.release();

  await expect.element(row('source copy.md')).toHaveAttribute('aria-selected', 'true');
  await expect.element(row('source.md (duplicating…)')).not.toBeInTheDocument();
  await expect.element(row('arrived.md')).toBeVisible();
  await expect.element(notice('File duplicated')).toBeVisible();
  await expect.poll(shownAddress).toBe('source copy.md');
});

test('a folder copy the server refuses takes its placeholder away, says why and reads the files again, and a click on the placeholder before that opens nothing', async ({
  signal,
}) => {
  const copying = held();
  const { files } = await openFilesWindow({ changes: { duplicate: copying.answer } });
  await row('source.md').dblClick();
  await expect.element(tab('source.md')).toBeVisible();

  await chooseFromRowMenu('notes', 'Duplicate');
  await row('notes (duplicating…)').click();
  await framesPassed(signal);
  expect(shownAddress()).toBe('source.md');
  expect(page.getByRole('button', { name: /^notes \(duplicating/ }).elements()).toHaveLength(0);
  files.add(documentItem('arrived.md'));
  copying.release(refused('You cannot copy this folder.'));

  await expect.element(notice('You cannot copy this folder.')).toBeVisible();
  await expect.element(row('notes (duplicating…)')).not.toBeInTheDocument();
  await expect.element(row('arrived.md')).toBeVisible();
  expect(row('notes copy').elements()).toHaveLength(0);
  expect(notice('Folder duplicated').elements()).toHaveLength(0);
  expect(shownAddress()).toBe('source.md');
});

test('a Duplicate that gets no answer keeps the placeholder, says it could not confirm, and the files read again decide', async () => {
  const { holdListings } = await openFilesWindow({ changes: { duplicate: lost } });
  const releaseListings = holdListings();

  await chooseFromRowMenu('source.md', 'Duplicate');

  await expect.element(notice(CHECK_FILES)).toBeVisible();
  await expect.element(row('source.md (duplicating…)')).toBeVisible();

  releaseListings();

  await expect.element(row('source.md (duplicating…)')).not.toBeInTheDocument();
  await expect.element(row('source.md')).toBeVisible();
});

function recordClipboardMessages(): string[] {
  const heard: string[] = [];
  const observer = new MutationObserver((changes) => {
    for (const { target, addedNodes } of changes) {
      if (!(target instanceof Element)) continue;
      const region = target.closest('[role="status"], [aria-live]');
      if (region === null || region.getAttribute('aria-live') === 'off') continue;
      for (const { textContent } of addedNodes)
        if (textContent && /^(Copied|Cut): /.test(textContent)) heard.push(textContent);
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  return heard;
}

async function markTwoPages() {
  await row('source.md').click();
  await expect.element(notice(BRAIN_NOTE_TEXT)).toBeVisible();
  await userEvent.keyboard('{Shift>}{ArrowUp}{/Shift}');
  for (const name of ['source.md', 'other.md'])
    await expect.element(row(name)).toHaveAttribute('aria-selected', 'true');
}

test('cut moves both marked pages to the focused folder in one undo step', async () => {
  const { paths } = await openFilesWindow({ trashRetentionDays: 30 });
  await markTwoPages();
  const heard = recordClipboardMessages();
  await userEvent.keyboard(
    '{ControlOrMeta>}x{/ControlOrMeta}{Home}{ControlOrMeta>}v{/ControlOrMeta}',
  );
  await expect.poll(paths).toEqual(expect.arrayContaining(['notes/source.md', 'notes/other.md']));
  expect(heard).toEqual(['Cut: 2 items']);
  await expect.element(notice('Moved 2 items')).toBeVisible();

  await expect.poll(shownAddress).toBe('notes/source.md');
  await expect.element(notice(BRAIN_NOTE_TEXT)).toBeVisible();
  expect(treeRoot()?.activeElement?.getAttribute('role')).toBe('treeitem');
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  await expect.poll(paths).toEqual(expect.arrayContaining(['source.md', 'other.md']));
});

test.each([
  { keys: 'cv', change: 'none' },
  { keys: 'd', change: 'none' },
  { keys: 'd', change: 'before' },
  { keys: 'd', change: 'during by opening a page' },
  { keys: 'd', change: 'during with Ctrl-click' },
])(
  '$keys copies both marked pages in one undo step (selection change: $change)',
  async ({ keys, change }) => {
    const copying = held();
    const { files, paths } = await openFilesWindow({
      trashRetentionDays: 30,
      documents: ['source.md', 'other.md', 'third.md', 'notes/draft.md'],
      changes: { duplicate: copying.answer },
    });
    await markTwoPages();
    const changeMarks = async () => {
      await row('third.md').click({ modifiers: ['ControlOrMeta'] });
      await row('source.md').click({ modifiers: ['ControlOrMeta'] });
      expect(shownAddress()).toBe('source.md');
      expect(selectedRowNames().sort()).toEqual(['other.md', 'third.md']);
    };
    if (change === 'before') await changeMarks();
    const copies = ['other copy.md', change === 'before' ? 'third copy.md' : 'source copy.md'];
    let expectedSelection = copies;
    await userEvent.keyboard(`{ControlOrMeta>}${keys}{/ControlOrMeta}`);
    if (change === 'during by opening a page' || change === 'during with Ctrl-click') {
      await expect.element(row('source.md (duplicating…)')).toBeVisible();
      if (change === 'during with Ctrl-click') {
        await changeMarks();
        expectedSelection = ['other.md', 'third.md'];
      } else {
        await row('third.md').click();
        await expect.poll(shownAddress).toBe('third.md');
        expectedSelection = ['third.md'];
      }
    }
    copying.release();
    await expect.poll(paths).toEqual(expect.arrayContaining(copies));
    await addFromOutside(files, 'new.md');
    await expect.poll(() => selectedRowNames().sort()).toEqual(expectedSelection);
    await clickBelowTheRows();
    await expect.poll(selectedRowNames).toEqual([]);

    await row('notes').click();
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    for (const copy of copies)
      await expect.element(trashQuestion('2 items').getByText(copy, { exact: true })).toBeVisible();
    await answerTrashQuestion('2 items');
    await expect.poll(() => paths().filter((path) => path.endsWith(' copy.md'))).toEqual([]);
  },
);

test('a group Duplicate after clearing the selection marks the copies until the next blank click', async () => {
  const { files } = await openFilesWindow({ documents: ['source.md', 'other.md'] });
  await row('source.md').click();
  await expect.poll(shownAddress).toBe('source.md');
  await clickBelowTheRows();
  await expect.poll(selectedRowNames).toEqual([]);
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  expect(selectedRowNames().sort()).toEqual(['other.md', 'source.md']);
  await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
  await expect.element(notice('Copied')).toBeVisible();
  await addFromOutside(files, 'new.md');
  await expect.poll(() => selectedRowNames().sort()).toEqual(['other copy.md', 'source copy.md']);
  await clickBelowTheRows();
  await expect.poll(selectedRowNames).toEqual([]);
});

test('paste skips a renamed page even if another page now has its old name', async () => {
  const { files, paths, sentPaths } = await openFilesWindow();
  await markTwoPages();
  await userEvent.keyboard('{ControlOrMeta>}x{/ControlOrMeta}');
  renameFromElsewhere('other.md', 'revised.md');
  await expect.element(row('revised.md')).toBeVisible();
  await addFromOutside(files, 'other.md');
  await row('notes').click();
  await userEvent.keyboard('{ControlOrMeta>}v{/ControlOrMeta}');

  await expect.poll(paths).toContain('notes/source.md');
  expect(sentPaths('rename')).toEqual(['revised.md', 'notes/source.md']);
  await expect
    .poll(() => shownNoticeCards().map((card) => card.innerText))
    .toEqual([expect.stringMatching(/other.md was not moved.*Moved 1 item/s)]);
});

test.each([
  undefined,
  { resource: 'document', type: 'urn:openknowledge:error:document-not-found' },
])('a missing page reported by the server does not stop the rest of a cut (%j)', async (data) => {
  const { paths, sentPaths } = await openFilesWindow({
    changes: { rename: inTurn(() => publicApiError(404, 'NOT_FOUND', 'Document not found', data)) },
  });
  await markTwoPages();
  await userEvent.keyboard(
    '{ControlOrMeta>}x{/ControlOrMeta}{Home}{ControlOrMeta>}v{/ControlOrMeta}',
  );

  await expect.poll(() => sentPaths('rename')).toHaveLength(2);
  const [missing, moved] = sentPaths('rename');
  await expect.poll(paths).toContain(moved);
  await expect
    .poll(() => shownNoticeCards().map((card) => card.innerText))
    .toEqual([expect.stringContaining(`${missing?.slice('notes/'.length)} was not moved.`)]);
});

test('a collision with one marked page prevents the whole move', async () => {
  const { sentPaths } = await openFilesWindow({
    documents: ['source.md', 'other.md', 'notes/source.md'],
  });
  await row('notes').click();
  await row('source.md').nth(1).click();
  await userEvent.keyboard(
    '{Shift>}{ArrowUp}{/Shift}{ControlOrMeta>}x{/ControlOrMeta}{Home}{ControlOrMeta>}v{/ControlOrMeta}',
  );
  await expect.element(notice('Something with that name already exists.')).toBeVisible();
  expect(sentPaths('rename')).toEqual([]);
});

test('undo after a refused second copy removes just the confirmed copy', async () => {
  const { paths } = await openFilesWindow({
    trashRetentionDays: 30,
    changes: { duplicate: inTurn((apply) => apply(), refused('Copy refused.')) },
  });
  await markTwoPages();
  await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
  await expect.element(notice('Copy refused.')).toBeVisible();
  const copies = paths().filter((path) => path.endsWith(' copy.md'));
  expect(copies).toHaveLength(1);
  await expect.poll(selectedRowNames).toEqual(copies);
  await row('notes').click();
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  await answerTrashQuestion(copies.join());
  await expect.poll(() => paths().filter((path) => path.endsWith(' copy.md'))).toEqual([]);
  expect(paths()).toEqual(expect.arrayContaining(['source.md', 'other.md']));
});

test('Cut moves a selected folder without reporting its uploading child as left out', async () => {
  const { paths } = await openFilesWindow({
    documents: ['source.md'],
    items: [uploadingAssetItem('box/pending.png'), folderItem('archive')],
  });
  await row('box').click();
  const upload = page.getByRole('treeitem', { name: /^pending\.png/ });
  await expect.element(upload).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  await row('archive').click({ modifiers: ['ControlOrMeta'] });
  await expect.element(upload).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{ControlOrMeta>}x{/ControlOrMeta}');
  expect(
    shownNoticeCards()
      .map((card) => card.innerText)
      .join(' '),
  ).not.toContain('pending.png');
  await userEvent.keyboard('{Home}{ControlOrMeta>}v{/ControlOrMeta}');
  await expect.poll(paths).toContain('archive/box/pending.png');
});

test('a marked folder includes its marked child only once when duplicated with an image', async () => {
  const { paths, sentPaths } = await openFilesWindow({
    documents: ['index.md', 'notes/draft.md'],
    items: [assetItem('photo.png')],
  });
  await row('notes').click();
  await expect.element(row('draft.md')).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}ad{/ControlOrMeta}');
  await expect
    .poll(paths)
    .toEqual(expect.arrayContaining(['notes copy/draft.md', 'photo copy.png']));
  expect(sentPaths('duplicate').sort()).toEqual(['index.md', 'notes', 'photo.png']);
});

test('cut and paste moves a file to the focused folder, and Escape cancels a cut', async ({
  signal,
}) => {
  const { paths, sentPaths } = await openFilesWindow();
  const cut = '{ControlOrMeta>}x{/ControlOrMeta}';
  const paste = '{ControlOrMeta>}v{/ControlOrMeta}';

  const pastes: KeyboardEvent[] = [];
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'v') pastes.push(event);
    },
    { capture: true, signal },
  );

  await row('source.md').click();
  await userEvent.keyboard(`${cut}{Home}{Escape}${paste}`);
  await row('other.md').click();
  await userEvent.keyboard(`${cut}{Home}`);
  expect(treeRoot()?.activeElement).toBe(row('notes').element());
  await userEvent.keyboard(paste);

  await expect.poll(paths).toContain('notes/other.md');
  expect(paths()).toContain('source.md');
  expect(paths()).not.toContain('other.md');
  expect(sentPaths('rename')).toEqual(['notes/other.md']);

  await inTree('[data-item-path="notes/other.md"]');
  await expect.element(row('draft.md')).toBeVisible();
  await row('source.md').click();
  await userEvent.keyboard(cut);
  renameFromElsewhere('source.md', 'renamed.md');
  await expect.poll(paths).toContain('renamed.md');
  await expect.element(row('renamed.md')).toBeVisible();
  await row('notes').click();
  await userEvent.keyboard(paste + paste);
  expect(pastes.map((event) => event.defaultPrevented)).toEqual([false, true, false, false]);
});

test('pasting a cut file over a namesake explains the collision, and the cut can still go to another folder after a copy outside Files', async () => {
  const { paths, sentPaths } = await openFilesWindow({
    documents: ['draft.md', 'notes/draft.md', 'spare/paper.md'],
  });
  const paste = '{ControlOrMeta>}v{/ControlOrMeta}';
  await row('notes').click();
  await expect.element(row('draft.md').nth(1)).toBeVisible();
  await row('draft.md').nth(1).click();
  await userEvent.keyboard(`{ControlOrMeta>}x{/ControlOrMeta}{Home}${paste}`);

  await expect.element(notice('Something with that name already exists.')).toBeVisible();
  expect(sentPaths('rename')).toEqual([]);

  (page.getByRole('button', { name: 'Search brain' }).element() as HTMLElement).focus();
  await userEvent.keyboard('{ControlOrMeta>}c{/ControlOrMeta}{Escape}');
  await row('spare').click();
  await userEvent.keyboard(paste);

  await expect.poll(paths).toContain('spare/draft.md');
  expect(sentPaths('rename')).toEqual(['spare/draft.md']);
});

test('a cut folder pasted into itself or over a file of the same name stays where it is and says why', async () => {
  const { sentPaths } = await openFilesWindow({
    documents: ['seed.md', 'reports.md/child.md', 'archive/reports.md'],
  });
  const paste = '{ControlOrMeta>}v{/ControlOrMeta}';
  await row('archive').click();
  await expect.element(row('reports.md').nth(1)).toBeVisible();
  await row('reports.md').nth(1).click();

  await userEvent.keyboard(`{ControlOrMeta>}x{/ControlOrMeta}${paste}`);
  await expect.element(notice('reports.md was not moved.')).toBeVisible();

  await userEvent.keyboard('{Home}');
  expect(treeRoot()?.activeElement).toBe(row('archive').element());
  await userEvent.keyboard(paste);
  await expect.element(notice('Something with that name already exists.')).toBeVisible();
  expect(sentPaths('rename')).toEqual([]);
});

test('the keyboard and the app menu copy pages, folders and images', async ({ signal }) => {
  const copyChord = '{ControlOrMeta>}c{/ControlOrMeta}';
  const pasteChord = '{ControlOrMeta>}v{/ControlOrMeta}';
  const copying = held();
  const { sentPaths, paths } = await openFilesWindow({
    items: [assetItem('notes/photo.png')],
    changes: { duplicate: copying.answer },
  });
  const chords: KeyboardEvent[] = [];
  window.addEventListener(
    'keydown',
    (event) => {
      if ('cdv'.includes(event.key)) chords.push(event);
    },
    { capture: true, signal },
  );

  await row('source.md').click();
  await userEvent.keyboard(pasteChord);
  await userEvent.keyboard('{ControlOrMeta>}dd{/ControlOrMeta}');
  await expect.element(row('source.md (duplicating…)')).toBeVisible();
  copying.release();
  await expect.element(row('source copy.md')).toBeVisible();

  await row('other.md').click();
  await userEvent.keyboard(copyChord);
  await row('source.md').click();
  await userEvent.keyboard(pasteChord);
  await expect.element(row('other copy.md')).toBeVisible();

  await row('notes').click();
  await row('photo.png').click();
  await userEvent.keyboard(copyChord);
  await userEvent.keyboard(pasteChord);
  await expect.element(row('photo copy.png')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(shownAddress).toBe('__asset__/notes/photo copy.png');
  await row('photo copy.png').click();
  await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
  await expect.element(row('photo copy copy.png')).toHaveAttribute('aria-selected', 'true');

  await row('draft.md').click();
  await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
  await expect.element(row('draft copy.md')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(shownAddress).toBe('notes/draft copy.md');

  await row('notes').click();
  await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
  await expect.element(row('notes copy')).toBeVisible();
  await expect.poll(shownAddress).toBe('notes copy/');
  await expect.element(notice('Folder duplicated')).toBeVisible();
  expect(paths()).toContain('notes copy/draft.md');

  await row('other copy.md').click();
  await expect.poll(shownAddress).toBe('other copy.md');
  emitLocalMenuAction('duplicate');
  await expect.element(row('other copy copy.md')).toBeVisible();
  await row('notes copy').click();
  await expect.poll(shownAddress).toBe('notes copy/');
  emitLocalMenuAction('duplicate');
  await expect.element(row('notes copy copy')).toBeVisible();

  expect(sentPaths('duplicate')).toEqual([
    'source.md',
    'other.md',
    'notes/photo.png',
    'notes/photo copy.png',
    'notes/draft.md',
    'notes',
    'other copy.md',
    'notes copy',
  ]);
  expect(chords.map(({ key, defaultPrevented }) => [key, defaultPrevented])).toEqual([
    ['v', false],
    ['d', true],
    ['d', true],
    ['c', true],
    ['v', true],
    ['c', true],
    ['v', true],
    ['d', true],
    ['d', true],
    ['d', true],
  ]);
});

test('renaming a page from its tab moves its row before the server answers, and holds the row and its folder until then', async () => {
  const renaming = held();
  const { files, paths } = await openFilesWindow({ changes: { rename: renaming.answer } });
  await row('notes').click();

  await renameFromItsTab('notes/draft.md', 'final.md');

  await expect.element(row('final.md')).toHaveAttribute('aria-busy', 'true');
  await expect.element(row('notes')).toHaveAttribute('aria-busy', 'true');
  await expect.element(row('other.md')).not.toHaveAttribute('aria-busy');
  expect(row('draft.md').elements()).toHaveLength(0);
  await row('final.md').click({ button: 'right' });
  await expect.element(menuItem('Rename')).toBeDisabled();
  await expect.element(menuItem('Duplicate')).toBeDisabled();
  await userEvent.keyboard('{Escape}');

  renaming.release();

  await expect.element(row('final.md')).not.toHaveAttribute('aria-busy');
  await expect.element(row('notes')).not.toHaveAttribute('aria-busy');
  expect(paths()).toContain('notes/final.md');
  await row('final.md').click({ button: 'right' });
  await expect.element(menuItem('Rename')).toBeEnabled();
  await expect.element(menuItem('Duplicate')).toBeEnabled();
  await userEvent.keyboard('{Escape}');
  await addFromOutside(files, 'arrived.md');
  await expect.element(row('final.md')).toBeVisible();
  await expect.element(row('draft.md')).not.toBeInTheDocument();
});

async function foldFiles() {
  const element = document.querySelector('[data-files-heading]');
  if (!(element instanceof HTMLElement)) throw new Error('Files has no heading');
  const heading = page.elementLocator(element);
  await heading.click();
  await expect.element(heading).toHaveAttribute('aria-expanded', 'false');
  await expect.element(row('source.md')).not.toBeInTheDocument();
  return heading;
}

test('Move to Trash, Rename and Duplicate in the menu of a tab work while Files is folded', async () => {
  const { sentPaths } = await openFilesWindow();
  await row('source.md').click();
  const heading = await foldFiles();
  const choose = async (path: string, item: RegExp) => {
    await tab(path).click({ button: 'right' });
    await page.getByRole('menuitem', { name: item }).click();
  };

  await choose('source.md', /^Move to Trash/);
  await expect.element(page.getByRole('alertdialog')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await choose('source.md', /^Rename/);
  await page.getByRole('dialog', { name: 'Rename' }).getByRole('textbox').fill('final.md');
  await userEvent.keyboard('{Enter}');
  await expect.element(tab('final.md')).toBeVisible();
  await choose('final.md', /^Duplicate/);

  await eventually(() => sentPaths('duplicate')).toEqual(['final.md']);
  await expect.element(heading).toHaveAttribute('aria-expanded', 'false');
});

test.each([
  {
    when: 'it was opened while Files was folded',
    before: async () => {
      await row('source.md').click();
      const heading = await foldFiles();
      window.location.hash = '#/t-39.md';
      await expect.element(tab('t-39.md')).toBeVisible();
      return heading;
    },
    open: 't-39.md',
  },
  {
    when: 'the arrow keys had gone to the end of the list',
    before: async () => {
      await row('source.md').click();
      row('source.md').element().focus();
      await userEvent.keyboard('{End}');
      await expect.element(row('t-39.md')).toBeInViewport();
      return foldFiles();
    },
    open: 'source.md',
  },
])('unfolding Files shows the row of the open page after $when', async ({ before, open }) => {
  await openFilesWindow({
    viewport: { width: 1600, height: 480 },
    documents: ['source.md', ...Array.from({ length: 30 }, (_, index) => `t-${index + 10}.md`)],
  });
  const heading = await before();

  await heading.click();

  await expect.element(row(open)).toBeInViewport();
});

const pressFilesButton = (name: string) => () =>
  page.getByRole('button', { name, exact: true }).click();

test.each([
  {
    command: 'New file beside its heading',
    start: pressFilesButton('New file'),
    field: () => nameField('Untitled.md'),
    shows: 'Plans.md',
  },
  {
    command: 'New folder beside its heading',
    start: pressFilesButton('New folder'),
    field: () => nameField('New Folder'),
    shows: 'Plans',
  },
  {
    command: 'Search files beside its heading',
    start: pressFilesButton('Search files'),
    field: () => page.getByRole('textbox', { name: 'Search files' }),
    shows: 'Plans',
  },
  {
    command: 'Rename in the app menu',
    start: async () => emitLocalMenuAction('rename'),
    field: () => nameField('source.md'),
    shows: 'Plans.md',
  },
])('$command unfolds the folded Files and takes the typing', async ({ start, field, shows }) => {
  await openFilesWindow();
  await row('source.md').click();
  const heading = await foldFiles();

  await start();
  await expect.element(field()).toBeVisible();
  await userEvent.keyboard('Plans');

  await expect.element(field()).toHaveValue(shows);
  await expect.element(heading).toHaveAttribute('aria-expanded', 'true');
});

test('Undo beside the folded Files takes back the typed words, not an earlier rename', async () => {
  onTestFinished(installTextHistoryGuard());
  const { paths } = await openFilesWindow({ trashRetentionDays: 30 });
  await renameInline('other.md', 'renamed.md');
  await changesHaveLanded();
  await row('source.md').click();
  const note = page.getByText(BRAIN_NOTE_TEXT, { exact: true });
  await note.click();
  const text = note.element();
  joinQuickChangesIntoOneUndoStep(pageEditorAround(text));
  await userEvent.keyboard('{End} and more');
  expect(text.textContent).toBe(`${BRAIN_NOTE_TEXT} and more`);
  await foldFiles();

  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');

  await eventually(() => text.textContent).toBe(BRAIN_NOTE_TEXT);
  expect(paths()).toContain('renamed.md');
});

test('a rename from the tab to a name someone took meanwhile puts the row back and says why', async () => {
  const renaming = held();
  const { files } = await openFilesWindow({ changes: { rename: renaming.answer } });
  files.add(documentItem('taken.md'));

  await renameFromItsTab('source.md', 'taken.md');
  await expect.element(row('taken.md')).toHaveAttribute('aria-busy', 'true');
  renaming.release();

  await expect.element(notice(NAME_TAKEN)).toBeVisible();
  await expect.element(row('source.md')).toBeVisible();
  await expect.element(row('source.md')).not.toHaveAttribute('aria-busy');
});

test('a rename from the tab that gets no answer keeps the row where it was put, says it could not confirm, and the files read again decide', async () => {
  const renaming = held();
  const { holdListings } = await openFilesWindow({
    changes: { rename: inTurn(renaming.answer, lost, lost, lost) },
  });
  const releaseListings = holdListings();

  await renameFromItsTab('source.md', 'renamed.md');
  await expect.element(row('renamed.md')).toHaveAttribute('aria-busy', 'true');
  renaming.release(lost);

  await expect.element(notice(CHECK_FILES)).toBeVisible();
  await expect.element(row('renamed.md')).toBeVisible();
  await expect.element(row('renamed.md')).not.toHaveAttribute('aria-busy');
  expect(row('source.md').elements()).toHaveLength(0);

  releaseListings();

  await expect.element(row('source.md')).toBeVisible();
  expect(row('renamed.md').elements()).toHaveLength(0);
});

test('while one rename waits for its answer, other files can be copied, renamed and added', async () => {
  const renaming = held();
  const { paths } = await openFilesWindow({
    changes: { rename: inTurn(renaming.answer) },
  });
  renameFromElsewhere('source.md', 'renamed.md');
  await expect.element(row('renamed.md')).toHaveAttribute('aria-busy', 'true');

  await chooseFromRowMenu('other.md', 'Duplicate');
  await expect.element(row('other copy.md')).toBeVisible();
  await renameInline('other.md', 'aside.md');
  await expect.poll(paths).toContain('aside.md');
  await chooseFromRowMenu('notes', 'New file');
  await nameField('Untitled.md').fill('plan.md');
  await userEvent.keyboard('{Enter}');
  await expect.poll(paths).toContain('notes/plan.md');
  await expect.element(row('renamed.md')).toHaveAttribute('aria-busy', 'true');

  renaming.release();

  await expect.element(row('renamed.md')).not.toHaveAttribute('aria-busy');
  expect(paths().sort()).toEqual([
    'aside.md',
    'notes',
    'notes/draft.md',
    'notes/plan.md',
    'other copy.md',
    'renamed.md',
  ]);
});

test('renaming a page from its tab while it is being duplicated sends the rename once the duplicate is answered', async () => {
  const copying = held();
  const { sentPaths, paths } = await openFilesWindow({ changes: { duplicate: copying.answer } });

  await chooseFromRowMenu('source.md', 'Duplicate');
  await expect.element(row('source.md (duplicating…)')).toBeVisible();
  await renameFromItsTab('source.md', 'renamed.md');
  await expect.element(row('source.md')).toHaveAttribute('aria-busy', 'true');
  renameFromElsewhere('other.md', 'aside.md');
  await expect.poll(paths).toContain('aside.md');
  expect(sentPaths('rename')).toEqual(['aside.md']);

  copying.release();

  await expect.element(row('source copy.md')).toBeVisible();
  await expect.element(row('renamed.md')).toBeVisible();
  await expect.element(row('renamed.md')).not.toHaveAttribute('aria-busy');
  expect(paths()).toEqual(expect.arrayContaining(['source copy.md', 'renamed.md']));
});

test('undo and redo from Files keep the next shortcut in Files when the open page changes name', async () => {
  const { paths } = await openFilesWindow({ trashRetentionDays: 30 });
  const undo = '{ControlOrMeta>}z{/ControlOrMeta}';
  const redo = '{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}';
  for (const [name, next] of [
    ['other.md', 'first.md'],
    ['source.md', 'second.md'],
  ] as const) {
    await row(name).click();
    await userEvent.keyboard('{F2}');
    await nameField(name).fill(next);
    await userEvent.keyboard('{Enter}');
    await expect.poll(shownAddress).toBe(next);
  }
  await row('second.md').click();
  await userEvent.keyboard(undo);
  await expect.poll(shownAddress).toBe('source.md');
  await expect
    .poll(() =>
      document.querySelector('[data-ok-activity-host="source.md"] .ProseMirror')?.checkVisibility(),
    )
    .toBe(true);
  await userEvent.keyboard(undo);
  await expect.poll(paths).toContain('other.md');

  await userEvent.keyboard(redo);
  await expect.poll(paths).toContain('first.md');
  await userEvent.keyboard(redo);
  await expect.poll(shownAddress).toBe('second.md');
  await expect
    .poll(() =>
      document.querySelector('[data-ok-activity-host="second.md"] .ProseMirror')?.checkVisibility(),
    )
    .toBe(true);
  expect(treeRoot()?.activeElement).toBe(row('second.md').element());
});

test('Undo and Redo take a rename and a copy back and make them again, and a name taken meanwhile stops the Undo', async () => {
  const undo = async () => {
    await row('notes').click();
    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  };
  const redo = () => userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
  const { files, paths, sentPaths } = await openFilesWindow({ trashRetentionDays: 30 });

  await chooseFromRowMenu('other.md', 'Duplicate');
  await expect.element(row('other copy.md')).toBeVisible();
  await undo();
  await answerTrashQuestion('other copy.md');
  await expect.element(notice('Undid creation of other copy.md')).toBeVisible();
  await expect.element(row('other copy.md')).not.toBeInTheDocument();
  expect(paths()).not.toContain('other copy.md');
  await redo();
  await expect.element(notice('Redid creation of other copy.md')).toBeVisible();
  await expect.element(row('other copy.md')).toBeVisible();
  expect(paths()).toContain('other copy.md');

  await expect.element(row('draft.md')).toBeVisible();
  await renameInline('source.md', 'ideas.md');
  await expect.poll(paths).toContain('ideas.md');
  await undo();
  await expect.element(notice('Undid rename of source.md')).toBeVisible();
  await expect.element(row('source.md')).toBeVisible();
  expect(paths()).not.toContain('ideas.md');
  await redo();
  await expect.element(notice('Redid rename of source.md')).toBeVisible();
  await expect.element(row('ideas.md')).toBeVisible();
  expect(paths()).not.toContain('source.md');

  files.add(documentItem('source.md'));
  await undo();
  await expect
    .element(notice(`Couldn't undo the change to source.md: ${NAME_TAKEN}`))
    .toBeVisible();
  await redo();
  await undo();
  await answerTrashQuestion('other copy.md', 'Cancel');
  await expect.element(row('ideas.md')).toBeVisible();
  expect(sentPaths('rename')).toEqual(['ideas.md', 'source.md', 'ideas.md', 'source.md']);
});

test.each(['nothing', "somebody else's page"])(
  'Undo of a new page that has got another name elsewhere touches nothing, with %s at its old one',
  async (there) => {
    const { files, paths, sentPaths } = await openFilesWindow({ trashRetentionDays: 30 });
    await chooseFromRowMenu('source.md', 'Duplicate');
    await expect.element(row('source copy.md')).toBeVisible();
    await renameFromOutside(files, 'document', 'source copy.md', 'trip.md');
    if (there !== 'nothing') await addFromOutside(files, 'source copy.md');
    const before = paths();
    await row('notes').click();

    await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');

    const refusal =
      "Couldn't undo the change to source copy.md: This page is no longer at this path.";
    await expect.element(notice(refusal)).toBeVisible();
    expect(page.getByRole('alertdialog').elements()).toEqual([]);
    expect(paths()).toEqual(before);
    expect(sentPaths('delete')).toEqual([]);
  },
);

test('Undo of two copies keeps the one that gets another name while the first is on its way to the Trash', async () => {
  const removing = held();
  const { files, paths, sentPaths } = await openFilesWindow({
    trashRetentionDays: 30,
    changes: { delete: removing.answer },
  });
  await markTwoPages();
  await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
  const copies = ['other copy.md', 'source copy.md'];
  await expect.poll(paths).toEqual(expect.arrayContaining(copies));
  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  await answerTrashQuestion('2 items');
  await expect.poll(() => sentPaths('delete')).toHaveLength(1);
  const [first] = sentPaths('delete');
  const second = copies.find((copy) => copy !== first) ?? expect.unreachable('No copy is left');
  await renameFromOutside(files, 'document', second, 'keep.md');

  removing.release();

  const refusal = "Couldn't undo the change to 2 items: This page is no longer at this path.";
  await expect.element(notice(refusal)).toBeVisible();
  expect(paths()).toContain('keep.md');
  expect(sentPaths('delete')).toEqual([first]);
});

test.each([
  { kind: 'document', name: 'source.md', refusal: 'This page is no longer at this path.' },
  { kind: 'asset', name: 'photo.png', refusal: 'This file was moved or deleted' },
] as const)(
  'Redo leaves a trashed $kind that Undo has brought back where somebody has put it since, in a closed folder',
  async ({ kind, name, refusal }) => {
    const { files, paths, sentPaths } = await openFilesWindow({
      items: [assetItem('photo.png'), folderItem('Archive')],
      trashRetentionDays: 30,
    });
    await chooseFromRowMenu(name, 'Move to Trash');
    await answerTrashQuestion(name);
    await expect.element(row(name)).not.toBeInTheDocument();
    await undoOrRedoFileOp('undo');
    await expect.element(row(name)).toBeVisible();
    moveFromOutside(files, kind, name, `Archive/${name}`);
    await expect.element(row(name)).not.toBeInTheDocument();

    const redone = undoOrRedoFileOp('redo');
    if (kind === 'asset') await answerTrashQuestion(name);
    await redone;

    await expect.element(notice(`Couldn't redo the change to ${name}: ${refusal}`)).toBeVisible();
    expect(paths()).toContain(`Archive/${name}`);
    expect(sentPaths('delete')).toEqual([name]);
  },
);

test('Undo leaves a copy that somebody puts into a closed folder while the question is open', async () => {
  const { files, paths, sentPaths } = await openFilesWindow({
    items: [folderItem('Archive')],
    trashRetentionDays: 30,
  });
  await chooseFromRowMenu('source.md', 'Duplicate');
  await expect.element(row('source copy.md')).toBeVisible();
  const undone = undoOrRedoFileOp('undo');
  await expect.element(trashQuestion('source copy.md')).toBeVisible();
  moveFromOutside(files, 'document', 'source copy.md', 'Archive/kept.md');
  await eventually(() => treeRoot()?.querySelector('[data-item-path="source copy.md"]')).toBeNull();

  await answerTrashQuestion('source copy.md');
  await undone;

  const refusal =
    "Couldn't undo the change to source copy.md: This page is no longer at this path.";
  await expect.element(notice(refusal)).toBeVisible();
  expect(paths()).toContain('Archive/kept.md');
  expect(sentPaths('delete')).toEqual([]);
  expect(await undoOrRedoFileOp('undo')).toBe(false);
});

test('Undo leaves the page that somebody puts at the old name of a copy while the question is open', async () => {
  const { files, paths, sentPaths } = await openFilesWindow({
    items: [folderItem('Archive')],
    trashRetentionDays: 30,
  });
  await chooseFromRowMenu('source.md', 'Duplicate');
  await expect.element(row('source copy.md')).toBeVisible();
  const undone = undoOrRedoFileOp('undo');
  await expect.element(trashQuestion('source copy.md')).toBeVisible();
  moveFromOutside(files, 'document', 'source copy.md', 'Archive/kept.md');
  files.add(documentItem('source copy.md'));
  await renameFromOutside(files, 'document', 'other.md', 'marker.md');

  await answerTrashQuestion('source copy.md');
  await undone;

  const refusal =
    "Couldn't undo the change to source copy.md: This page is no longer at this path.";
  await expect.element(notice(refusal)).toBeVisible();
  expect(paths()).toEqual(expect.arrayContaining(['source copy.md', 'Archive/kept.md']));
  expect(sentPaths('delete')).toEqual([]);
});

test.each([
  { kind: 'document', name: 'plan.md', refusal: 'This page is no longer at this path.' },
  { kind: 'asset', name: 'photo.png', refusal: 'This file was moved or deleted' },
] as const)(
  'Redo leaves a trashed $kind that Undo has brought back into a folder folded since, once somebody has moved it',
  async ({ kind, name, refusal }) => {
    const { files, paths, sentPaths } = await openFilesWindow({
      items: [assetItem('notes/photo.png'), documentItem('notes/plan.md'), folderItem('Archive')],
      trashRetentionDays: 30,
    });
    await row('notes').click();
    await chooseFromRowMenu(name, 'Move to Trash');
    await answerTrashQuestion(name);
    await expect.element(row(name)).not.toBeInTheDocument();
    await undoOrRedoFileOp('undo');
    await expect.element(row(name)).toBeVisible();
    await row('notes').click();
    await expect.element(row('notes')).toHaveAttribute('aria-expanded', 'false');
    const redone = undoOrRedoFileOp('redo');
    await expect.element(trashQuestion(name)).toBeVisible();
    moveFromOutside(files, kind, `notes/${name}`, `Archive/${name}`);
    await renameFromOutside(files, 'document', 'other.md', 'marker.md');

    await answerTrashQuestion(name);
    await redone;

    await expect.element(notice(`Couldn't redo the change to ${name}: ${refusal}`)).toBeVisible();
    expect(paths()).toContain(`Archive/${name}`);
    expect(sentPaths('delete')).toEqual([`notes/${name}`]);
  },
);

test('Undo leaves a copy that Files shows in another folder, also when a link leads there from its old place', async () => {
  let linked = false;
  const { files } = await openPaneWindow({
    documents: ['source.md', 'Guides/plan.md'],
    trashRetentionDays: 30,
    answerRequest: (url, init, files) => {
      const isLink =
        linked &&
        /\/documents\/(?:lookup|content)$/.test(url.pathname) &&
        url.searchParams.get('path') === 'Guides/plan copy.md';
      if (!isLink) return undefined;
      const target = new URL(url);
      target.searchParams.set('path', 'Archive/plan copy.md');
      return files.answer(target, init);
    },
  });
  await row('Guides').click();
  await chooseFromRowMenu('plan.md', 'Duplicate');
  await expect.element(row('plan copy.md')).toBeVisible();
  const id = files.idAt('Guides/plan copy.md');
  expect(id).toBeDefined();
  await renameFromOutside(files, 'folder', 'Guides', 'Archive');
  await expect.element(row('Guides')).not.toBeInTheDocument();
  linked = true;
  await row('Archive').click();
  await expect.element(row('plan copy.md')).toBeVisible();

  const undone = undoOrRedoFileOp('undo');
  await answerTrashQuestion('plan copy.md');
  await undone;

  const refusal = "Couldn't undo the change to plan copy.md: This page is no longer at this path.";
  await expect.element(notice(refusal)).toBeVisible();
  expect(files.idAt('Archive/plan copy.md')).toBe(id);
});

test('Undo stays available when the connection is lost right after the answer', async () => {
  let connected = true;
  const { files } = await openPaneWindow({
    documents: ['source.md'],
    trashRetentionDays: 30,
    answerRequest: (url) => {
      if (connected || !url.pathname.endsWith('/documents/lookup')) return undefined;
      throw new TypeError('Failed to fetch');
    },
  });
  await chooseFromRowMenu('source.md', 'Duplicate');
  await expect.element(row('source copy.md')).toBeVisible();
  const undone = undoOrRedoFileOp('undo');
  await expect.element(trashQuestion('source copy.md')).toBeVisible();
  connected = false;
  await answerTrashQuestion('source copy.md');
  await undone;
  await expect
    .element(page.getByText(/^Couldn't undo the change to source copy\.md: /).first())
    .toBeVisible();
  expect(files.idAt('source copy.md')).toBeDefined();

  connected = true;
  const undoneAgain = undoOrRedoFileOp('undo');
  await answerTrashQuestion('source copy.md');
  await undoneAgain;

  expect(files.idAt('source copy.md')).toBeUndefined();
});

test('Move to Trash of two pages keeps the one that gets another name while the first is on its way', async () => {
  const removing = held();
  const { files, paths, sentPaths } = await openFilesWindow({
    trashRetentionDays: 30,
    changes: { delete: removing.answer },
  });
  await markTwoPages();
  await chooseFromRowMenu('source.md', 'Move 2 items to the Trash');
  await answerTrashQuestion('selected items');
  await expect.poll(() => sentPaths('delete')).toHaveLength(1);
  const [first] = sentPaths('delete');
  const second = first === 'source.md' ? 'other.md' : 'source.md';
  await renameFromOutside(files, 'document', second, 'keep.md');

  removing.release();

  await expect.element(notice('This page is no longer at this path.')).toBeVisible();
  expect(paths()).toContain('keep.md');
  expect(sentPaths('delete')).toEqual([first]);
});

test('the open file stays the only one marked when Undo of a rename is refused because it has the old name', async () => {
  const { files } = await openFilesWindow({
    documents: ['agenda.md', 'charter.md'],
    trashRetentionDays: 30,
  });
  await row('charter.md').click();
  await eventually(shownAddress).toBe('charter.md');
  await renameInline('charter.md', 'contract.md');
  await eventually(shownAddress).toBe('contract.md');
  await changesHaveLanded();
  await addFromOutside(files, 'charter.md');
  await row('charter.md').click();
  await eventually(shownAddress).toBe('charter.md');

  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  await expect
    .element(notice(`Couldn't undo the change to charter.md: ${NAME_TAKEN}`))
    .toBeVisible();
  await changesHaveLanded();

  expect(focusedInTree()).toBe('charter.md');
  expect(selectedRowNames()).toEqual(['charter.md']);
});

test.each([
  ['the other rename is confirmed', undefined],
  ['the other rename is refused', refused('You cannot rename this page.')],
])(
  'renaming the open page from Files keeps the keyboard there, while another page is being renamed and %s, and also alone',
  async (_ending, otherAnswer) => {
    const other = held();
    const open = held();
    const { sentPaths } = await openFilesWindow({
      changes: { rename: inTurn(other.answer, open.answer) },
    });
    await row('source.md').click();
    await notice(BRAIN_NOTE_TEXT).click();
    await eventually(focusedEditorPage).toBe('source.md');

    renameFromElsewhere('other.md', 'aside.md');
    await expect.element(row('aside.md')).toHaveAttribute('aria-busy', 'true');
    await renameInline('source.md', 'renamed.md');
    await expect.poll(() => sentPaths('rename')).toEqual(['aside.md', 'renamed.md']);

    other.release(otherAnswer);
    await expect.element(row('other.md').or(row('aside.md'))).not.toHaveAttribute('aria-busy');
    open.release();

    await eventually(shownAddress).toBe('renamed.md');
    await eventually(getRenameFocusTarget).toBeNull();
    await changesHaveLanded();
    expect(focusedInTree()).toBe('renamed.md');

    await renameInline('renamed.md', 'again.md');
    await eventually(shownAddress).toBe('again.md');
    await eventually(getRenameFocusTarget).toBeNull();
    await changesHaveLanded();
    expect(focusedInTree()).toBe('again.md');
  },
);

test('a new tab that creates a file shows its row before the server answers', async () => {
  const creating = held();
  const { listingsAsked, sentPaths } = await openFilesWindow({
    changes: { create: creating.answer },
  });

  emitCreateUntitledFile({ paneId: 'no-such-pane' });

  await expect.poll(() => sentPaths('create')).toEqual(['untitled.md']);
  await expect.element(row('untitled.md')).toBeVisible();

  const listingsAtAnswer = listingsAsked();
  creating.release();

  await expect.element(tab('untitled.md')).toBeVisible();
  await expect.poll(listingsAsked).toBeGreaterThan(listingsAtAnswer);
  await expect.element(row('untitled.md')).toBeVisible();
});

test('a new file whose answer is unknown keeps its row and its tab and is sent again', async () => {
  const { sentPaths, paths } = await openFilesWindow({
    changes: { create: inTurn(() => publicApiError(504, 'GATEWAY_TIMEOUT', 'Gateway Timeout')) },
  });

  emitCreateUntitledFile({ paneId: 'no-such-pane' });

  await expect.poll(() => sentPaths('create')).toEqual(['untitled.md']);
  await expect.element(row('untitled.md')).toBeVisible();
  await expect.element(tab('untitled.md')).toBeVisible();
  await expect.poll(() => sentPaths('create'), { timeout: 10_000 }).toHaveLength(2);
  await expect.poll(paths).toContain('untitled.md');
  await expect.element(row('untitled.md')).toBeVisible();
  expect(shownAddress()).toBe('untitled.md');
  expect(page.getByRole('dialog').elements()).toHaveLength(0);
  expect(page.getByText(PAGE_MAY_EXIST, { exact: true }).elements()).toHaveLength(0);
});

test('a folder cannot be moved to the trash while a new tab is still creating a page inside it', async () => {
  const creating = held();
  const { sentPaths } = await openFilesWindow({ changes: { create: creating.answer } });
  await row('notes').click();
  await row('draft.md').click();
  await expect.poll(shownAddress).toBe('notes/draft.md');

  emitCreateUntitledFile({ paneId: 'no-such-pane' });
  await expect.poll(() => sentPaths('create')).toEqual(['notes/untitled.md']);

  await row('notes').click({ button: 'right' });
  await expect.element(menuItem('Move to Trash')).toHaveAttribute('aria-disabled', 'true');
  await userEvent.keyboard('{Escape}');

  creating.release();
  await expect.poll(shownAddress).toBe('notes/untitled.md');
  await row('notes').click({ button: 'right' });
  await expect.element(menuItem('Move to Trash')).not.toHaveAttribute('aria-disabled', 'true');
});

const STILL_CHANGING = 'This item is still being changed. You can confirm once that is done.';
const MOVED_MEANWHILE =
  'This item was renamed or moved in the meantime. Close this and try again from its new name.';

function askToDeleteOther() {
  emitFileTreeMenuActionDelete({ kind: 'doc', target: 'other.md', documentPath: 'other.md' });
  const dialog = page.getByRole('alertdialog');
  return {
    dialog,
    cancel: dialog.getByRole('button', { name: 'Cancel', exact: true }),
    confirm: dialog.getByRole('button', { name: /^(Move to Trash|Delete)$/ }),
  };
}

test('a delete asked for a page still being renamed says why it waits, can be cancelled, and can be confirmed once the rename is refused', async () => {
  const renaming = held();
  await openFilesWindow({ changes: { rename: renaming.answer } });
  await renameInline('other.md', 'aside.md');
  await expect.element(row('aside.md')).toHaveAttribute('aria-busy', 'true');

  const { dialog, cancel, confirm } = askToDeleteOther();
  await expect.element(dialog.getByText(STILL_CHANGING, { exact: true })).toBeVisible();
  await expect.element(confirm).toBeDisabled();
  await expect.element(confirm).toHaveAccessibleDescription(STILL_CHANGING);
  await expect.element(cancel).toBeEnabled();
  await userEvent.keyboard('{Escape}');
  await expect.element(dialog).not.toBeInTheDocument();

  askToDeleteOther();
  await expect.element(confirm).toBeDisabled();
  renaming.release(refused('You cannot rename this page.'));
  await expect.element(confirm).toBeEnabled();
  await expect.element(dialog.getByText(STILL_CHANGING, { exact: true })).not.toBeInTheDocument();
});

test('a delete asked for a page still being renamed does not offer to delete the old name once the rename lands', async () => {
  const renaming = held();
  await openFilesWindow({ changes: { rename: renaming.answer } });
  await renameInline('other.md', 'aside.md');
  await expect.element(row('aside.md')).toHaveAttribute('aria-busy', 'true');
  const { dialog, cancel, confirm } = askToDeleteOther();
  await expect.element(confirm).toBeDisabled();

  renaming.release();

  await expect.element(dialog.getByText(MOVED_MEANWHILE, { exact: true })).toBeVisible();
  await expect.element(confirm).toBeDisabled();
  await expect.element(confirm).toHaveAccessibleDescription(MOVED_MEANWHILE);
  await expect.element(cancel).toBeEnabled();
});

function shownIn(folder: string): string[] {
  return Array.from(
    treeRoot()?.querySelectorAll<HTMLElement>('[role="treeitem"][data-item-path]') ?? [],
    (item) => item.dataset.itemPath ?? '',
  )
    .filter((path) => path.startsWith(folder) && path !== folder)
    .sort();
}

test('files dragged into a folder together all show there at once, stay there while the folder is read again, and say how many have moved', async () => {
  const batch = ['one.md', 'two.md', 'three.md'];
  const inNotes = [...batch, 'draft.md'].map((name) => `notes/${name}`).sort();
  const third = held();
  const now: ChangeAnswer = (apply) => apply();
  const { files, sentPaths } = await openFilesWindow({
    documents: ['source.md', 'notes/draft.md', ...batch],
    changes: { rename: inTurn(now, now, third.answer) },
  });
  await row('notes').click();
  await expect.element(row('draft.md')).toBeVisible();

  await row('one.md').click();
  await row('two.md').click({ modifiers: ['ControlOrMeta'] });
  await row('three.md').click({ modifiers: ['ControlOrMeta'] });
  await userEvent.dragAndDrop(row('three.md'), row('notes'));

  await expect.poll(() => sentPaths('rename')).toHaveLength(3);
  await expect.element(notice('Moving 2 of 3 items')).toBeVisible();
  expect(shownIn('notes/')).toEqual(inNotes);
  await addFromOutside(files, 'listed-again.md');
  expect(shownIn('notes/')).toEqual(inNotes);
  expect(row('three.md').elements()).toHaveLength(1);

  third.release();
  await expect.element(notice('Moved 3 items')).toBeVisible();
  expect(shownIn('notes/')).toEqual(inNotes);
});

test.each([
  ['rename', 'other.md', 'final.md'],
  ['folder rename', 'notes', 'archive/'],
  ['drag', 'other.md', 'notes/other.md'],
  ['paste', 'other.md', 'notes/other.md'],
])(
  'a %s that finishes after opening another page updates the old tab without selecting it',
  async (action, source, destination) => {
    const renaming = held();
    const { sentPaths } = await openFilesWindow({ changes: { rename: renaming.answer } });
    await row(source).dblClick();
    if (action === 'folder rename') await tab('notes/').dblClick();
    if (action === 'drag') await userEvent.dragAndDrop(row(source), row('notes'));
    else if (action === 'paste') {
      await userEvent.keyboard(
        '{ControlOrMeta>}x{/ControlOrMeta}{Home}{ControlOrMeta>}v{/ControlOrMeta}',
      );
    } else await renameInline(source, destination.replace(/\/$/, ''));

    await expect.poll(() => sentPaths('rename')).toHaveLength(1);
    await row('source.md').click();
    await expect.poll(shownAddress).toBe('source.md');
    renaming.release();

    await expect.element(tab(destination)).toBeVisible();
    expect(shownAddress()).toBe('source.md');
  },
);

test('a file still uploading stays open and moves with its folder, also when the files show the new place before the move answers, unless the person went to another tab', async ({
  signal,
}) => {
  const answers = [held(), held()];
  const listedBeforeItAnswers =
    ({ answer }: ReturnType<typeof held>): ChangeAnswer =>
    (apply) => {
      const moved = apply();
      emitDocumentsChanged(['files']);
      return answer(() => moved);
    };
  const { files, sentPaths } = await openFilesWindow({
    documents: ['source.md', 'notes/draft.md'],
    items: [uploadingAssetItem('box/pending.png'), folderItem('archive')],
    changes: { rename: inTurn(...answers.map(listedBeforeItAnswers)) },
  });
  const closeButton = (path: string) =>
    page.getByRole('button', { name: `Close ${path}`, exact: true });
  const placeholder = page.getByTestId('asset-upload-placeholder');
  await row('source.md').dblClick();
  await expect.element(tab('source.md')).toBeVisible();
  await row('notes').click();
  await row('archive').click();
  await row('box').click();
  await page.getByRole('treeitem', { name: /^pending\.png/ }).click();
  await expect.element(placeholder).toBeVisible();
  await expect.poll(shownAddress).toBe('__asset__/box/pending.png');

  await userEvent.dragAndDrop(row('box'), row('notes'));
  await expect.poll(() => sentPaths('rename')).toHaveLength(1);
  await expect.poll(() => shownIn('notes/')).toContain('notes/box/');
  const pageListApplied = Promise.withResolvers<void>();
  onTestFinished(
    subscribePageListCache(() => {
      if (getPageListCache()?.pages.has('listed-again.md')) pageListApplied.resolve();
    }),
  );
  await addFromOutside(files, 'listed-again.md');
  await pageListApplied.promise;
  await framesPassed(signal);
  expect(shownAddress()).toBe('__asset__/box/pending.png');
  await expect.element(closeButton('box/pending.png')).toBeVisible();
  answers[0]?.release();

  await expect.element(closeButton('notes/box/pending.png')).toBeVisible();
  await expect.poll(shownAddress).toBe('__asset__/notes/box/pending.png');
  await expect.element(placeholder).toBeVisible();

  await userEvent.dragAndDrop(row('box'), row('archive'));
  await expect.poll(() => sentPaths('rename')).toHaveLength(2);
  await tab('source.md').click();
  await expect.poll(shownAddress).toBe('source.md');
  await expect.poll(() => shownIn('archive/')).toContain('archive/box/');
  const tree = document.querySelector('file-tree-container');
  if (tree === null) throw new Error('the window shows no files');
  expect(tree).toHaveAttribute('data-state', 'busy');
  answers[1]?.release();

  await expect.element(page.elementLocator(tree)).toHaveAttribute('data-state', 'idle');
  await framesPassed(signal);
  expect(shownAddress(), 'the person stays on the tab they went to').toBe('source.md');
});

test.each(['keyboard', 'pointer'])(
  '%s menu duplicates the same marked group it offers to trash',
  async (input) => {
    const { paths } = await openFilesWindow();
    await markTwoPages();
    if (input === 'keyboard') await userEvent.keyboard('{Shift>}{F10}{/Shift}');
    else await row('source.md').click({ button: 'right' });
    await expect.element(menuItem('Move 2 items to the Trash')).toBeVisible();
    await menuItem('Duplicate').click();
    await expect.poll(paths).toEqual(expect.arrayContaining(['source copy.md', 'other copy.md']));
    await expect.poll(() => selectedRowNames().sort()).toEqual(['other copy.md', 'source copy.md']);
  },
);

test('the keyboard menu names an upload and duplicates the two other rows', async () => {
  const { paths } = await openFilesWindow({
    documents: ['source.md', 'other.md'],
    items: [uploadingAssetItem('pending.png')],
  });
  await row('source.md').click();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Shift>}{F10}{/Shift}');
  await menuItem('Duplicate').click();
  await expect.poll(paths).toEqual(expect.arrayContaining(['source copy.md', 'other copy.md']));
  expect(
    shownNoticeCards()
      .map((card) => card.innerText)
      .join(' '),
  ).toContain('pending.png');
});

test('Duplicate names each refusal and marks the later copy', async () => {
  const { paths, sentPaths } = await openFilesWindow({
    documents: ['source.md', 'other.md', 'third.md'],
    changes: { duplicate: inTurn(refused('Copy refused.'), refused('Copy refused.')) },
  });
  await row('source.md').click();
  await userEvent.keyboard('{ControlOrMeta>}ad{/ControlOrMeta}');
  await expect.element(notice('Copied')).toBeVisible();
  const [first, second, third] = sentPaths('duplicate');
  expect(paths()).toContain(third?.replace('.md', ' copy.md'));
  expect(selectedRowNames()).toEqual([third?.replace('.md', ' copy.md')]);
  await expect
    .poll(() =>
      shownNoticeCards()
        .map((card) => card.innerText)
        .join(' '),
    )
    .toContain(first);
  expect(
    shownNoticeCards()
      .map((card) => card.innerText)
      .join(' '),
  ).toContain(second);
});

test('Duplicate stops at an unconfirmed copy', async () => {
  const { sentPaths } = await openFilesWindow({
    changes: { duplicate: inTurn(() => Response.json({})) },
  });
  await markTwoPages();
  await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
  await expect.element(notice(CHECK_FILES)).toBeVisible();
  await expect.element(row('source.md')).not.toHaveAttribute('aria-busy');
  expect(new Set(sentPaths('duplicate')).size).toBe(1);
});

test('a missing page does not hide a later refusal during Paste', async () => {
  await openFilesWindow({
    changes: {
      rename: inTurn(
        () => publicApiError(404, 'NOT_FOUND', 'Document not found', { resource: 'document' }),
        refused('Move refused.'),
      ),
    },
  });
  await markTwoPages();
  await userEvent.keyboard(
    '{ControlOrMeta>}x{/ControlOrMeta}{Home}{ControlOrMeta>}v{/ControlOrMeta}',
  );
  await expect
    .poll(() => shownNoticeCards().map((card) => card.innerText))
    .toEqual([expect.stringMatching(/was not moved.*Move refused.*Nothing was moved/s)]);
});

test.each(['same', 'replacement'])(
  'Copy checks the identity of a fresh duplicate on the next listing (%s)',
  async (listing) => {
    const { files, paths, holdListings } = await openFilesWindow();
    const release = holdListings();
    await chooseFromRowMenu('source.md', 'Duplicate');
    await expect.element(row('source copy.md')).toHaveAttribute('aria-selected', 'true');
    await row('source copy.md').click();
    await userEvent.keyboard('{ControlOrMeta>}c{/ControlOrMeta}');
    if (listing === 'replacement') {
      const id = files.idAt('source copy.md');
      const move = new URL(`/v1/brains/local/documents/${id}/move`, location.origin);
      expect(
        files.answer(move, {
          method: 'POST',
          body: JSON.stringify({ path: 'renamed.md', idempotencyKey: crypto.randomUUID() }),
        })?.ok,
      ).toBe(true);
      files.add(documentItem('source copy.md'));
      expect(files.idAt('source copy.md')).not.toBe(id);
    }
    release();
    await addFromOutside(files, 'arrived.md');
    await row('notes').click();
    await userEvent.keyboard('{ControlOrMeta>}v{/ControlOrMeta}');
    if (listing === 'replacement') {
      await expect
        .poll(() => shownNoticeCards().map((card) => card.innerText))
        .toContainEqual(expect.stringMatching(/Could not duplicate item.*source copy.md/s));
      expect(paths()).not.toContain('source copy copy.md');
    } else await expect.poll(paths).toContain('source copy copy.md');
  },
);

test('a partial Undo counts restored pages and names the blocked page', async () => {
  const { paths, sentPaths } = await openFilesWindow({
    trashRetentionDays: 30,
    changes: {
      rename: inTurn(
        (apply) => apply(),
        (apply) => apply(),
        (apply) => apply(),
        () => publicApiError(409, 'DOCUMENT_ALREADY_EXISTS', NAME_TAKEN),
      ),
    },
  });
  await markTwoPages();
  await userEvent.keyboard(
    '{ControlOrMeta>}x{/ControlOrMeta}{Home}{ControlOrMeta>}v{/ControlOrMeta}',
  );
  await expect.element(notice('Moved 2 items')).toBeVisible();
  await row('notes').click();
  const undo = '{ControlOrMeta>}z{/ControlOrMeta}';
  await userEvent.keyboard(undo);
  await expect.poll(() => sentPaths('rename')).toHaveLength(4);
  const [, , returned, blocked] = sentPaths('rename');
  expect(paths()).toContain(returned);
  expect(paths()).toContain(`notes/${blocked}`);
  await expect
    .poll(() =>
      shownNoticeCards()
        .map((card) => card.innerText)
        .join(' '),
    )
    .toContain('Undid move of 1 item');
  expect(
    shownNoticeCards()
      .map((card) => card.innerText)
      .join(' '),
  ).toContain(`Couldn't undo the change to ${blocked}: ${NAME_TAKEN}`);
  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
  await expect.element(notice('Redid move of 1 item')).toBeVisible();
  expect(sentPaths('rename').slice(4)).toEqual([`notes/${returned}`]);
});

test('moving the open folder with the keyboard keeps focus in Files while the listing catches up', async () => {
  const { holdListings, paths } = await openFilesWindow({
    documents: ['source.md', 'archive/index.md', 'notes/draft.md'],
  });
  await row('notes').click();
  await expect.element(row('draft.md')).toBeVisible();
  const release = holdListings();
  await userEvent.keyboard(
    '{ControlOrMeta>}x{/ControlOrMeta}{Home}{ControlOrMeta>}v{/ControlOrMeta}',
  );
  await expect.poll(paths).toContain('archive/notes/draft.md');
  await expect.poll(shownAddress).toBe('archive/notes/');
  release();
  await expect.element(row('notes')).toBeVisible();
  expect(treeRoot()?.activeElement?.getAttribute('role')).toBe('treeitem');
});

test.each(['Paste', 'Undo', 'refused Undo'])(
  'typing during %s searches Files and leaves the open page alone, even when another move goes first',
  async (action) => {
    const answer = held();
    const now: ChangeAnswer = (apply) => apply();
    const undo = action !== 'Paste';
    const { sentPaths } = await openFilesWindow({
      trashRetentionDays: 30,
      changes: { rename: undo ? inTurn(now, now, answer.answer) : answer.answer },
    });
    await markTwoPages();
    await userEvent.keyboard(
      '{ControlOrMeta>}x{/ControlOrMeta}{Home}{ControlOrMeta>}v{/ControlOrMeta}',
    );
    if (undo) {
      await expect.element(notice('Moved 2 items')).toBeVisible();
      await expect.element(row('draft.md')).toBeVisible();
      await row('source.md').click();
      await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
    }
    await expect.poll(() => sentPaths('rename').at(-1)).toBe(undo ? 'other.md' : 'notes/source.md');
    await userEvent.keyboard('xyz');
    if (action === 'refused Undo') {
      answer.release(refused('Move refused.'));
      await expect
        .poll(() =>
          shownNoticeCards()
            .map((card) => card.innerText)
            .join(' '),
        )
        .toContain('Move refused.');
      expect(shownAddress()).toBe('notes/source.md');
      expect(
        shownNoticeCards().flatMap((card) =>
          Array.from(card.querySelectorAll('bdi[translate="no"]'), (name) => name.textContent),
        ),
      ).toEqual(['other.md', 'source.md']);
    } else {
      answer.release();
      await expect.poll(shownAddress).toBe(undo ? 'source.md' : 'notes/source.md');
    }
    await expect
      .element(page.getByRole('textbox', { name: 'Search files', exact: true }))
      .toHaveValue('xyz');
    await expect
      .element(page.getByRole('textbox', { name: 'Page content' }))
      .toHaveTextContent(BRAIN_NOTE_TEXT);
  },
);

test('Duplicate copies a Markdown attachment as a file even when it has a page extension', async () => {
  const { paths } = await openFilesWindow({ items: [assetItem('legacy.md')] });
  await row('legacy.md').click();
  await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
  await expect.poll(paths).toContain('legacy copy.md');
});

test.each(['shortcut', 'menu'])(
  'Duplicate from the %s skips and names a pending row while copying the other selections',
  async (input) => {
    const copying = held();
    const { paths } = await openFilesWindow({
      documents: ['source.md', 'other.md'],
      changes: { duplicate: inTurn(copying.answer) },
    });
    await chooseFromRowMenu('source.md', 'Duplicate');
    await expect.element(row('source.md (duplicating…)')).toBeVisible();
    await row('other.md').click();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
    if (input === 'menu') await chooseFromRowMenu('other.md', 'Duplicate');
    else await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
    await expect.poll(paths).toContain('other copy.md');
    await expect
      .poll(() =>
        shownNoticeCards()
          .map((card) => card.innerText)
          .join(' '),
      )
      .toContain('source.md (duplicating…)');
    copying.release();
    await expect.poll(paths).toContain('source copy.md');
  },
);

test('Copy and Cut announce the focused file even when the open page is selected', async () => {
  const { paths } = await openFilesWindow();
  await row('source.md').dblClick();
  await row('other.md').click();
  await expect.poll(shownAddress).toBe('other.md');
  await tab('source.md').click();
  await expect.poll(shownAddress).toBe('source.md');
  await expect.element(row('source.md')).toHaveAttribute('aria-selected', 'true');
  const current = row('source.md').element();
  if (!(current instanceof HTMLElement)) throw new Error('The row cannot take focus');
  current.focus();
  await userEvent.keyboard('{ArrowUp}');
  expect(treeRoot()?.activeElement).toBe(row('other.md').element());
  await expect.element(row('source.md')).toHaveAttribute('aria-selected', 'true');
  const heard = recordClipboardMessages();
  await userEvent.keyboard('{ControlOrMeta>}ccx{/ControlOrMeta}');
  expect(heard).toEqual(['Copied: other.md', 'Copied: other.md', 'Cut: other.md']);
  await userEvent.keyboard('{Home}{ControlOrMeta>}v{/ControlOrMeta}');
  await expect.poll(paths).toContain('notes/other.md');
});

test.each([
  { ends: 'saved', key: '{Enter}', name: 'contract.md', changes: {} },
  { ends: 'left as it was', key: '{Escape}', name: 'charter.md', changes: {} },
  {
    ends: 'refused',
    key: '{Enter}',
    name: 'charter.md',
    changes: { rename: refused('You cannot rename this page.') },
  },
])(
  'Cut takes the row the arrows went to after a name was $ends',
  async ({ key, name, changes }) => {
    const { paths } = await openFilesWindow({
      documents: ['agenda.md', 'budget.md', 'charter.md'],
      changes,
    });
    await row('agenda.md').click();
    await eventually(shownAddress).toBe('agenda.md');
    await focusRow('charter.md');
    await userEvent.keyboard('{F2}');
    await nameField('charter.md').fill('contract.md');
    await userEvent.keyboard(key);
    await expect.element(row(name)).toBeVisible();
    await eventually(paths).toContain(name);
    await eventually(shownAddress).toBe(name);
    await changesHaveLanded();
    await eventually(focusedInTree).toBe(name);

    await userEvent.keyboard('{ArrowUp}');
    await eventually(focusedInTree).toBe('budget.md');
    const heard = recordClipboardMessages();
    await userEvent.keyboard('{ControlOrMeta>}x{/ControlOrMeta}');
    expect(heard).toEqual(['Cut: budget.md']);
  },
);

test.each([
  { by: 'a click', go: () => row('budget.md').click() },
  { by: 'an arrow key', go: () => userEvent.keyboard('{ArrowDown}') },
])(
  'Cut takes the other file of that name when one went to it by $by before the name was refused',
  async ({ go }) => {
    const answer = held();
    await openFilesWindow({
      documents: ['budget.md', 'charter.md'],
      changes: { rename: answer.answer },
    });
    await row('charter.md').click();
    await eventually(shownAddress).toBe('charter.md');
    await renameInline('charter.md', 'budget');
    await go();
    await eventually(focusedInTree).toBe('budget.md');
    answer.release(refused(NAME_TAKEN));
    await expect.element(row('charter.md')).toBeVisible();
    await changesHaveLanded();

    const heard = recordClipboardMessages();
    await userEvent.keyboard('{ControlOrMeta>}x{/ControlOrMeta}');
    expect(heard).toEqual(['Cut: budget.md']);
  },
);

test('Copy takes the file one marked after its rename was refused', async () => {
  const copying = held();
  await openFilesWindow({
    documents: ['agenda.md', 'budget.md'],
    changes: { duplicate: copying.answer },
  });
  await chooseFromRowMenu('budget.md', 'Duplicate');
  await expect.element(row('budget.md (duplicating…)')).toBeVisible();
  await focusRow('budget.md');
  await userEvent.keyboard('{F2}');
  expect(nameField('budget.md').query()).toBeNull();

  await userEvent.keyboard('{Control>}[Space]{/Control}');
  await expect.element(row('budget.md')).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{ArrowUp}');
  await eventually(focusedInTree).toBe('agenda.md');
  copying.release(refused('This file was not duplicated.'));
  await expect.element(row('budget.md (duplicating…)')).not.toBeInTheDocument();
  await changesHaveLanded();

  const heard = recordClipboardMessages();
  await userEvent.keyboard('{ControlOrMeta>}c{/ControlOrMeta}');
  expect(heard).toEqual(['Copied: budget.md']);
});

test('Copy announces nothing once you may only view, because Paste does nothing then', async () => {
  await openFilesWindow();
  await row('other.md').click();
  await expect.poll(shownAddress).toBe('other.md');
  const heard = recordClipboardMessages();
  await userEvent.keyboard('{ControlOrMeta>}c{/ControlOrMeta}');
  expect(heard).toEqual(['Copied: other.md']);

  onTestFinished(() => setBrowserBrainEntryAccess(null));
  act(() => setBrowserBrainEntryAccess(VIEW_ONLY_ACCESS));
  await userEvent.keyboard('{ControlOrMeta>}c{/ControlOrMeta}');
  expect(heard).toEqual(['Copied: other.md']);
});
