import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getPageListCache, subscribePageListCache } from '@/editor/page-list-cache';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import { emitCreateUntitledFile } from '@/lib/create-file-events';
import { emitDocumentsChanged } from '@/lib/documents-events';
import {
  emitFileTreeMenuActionDelete,
  emitFileTreeMenuActionRename,
} from '@/lib/file-tree-menu-action-events';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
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
  type ChangeAnswer,
  chooseFromRowMenu,
  focusedEditorPage,
  held,
  inTree,
  inTurn,
  lost,
  menuItem,
  nameField,
  openFilesWindow,
  refused,
  renameInline,
  row,
  shownAddress,
  tab,
  treeRoot,
} from './file-tree-changes.test-helper';
import { eventually } from './file-tree-window.test-helper';
import { shownNoticeCards } from './ui/base-toast.test-helper';

const CHECK_FILES = 'Could not confirm the change. Check Files before trying again.';
const NAME_TAKEN = 'File already exists.';
const PAGE_MAY_EXIST = 'Your page may already be created. Check Files before trying again.';

function notice(text: string) {
  return page.getByText(text, { exact: true }).first();
}

async function renameFromItsTab(path: string, name: string): Promise<void> {
  await row(path.split('/').pop() ?? path).click();
  await tab(path).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Rename/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Rename', exact: true });
  const field = dialog.getByRole('textbox', { name: 'Name', exact: true });
  await expect.element(field).toHaveValue(path.split('/').pop() ?? path);
  await field.fill(name);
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

test('Duplicate shows a placeholder beside the source before the server answers, then opens the copy the server named', async () => {
  const copying = held();
  const { files, holdListings } = await openFilesWindow({
    changes: { duplicate: copying.answer },
  });

  await chooseFromRowMenu('source.md', 'Duplicate');
  await expect.element(row('source.md (duplicating…)')).toBeVisible();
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
  await expect.element(notice('Undid creation of other copy.md')).toBeVisible();
  await expect.element(row('other copy.md')).not.toBeInTheDocument();
  expect(paths()).not.toContain('other copy.md');
  await redo();
  await expect.element(notice('Redid creation of other copy.md')).toBeVisible();
  await expect.element(row('other copy.md')).toBeVisible();
  expect(paths()).toContain('other copy.md');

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
  await expect.element(row('ideas.md')).toBeVisible();
  expect(sentPaths('rename')).toEqual(['ideas.md', 'source.md', 'ideas.md', 'source.md']);
});

test.each([
  ['the other rename is confirmed', undefined],
  ['the other rename is refused', refused('You cannot rename this page.')],
])(
  'renaming the open page hands focus back to its editor, while another page is being renamed and %s, and also alone',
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

    await eventually(focusedEditorPage).toBe('renamed.md');

    await renameInline('renamed.md', 'again.md');
    await eventually(focusedEditorPage).toBe('again.md');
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
  await expect.element(row('notes')).toHaveAttribute('aria-expanded', 'true');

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
