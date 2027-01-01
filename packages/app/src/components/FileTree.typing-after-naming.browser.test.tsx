import { publicApiCallNotSent } from '@inkeep/openknowledge-core/public-api';
import { configure, getConfig } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { getEditorForDoc } from '@/editor/active-editor';
import { getRenameFocusTarget } from '@/editor/rename-focus-intent';
import { performEditHistory } from '@/lib/file-op-shortcut';
import { emitFileTreeMenuActionRename } from '@/lib/file-tree-menu-action-events';
import { installTextHistoryGuard } from '@/lib/text-history-guard';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { playAnimationsAtTheirOwnSpeed } from '../../tests/foundation/animation-speed';
import { BRAIN_NOTE_TEXT } from './brain-window.test-helper';
import {
  addFromOutside,
  type ChangeAnswer,
  held,
  inTurn,
  lost,
  nameField,
  nameInTheTabMenu,
  openFilesWindow,
  refused,
  renameInline,
  row,
  shownAddress,
  tab,
  treeRoot,
} from './file-tree-changes.test-helper';
import {
  changesHaveLanded,
  clickBelowTheRows,
  eventually,
  focusedInTree,
  focusRow,
  selectedRowNames,
  toggleFolderByCaret,
  trashQuestion,
} from './file-tree-window.test-helper';

const TYPED = 'Why the fox?{Enter}It jumpz{Backspace}s.';
const LINES = ['Why the fox?', 'It jumps.'];
const CHECK_FILES = 'Could not confirm the change. Check Files before trying again.';
const NETWORK_ERROR = 'Network error — please try again';
const NO_CHANGES = 'You cannot change this brain.';
const appliedButUnanswered: ChangeAnswer = (apply) => {
  apply();
  throw new TypeError('Failed to fetch');
};
const neverSent: ChangeAnswer = () => {
  throw publicApiCallNotSent(new TypeError('Failed to fetch'));
};

async function nameNewFile(name: string): Promise<void> {
  await page.getByRole('button', { name: 'New file', exact: true }).click();
  await nameField('Untitled.md').fill(name);
}

async function openPage(name: string): Promise<void> {
  await row(name).click();
  await expect.element(page.getByText(BRAIN_NOTE_TEXT, { exact: true })).toBeVisible();
}

async function dropText(text: string, place: Locator): Promise<void> {
  const line = place.element();
  const { left: clientX, top, height } = line.getBoundingClientRect();
  const dataTransfer = new DataTransfer();
  dataTransfer.setData('text/plain', text);
  const at = { clientX, clientY: top + height / 2, dataTransfer, bubbles: true, cancelable: true };
  line.dispatchEvent(new DragEvent('drop', at));
}

async function nameFromTheAppMenu(path: string, name: string): Promise<void> {
  emitFileTreeMenuActionRename({ kind: 'doc', target: path, documentPath: path });
  await nameField(path).fill(name);
}

async function nameOpenPage(name: string): Promise<void> {
  await openPage('source.md');
  await nameFromTheAppMenu('source.md', name);
}

function linesOf(path: string): (string | null)[] {
  const editor = Array.from(
    document.querySelectorAll(
      `[data-ok-activity-host="${path}"] :is(.ProseMirror, [data-text-doc-editor] .cm-content)`,
    ),
  ).find((candidate) => candidate.checkVisibility());
  return Array.from(editor?.children ?? [], (line) => line.textContent);
}

function pageWithTheCursor(): string | null {
  const editor = document.activeElement?.closest('[contenteditable="true"]');
  return editor?.closest('[data-ok-activity-host]')?.getAttribute('data-ok-activity-host') ?? null;
}

function typeOnceTheTabShows(name: string, letter: string): Promise<string | null> {
  const typedInto = Promise.withResolvers<string | null>();
  const typing = new MutationObserver(() => {
    if (tab(name).elements().length === 0) return;
    typing.disconnect();
    typedInto.resolve(pageWithTheCursor());
    // oxlint-disable-next-line typescript/no-deprecated -- only execCommand types before the next step of the page change
    document.execCommand('insertText', false, letter);
  });
  typing.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => typing.disconnect());
  return typedInto.promise;
}

function fileSearch() {
  return page.getByRole('textbox', { name: 'Search files', exact: true });
}

test.each([
  { what: 'a new page', change: 'create', path: 'Ideas.md', name: nameNewFile, kept: [] },
  { what: 'a new text file', change: 'create', path: 'ideas.py', name: nameNewFile, kept: [] },
  { what: 'a new Makefile', change: 'create', path: 'Makefile', name: nameNewFile, kept: [] },
  {
    what: 'the open page',
    change: 'rename',
    path: 'Ideas.md',
    name: nameOpenPage,
    kept: [BRAIN_NOTE_TEXT],
  },
] as const)(
  'what is typed right after naming $what is in it, also while the server has not answered',
  async ({ change, path, name, kept }) => {
    const answer = held();
    await openFilesWindow({ documents: ['source.md'], changes: { [change]: answer.answer } });
    await name(path);

    await userEvent.keyboard(`{Enter}${TYPED}`);
    expect(fileSearch().elements()).toEqual([]);
    answer.release();

    await eventually(pageWithTheCursor).toBe(path);
    await userEvent.keyboard('!');
    const [first, last] = LINES;
    await eventually(() => linesOf(path)).toEqual([first, `${last}!${kept.join('')}`]);
    expect(shownAddress()).toBe(path);
  },
);

async function nameWithF2(name: string): Promise<void> {
  await openPage('source.md');
  await userEvent.keyboard('{F2}');
  await nameField('source.md').fill(name);
}

async function renameHasSettled(path: string): Promise<void> {
  await eventually(shownAddress).toBe(path);
  await eventually(getRenameFocusTarget).toBeNull();
  await changesHaveLanded();
}

test.each([
  {
    after: 'F2, a name and Enter',
    change: async () => {
      await nameWithF2('Ideas.md');
      await userEvent.keyboard('{Enter}');
    },
    path: 'Ideas.md',
    marks: '{Shift>}{ArrowDown}{ArrowDown}{/Shift}',
    asks: 'Move selected items to the Trash',
  },
  {
    after: 'a name typed with its menu',
    change: async () => {
      await openPage('source.md');
      await renameInline('source.md', 'Ideas.md');
    },
    path: 'Ideas.md',
    marks: '',
    asks: 'Move Ideas.md to the Trash',
  },
  {
    after: 'F2, a name and a click below the files',
    change: async () => {
      await nameWithF2('Ideas.md');
      await clickBelowTheRows();
    },
    path: 'Ideas.md',
    marks: '',
    asks: 'Move Ideas.md to the Trash',
  },
  {
    after: 'a drag into a folder',
    change: async () => {
      await openPage('source.md');
      await userEvent.dragAndDrop(row('source.md'), row('notes'));
    },
    path: 'notes/source.md',
    marks: '',
    asks: 'Move source.md to the Trash',
  },
])(
  'after $after the keyboard stays in Files: Delete asks about files, and the open page keeps its text',
  async ({ change, path, marks, asks }) => {
    await openFilesWindow({
      documents: ['source.md', 'tulips.md', 'violets.md', 'notes/draft.md'],
    });
    await change();
    await renameHasSettled(path);

    if (marks) await userEvent.keyboard(marks);

    expect(await trashQuestion()).toBe(asks);
    expect(linesOf(path)).toEqual([BRAIN_NOTE_TEXT]);
  },
);

test.each([
  {
    how: 'a drag',
    move: async () => {
      await userEvent.dragAndDrop(row('source.md'), row('notes'));
    },
  },
  {
    how: 'Cut and Paste',
    move: async () => {
      await userEvent.keyboard('{ControlOrMeta>}x{/ControlOrMeta}');
      await focusRow('notes');
      await userEvent.keyboard('{ControlOrMeta>}v{/ControlOrMeta}');
    },
  },
])(
  'after $how into a folder one had folded, the keyboard is on the file, so Delete asks about it and not about the folder',
  async ({ move }) => {
    const answer = held();
    const { files } = await openFilesWindow({
      documents: ['source.md', 'notes/draft.md'],
      changes: { rename: answer.answer },
    });
    await openPage('source.md');
    await toggleFolderByCaret('notes');
    await toggleFolderByCaret('notes');
    await expect.element(row('notes')).toHaveAttribute('aria-expanded', 'false');
    await move();
    await expect.element(row('source.md')).not.toBeInTheDocument();
    await addFromOutside(files, 'tulips.md');
    answer.release();
    await renameHasSettled('notes/source.md');

    expect(focusedInTree()).toBe('source.md');
    expect(await trashQuestion()).toBe('Move source.md to the Trash');
  },
);

test('what one types after a new name in Files searches Files, also before the server has answered, and Escape leads back to the row', async () => {
  const answer = held();
  await openFilesWindow({
    documents: ['agenda.md', 'source.md'],
    changes: { rename: answer.answer },
  });
  await openPage('source.md');
  await page.getByText(BRAIN_NOTE_TEXT).click();
  await eventually(pageWithTheCursor).toBe('source.md');
  await renameInline('source.md', 'ideas');

  await userEvent.keyboard('{Enter}{Backspace}ag');
  answer.release();
  await renameHasSettled('ideas.md');
  await userEvent.keyboard('en');
  await expect.element(fileSearch()).toHaveValue('agen');
  await userEvent.keyboard('{Escape}');

  await eventually(focusedInTree).toBe('ideas.md');
  expect(fileSearch().elements()).toEqual([]);
  expect(shownAddress()).toBe('ideas.md');
  expect(linesOf('ideas.md')).toEqual([BRAIN_NOTE_TEXT]);
});

test('a click on the page beside its text that ends its new name gives the page the keyboard', async () => {
  await openFilesWindow({ documents: ['source.md'] });
  await nameWithF2('Ideas.md');

  const { height } = region('source.md').element().getBoundingClientRect();
  await region('source.md').click({ position: { x: 14, y: height / 2 } });
  await userEvent.keyboard('be');

  await eventually(pageWithTheCursor).toBe('Ideas.md');
  await userEvent.keyboard('fore');
  await eventually(() => linesOf('Ideas.md')).toEqual([`before${BRAIN_NOTE_TEXT}`]);
});

test('the renamed row keeps the keyboard while its extension is added and the file list is read again', async () => {
  const answer = held();
  const { files } = await openFilesWindow({
    documents: ['agenda.md', 'source.md'],
    changes: { rename: answer.answer },
  });
  await openPage('source.md');
  const focused = new Set<string | null>();
  const tree = treeRoot() ?? expect.unreachable('Files is not shown');
  const note = ({ target }: Event) =>
    focused.add(target instanceof Element ? target.getAttribute('aria-label') : null);
  tree.addEventListener('focusin', note);
  onTestFinished(() => tree.removeEventListener('focusin', note));

  await renameInline('source.md', 'ideas');
  await addFromOutside(files, 'tulips.md');
  answer.release();
  await renameHasSettled('ideas.md');

  expect(focusedInTree()).toBe('ideas.md');
  expect(focused).toContain('ideas');
  expect(focused).not.toContain('agenda.md');
});

test.each(['never', 'between the two keys', 'after them'])(
  'rows marked while a rename is on its way stay marked, and the keyboard stays where the arrows went, with Files read again %s',
  async (readAgain) => {
    const answer = held();
    const { files } = await openFilesWindow({
      documents: ['agenda.md', 'source.md', 'tulips.md', 'violets.md'],
      changes: { rename: answer.answer },
    });
    await openPage('source.md');
    await renameInline('source.md', 'ideas');
    await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}');
    if (readAgain === 'between the two keys') await addFromOutside(files, 'zebra.md');
    await userEvent.keyboard('{Shift>}{ArrowDown}{/Shift}');
    if (readAgain === 'after them') await addFromOutside(files, 'zebra.md');
    answer.release();
    await renameHasSettled('ideas.md');

    expect(focusedInTree()).toBe('violets.md');
    expect(selectedRowNames()).toEqual(['ideas.md', 'tulips.md', 'violets.md']);
    expect(await trashQuestion()).toBe('Move selected items to the Trash');
  },
);

test('the renamed row is in sight with the keyboard, also when its new name sorts it far down and after a search', async () => {
  const others = Array.from({ length: 40 }, (_, index) => `notes/note-${index + 10}.md`);
  await openFilesWindow({
    documents: ['agenda.md', 'notes/alpha.md', ...others],
    viewport: { width: 1600, height: 360 },
  });
  await toggleFolderByCaret('notes');
  await row('alpha.md').click();
  await renameInline('alpha.md', 'zebra');
  await renameHasSettled('notes/zebra.md');

  expect(focusedInTree()).toBe('zebra.md');
  await expect.element(row('zebra.md')).toBeInViewport();

  for (const word of ['note', 'hello']) {
    await userEvent.keyboard(word);
    await expect.element(fileSearch()).toHaveValue(word);
    await userEvent.keyboard('{Escape}');
    await eventually(focusedInTree).toBe('zebra.md');
    await expect.element(row('zebra.md')).toBeInViewport();
  }
});

test.each(['while Files stays as it is', 'while Files is read again'])(
  'a name that another file has already gives the keyboard back to the file, not to the other one, %s',
  async (meanwhile) => {
    const answer = held();
    const { files } = await openFilesWindow({
      documents: ['agenda.md', 'grove.md', 'source.md'],
      changes: { rename: answer.answer },
    });
    await openPage('source.md');
    await renameInline('source.md', 'grove');
    if (meanwhile === 'while Files is read again') await addFromOutside(files, 'tulips.md');

    answer.release(refused('A file with this name exists.'));

    await expect.element(page.getByText('A file with this name exists.')).toBeVisible();
    expect(focusedInTree()).toBe('source.md');
    expect(await trashQuestion()).toBe('Move source.md to the Trash');
  },
);

test('refusing a page extension change keeps the original name selected and ready to rename again', async () => {
  const { paths } = await openFilesWindow();
  await openPage('source.md');
  await renameInline('source.md', 'source.md copy');
  await changesHaveLanded();

  expect.soft(selectedRowNames()).toEqual(['source.md']);
  expect.soft(focusedInTree()).toBe('source.md');
  await userEvent.keyboard('{F2}');
  await expect.element(nameField('source.md')).toHaveValue('source.md');
  await userEvent.fill(nameField('source.md'), 'cedar.md');
  await userEvent.keyboard('{Enter}');
  await changesHaveLanded();
  expect(paths()).toContain('cedar.md');
  expect(paths()).not.toContain('source.md');
});

test('a name that no file may have, left by a click below the files, gives the keyboard back to the file', async () => {
  const { sent } = await openFilesWindow({ documents: ['agenda.md', 'source.md'] });
  await nameWithF2('why?');
  await clickBelowTheRows();

  await expect.element(row('source.md')).toBeVisible();
  expect(await trashQuestion()).toBe('Move source.md to the Trash');
  expect(sent).toEqual([]);
});

test('a refused name for a folder leaves the keyboard on the file in it that the arrows went to', async () => {
  const answer = held();
  await openFilesWindow({
    documents: ['agenda.md', 'old/draft.md'],
    changes: { rename: answer.answer },
  });
  await toggleFolderByCaret('old');
  await expect.element(row('draft.md')).toBeVisible();
  await renameInline('old', 'new');
  await userEvent.keyboard('{ArrowDown}');
  await eventually(focusedInTree).toBe('draft.md');

  answer.release(refused(NO_CHANGES));

  await expect.element(page.getByText(NO_CHANGES, { exact: true })).toBeVisible();
  await expect.element(row('old')).toBeVisible();
  expect(await trashQuestion()).toBe('Move draft.md to the Trash');
});

test('a rename whose answer was lost and that never happened leaves the keyboard on the file', async () => {
  const { holdListings } = await openFilesWindow({
    documents: ['agenda.md', 'source.md'],
    changes: { rename: lost },
  });
  await openPage('source.md');
  const release = holdListings();
  await renameInline('source.md', 'ideas');
  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();

  release();

  await expect.element(row('source.md')).toBeVisible();
  await changesHaveLanded();
  expect(await trashQuestion()).toBe('Move source.md to the Trash');
});

test.each([
  { kind: 'Markdown editor', from: 'source.md', path: 'ideas.md', name: 'Markdown source' },
  { kind: 'text editor', from: 'source.py', path: 'ideas.py', name: /text editor$/ },
])(
  'the $kind keeps its cursor through a rename in Files for whoever comes back to the page by keyboard',
  async ({ kind, from, path, name }) => {
    onTestFinished(() => {
      Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
      localStorage.removeItem('ok-editor-mode-v1');
    });
    await openFilesWindow({
      documents: ['other.md', from],
      documentText: () => 'first\n\nsecond\n\nthird',
    });
    await row(from).dblClick();
    await expect.element(page.getByText('second', { exact: true }).first()).toBeVisible();
    if (kind === 'Markdown editor')
      await page.getByRole('button', { name: 'Markdown editor', exact: true }).click();
    const editor = page.getByRole('textbox', { name });
    await editor.getByText('second', { exact: true }).click();
    await userEvent.keyboard('{End}');
    await eventually(pageWithTheCursor).toBe(from);
    await renameInline(from, path);
    await userEvent.keyboard('{ArrowDown}');
    await renameHasSettled(path);

    await page.getByRole('textbox', { name: 'Ask AI', exact: true }).click();
    await userEvent.keyboard('{Escape}');
    await eventually(pageWithTheCursor).toBe(path);
    await userEvent.keyboard('!');

    await eventually(() =>
      Array.from(editor.element().children, (line) => line.textContent).filter(Boolean),
    ).toEqual(['first', 'second!', 'third']);
  },
);

test.each([
  { where: 'the text', from: 'source.md', name: 'Ideas.md', shown: 'Ideas.md', in: 'Page content' },
  {
    where: 'the Markdown',
    from: 'source.md',
    name: 'Ideas.md',
    shown: 'Ideas.md',
    in: 'Markdown source',
  },
  {
    where: 'a text file',
    from: 'source.py',
    name: 'ideas.py',
    shown: 'ideas.py',
    in: /text editor$/,
  },
  {
    where: 'the text once the app has refused the name',
    from: 'source.md',
    name: 'page.png',
    shown: 'source.md',
    in: 'Page content',
  },
])(
  'after a rename in the menu of its tab one types on where the cursor stood, in $where',
  async ({ from, name, shown, in: label }) => {
    onTestFinished(() => {
      Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
      localStorage.removeItem('ok-editor-mode-v1');
    });
    const answer = held();
    await openFilesWindow({
      documents: ['other.md', from],
      documentText: () => 'first\n\nsecond\n\nthird',
      changes: { rename: answer.answer },
    });
    await row(from).dblClick();
    await expect.element(page.getByText('second', { exact: true }).first()).toBeVisible();
    if (label === 'Markdown source')
      await page.getByRole('button', { name: 'Markdown editor', exact: true }).click();
    const editor = page.getByRole('textbox', { name: label });
    await editor.getByText('second', { exact: true }).click();
    await userEvent.keyboard('{End}');

    await nameInTheTabMenu(from, name);
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByRole('dialog', { name: 'Rename' })).not.toBeInTheDocument();
    await userEvent.keyboard(' line');
    const lines = () =>
      Array.from(editor.element().children, (line) => line.textContent).filter(Boolean);
    await eventually(lines).toEqual(['first', 'second line', 'third']);
    answer.release();
    await eventually(pageWithTheCursor).toBe(shown);
    await userEvent.keyboard('!');

    await eventually(lines).toEqual(['first', 'second line!', 'third']);
  },
);

const pressUndo = () => userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
const chooseUndoInTheAppMenu = async () =>
  performEditHistory('undo', document.activeElement, () => expect.unreachable('text Undo'));

test.each([
  { page: 'the page one writes in', writing: true, tooEarly: false, undo: pressUndo },
  { page: 'the page one reads', writing: false, tooEarly: false, undo: pressUndo },
  { page: 'a page, by the menu', writing: true, tooEarly: false, undo: chooseUndoInTheAppMenu },
  { page: 'a page, once it is saved', writing: true, tooEarly: true, undo: pressUndo },
])(
  'Undo takes back a new name given to the tab of $page, and no words',
  async ({ writing, tooEarly, undo }) => {
    onTestFinished(installTextHistoryGuard());
    const answer = held();
    const { paths, sentPaths } = await openFilesWindow({
      documents: ['source.md'],
      trashRetentionDays: 30,
      changes: { rename: answer.answer },
    });
    await openPage('source.md');
    if (writing) {
      await page.getByText(BRAIN_NOTE_TEXT).click();
      await userEvent.keyboard('{End} More.');
    }
    const text = page.getByText(writing ? `${BRAIN_NOTE_TEXT} More.` : BRAIN_NOTE_TEXT, {
      exact: true,
    });
    await expect.element(text).toBeVisible();
    await nameInTheTabMenu('source.md', 'plans.md');
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByRole('dialog', { name: 'Rename' })).not.toBeInTheDocument();
    if (tooEarly) await undo();
    answer.release();
    await renameHasSettled('plans.md');
    expect(sentPaths('rename')).toEqual(['plans.md']);
    await expect.element(text).toBeVisible();

    await undo();

    await eventually(() => sentPaths('rename')).toEqual(['plans.md', 'source.md']);
    await renameHasSettled('source.md');
    expect(paths()).toEqual(['source.md']);
    await expect.element(text).toBeVisible();
  },
);

test('Undo outside the text takes back a new name of the tab, also while it is being saved', async () => {
  onTestFinished(installTextHistoryGuard());
  const answer = held();
  const { sentPaths } = await openFilesWindow({
    documents: ['source.md'],
    trashRetentionDays: 30,
    changes: { rename: answer.answer },
  });
  await openPage('source.md');
  await page.getByText(BRAIN_NOTE_TEXT).click();
  await nameInTheTabMenu('source.md', 'plans.md');
  await userEvent.keyboard('{Enter}');
  const provider = window.__activeProvider ?? expect.unreachable('no page is connected');
  emitProviderEvent(provider, 'authenticationFailed', { reason: 'rename-redirect:plans.md' });
  await eventually(pageWithTheCursor).toBe('plans.md');
  getEditorForDoc('plans.md')?.view.dom.blur();
  expect(document.activeElement).toBe(document.body);

  await pressUndo();
  answer.release();

  await eventually(() => sentPaths('rename')).toEqual(['plans.md', 'source.md']);
  await renameHasSettled('source.md');
  await expect.element(page.getByText(BRAIN_NOTE_TEXT, { exact: true })).toBeVisible();
});

test('a second Undo while the page comes back from a new name of its tab takes nothing else back in Files', async () => {
  onTestFinished(installTextHistoryGuard());
  const answer = held();
  const { sentPaths } = await openFilesWindow({
    documents: ['source.md', 'trip.md'],
    trashRetentionDays: 30,
    changes: {
      rename: inTurn(
        (apply) => apply(),
        (apply) => apply(),
        answer.answer,
      ),
    },
  });
  await nameFromTheAppMenu('trip.md', 'travel.md');
  await userEvent.keyboard('{Enter}');
  await expect.element(row('travel.md')).toBeVisible();
  await changesHaveLanded();
  await openPage('source.md');
  await page.getByText(BRAIN_NOTE_TEXT).click();
  await userEvent.keyboard('{End} More.');
  await nameInTheTabMenu('source.md', 'plans.md');
  await userEvent.keyboard('{Enter}');
  await renameHasSettled('plans.md');
  const undoOutsideTheText = async () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await pressUndo();
  };

  await pressUndo();
  await undoOutsideTheText();
  answer.release();
  await renameHasSettled('source.md');
  await undoOutsideTheText();
  await changesHaveLanded();

  expect(sentPaths('rename')).toEqual(['travel.md', 'plans.md', 'source.md']);
});

test.each([
  { how: 'typed', add: () => userEvent.keyboard('!'), shown: /More\.!$/ },
  {
    how: 'dropped',
    add: () => dropText('Water early.', page.getByText(/More\.$/)),
    shown: /Water early\./,
  },
])('Undo after renaming a tab first takes back what was $how since', async ({ add, shown }) => {
  onTestFinished(installTextHistoryGuard());
  const { sentPaths } = await openFilesWindow({
    documents: ['source.md'],
    trashRetentionDays: 30,
  });
  await openPage('source.md');
  await page.getByText(BRAIN_NOTE_TEXT).click();
  await userEvent.keyboard('{End} More.');
  await nameInTheTabMenu('source.md', 'plans.md');
  await userEvent.keyboard('{Enter}');
  await renameHasSettled('plans.md');
  await add();
  await expect.element(page.getByText(shown)).toBeVisible();

  await pressUndo();

  await expect.element(page.getByText(`${BRAIN_NOTE_TEXT} More.`, { exact: true })).toBeVisible();
  await expect.element(page.getByText(shown)).not.toBeInTheDocument();
  expect(sentPaths('rename')).toEqual(['plans.md']);
});

test('after a rename in the menu of its tab the keys leave a page alone whose cursor is out of sight', async () => {
  const text = Array.from({ length: 200 }, (_, line) => `line ${line}`).join('\n\n');
  await openFilesWindow({ documents: ['source.md'], documentText: () => text });
  await row('source.md').dblClick();
  await page.getByText('line 1', { exact: true }).click();
  const scroller = (path: string) =>
    document.querySelector(`[data-ok-activity-host="${path}"] .editor-doc-scroll`);
  scroller('source.md')?.scrollTo({ top: 3000 });

  await nameInTheTabMenu('source.md', 'Ideas.md');
  await userEvent.keyboard('{Enter}');
  await eventually(() => document.activeElement === scroller('Ideas.md')).toBe(true);
  await userEvent.keyboard('{ }x');

  expect(document.activeElement).toBe(scroller('Ideas.md'));
  expect(linesOf('Ideas.md').slice(0, 3)).toEqual(['line 0', 'line 1', 'line 2']);
});

test.each([
  { where: 'the Markdown', from: 'source.md', name: 'Ideas.md', in: 'Markdown source' },
  { where: 'a text file', from: 'source.py', name: 'ideas.py', in: /text editor$/ },
])(
  'after a rename in the menu of its tab the next key leaves a marked word alone, in $where, also beside a second cursor',
  async ({ from, name, in: label }) => {
    if (label === 'Markdown source') localStorage.setItem('ok-editor-mode-v1', 'source');
    onTestFinished(() => localStorage.removeItem('ok-editor-mode-v1'));
    await openFilesWindow({
      documents: ['other.md', from],
      documentText: () => 'first\n\nsecond\n\nthird',
    });
    await row(from).dblClick();
    const editor = page.getByRole('textbox', { name: label });
    await editor.getByText('second', { exact: true }).dblClick();
    await editor.getByText('third', { exact: true }).click({ modifiers: ['ControlOrMeta'] });

    await nameInTheTabMenu(from, name);
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByRole('dialog', { name: 'Rename' })).not.toBeInTheDocument();
    await renameHasSettled(name);
    await userEvent.keyboard('x');

    expect(
      Array.from(editor.element().children, (line) => line.textContent).filter(Boolean),
    ).toEqual(['first', 'second', 'third']);
  },
);

test('Escape in the rename of a tab gives the keyboard back to the tab', async () => {
  await openFilesWindow({ documents: ['source.md'] });
  await openPage('source.md');
  await page.getByText(BRAIN_NOTE_TEXT, { exact: true }).click();

  await nameInTheTabMenu('source.md', 'Ideas.md');
  await userEvent.keyboard('{Escape}');

  await expect.element(tab('source.md')).toHaveFocus();
});

test('a new Makefile takes typing before the file list refreshes', async () => {
  playAnimationsAtTheirOwnSpeed();
  const previous = getConfig().reactStrictMode;
  configure({ reactStrictMode: true });
  onTestFinished(() => configure({ reactStrictMode: previous }));
  const answer = held();
  const { holdListings } = await openFilesWindow({
    documents: ['source.md'],
    changes: { create: answer.answer },
  });
  await openPage('source.md');
  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
  const search = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await expect.element(search.getByRole('combobox')).toHaveFocus();
  await userEvent.keyboard('New file');
  await search.getByRole('option', { name: /^New file/ }).click();
  const path = 'tools/Makefile';
  await page.getByRole('dialog', { name: 'New file' }).getByRole('textbox').fill(path);
  const refresh = holdListings();
  await userEvent.keyboard('{Enter}all');
  answer.release();
  const editor = page.getByRole('textbox', { name: 'Makefile — text editor' });
  await expect.element(editor).toHaveFocus();
  refresh();
  await userEvent.keyboard(':');
  await eventually(() => linesOf(path)).toEqual(['all:']);
});

test('Select all marks the letters that wait for a new file, and no command changes another file meanwhile', async () => {
  const answer = held();
  const { sent, paths } = await openFilesWindow({
    documents: ['source.md'],
    changes: { create: answer.answer },
  });
  await nameNewFile('ideas.py');

  await userEvent.keyboard('{Enter}ab');
  for (const key of ['z', 'y', 'a', 'c', 'x', 'd', '{Backspace}'])
    await userEvent.keyboard(`{ControlOrMeta>}${key}{/ControlOrMeta}`);
  await userEvent.keyboard('{Delete}c');
  expect(page.getByRole('alertdialog').elements()).toEqual([]);
  answer.release();

  await eventually(pageWithTheCursor).toBe('ideas.py');
  await eventually(() => linesOf('ideas.py')).toEqual(['c']);
  expect(sent.map(({ change }) => change)).toEqual(['create']);
  expect(paths().toSorted()).toEqual(['ideas.py', 'source.md']);
});

test('a rename that the server refuses leaves what was typed after it out of the page, and Files searches again', async () => {
  const answer = held();
  await openFilesWindow({ documents: ['source.md'], changes: { rename: answer.answer } });
  await nameOpenPage('Ideas.md');

  await userEvent.keyboard('{Enter}typed');
  answer.release(refused(NO_CHANGES));
  await expect.element(page.getByText(NO_CHANGES, { exact: true })).toBeVisible();

  expect(linesOf('source.md')).toEqual([BRAIN_NOTE_TEXT]);
  expect(fileSearch().elements()).toEqual([]);
  await userEvent.keyboard('so');
  await expect.element(fileSearch()).toHaveValue('so');
});

test.each([
  { what: 'a page renamed to a text file', from: 'source.md', path: 'ideas.py', text: 'Kept.' },
  { what: 'a text file renamed to a page', from: 'source.py', path: 'Ideas.md', text: 'Kept.' },
  {
    what: 'a renamed slide deck',
    from: 'source.md',
    path: 'Ideas.md',
    text: '---\nslides: true\n---\n\nKept.',
  },
])(
  'what is typed right after the rename is in $what, with the cursor',
  async ({ from, path, text }) => {
    const answer = held();
    await openFilesWindow({
      documents: [from],
      documentText: () => text,
      changes: { rename: answer.answer },
    });
    await row(from).click();
    await expect.element(page.getByText('Kept.').first()).toBeVisible();
    await nameFromTheAppMenu(from, path);

    await userEvent.keyboard('{Enter}be');
    answer.release();
    await eventually(pageWithTheCursor).toBe(path);
    await userEvent.keyboard('fore');

    await eventually(() => document.activeElement?.textContent).toContain('before');
    expect(document.activeElement?.textContent).toContain('Kept.');
  },
);

test('a click into the page while its rename is on its way puts what was typed there first', async () => {
  const answer = held();
  await openFilesWindow({ documents: ['source.md'], changes: { rename: answer.answer } });
  await nameOpenPage('Ideas.md');
  const shown = `one ${BRAIN_NOTE_TEXT}`;

  await userEvent.keyboard('{Enter}one ');
  await page.getByText(BRAIN_NOTE_TEXT).click();
  await eventually(() => linesOf('source.md')).toEqual([shown]);
  await eventually(() => getEditorForDoc('source.md')?.state.selection.head).toBe(shown.length + 1);
  await userEvent.keyboard(' two');
  answer.release();

  await eventually(pageWithTheCursor).toBe('Ideas.md');
  await eventually(() => linesOf('Ideas.md')).toEqual([`${shown} two`]);
});

test('what is typed right after the New file shortcut on a row is in the untitled page', async () => {
  const answer = held();
  await openFilesWindow({ documents: ['source.md'], changes: { create: answer.answer } });
  await row('source.md').click();
  await expect.element(page.getByText(BRAIN_NOTE_TEXT, { exact: true })).toBeVisible();

  await userEvent.keyboard(`{ControlOrMeta>}n{/ControlOrMeta}${TYPED}`);
  await eventually(pageWithTheCursor).toBe('untitled.md');
  await eventually(() => linesOf('untitled.md')).toEqual(LINES);
});

test('what is typed after a refused text file is in no later file of that name', async () => {
  const answer = held();
  const { files } = await openFilesWindow({
    documents: ['source.md'],
    changes: { create: answer.answer },
  });
  await nameNewFile('ideas.py');
  await userEvent.keyboard('{Enter}ab');
  answer.release(refused(NO_CHANGES));
  await expect.element(page.getByText(NO_CHANGES, { exact: true })).toBeVisible();
  await userEvent.keyboard('{Escape}');

  await addFromOutside(files, 'ideas.py');
  await row('ideas.py').click();
  await eventually(() => linesOf('ideas.py')).toEqual([BRAIN_NOTE_TEXT]);
});

test.each([
  { named: 'Ideas.md', stored: 'Ideas 2.md' },
  { named: 'ideas.py', stored: 'ideas 2.py' },
])(
  'what is typed right after naming $named is in $stored when the server stores it there, also when an arrow key ended the wait',
  async ({ named, stored }) => {
    const document = documentItem(stored);
    const { files } = await openFilesWindow({
      documents: ['source.md'],
      documentText: () => '',
      changes: {
        create: () => {
          files.add(document);
          return Response.json({ document }, { status: 201 });
        },
      },
    });
    await nameNewFile(named);

    await userEvent.keyboard('{Enter}ab{ArrowDown}');

    await eventually(() => linesOf(stored)).toEqual(['ab']);
  },
);

test('what is typed while a new page changes to the name that the server gave it is in it', async () => {
  const stored = 'Ideas 2.md';
  const document = documentItem(stored);
  const answer = held();
  const { files } = await openFilesWindow({
    documents: ['source.md'],
    documentText: () => '',
    changes: { create: answer.answer },
  });
  await nameNewFile('Ideas.md');
  await userEvent.keyboard('{Enter}a');
  await eventually(pageWithTheCursor).toBe('Ideas.md');
  const typedInto = typeOnceTheTabShows(stored, 'b');

  answer.release(() => {
    files.add(document);
    return Response.json({ document }, { status: 201 });
  });
  await eventually(pageWithTheCursor).toBe(stored);
  await userEvent.keyboard('c');

  await eventually(() => linesOf(stored)).toEqual(['abc']);
  expect(await typedInto).toBe('Ideas.md');
});

test('what is typed while another page opens is not in the page that is left', async () => {
  await openFilesWindow({ documents: ['source.md', 'other.md'] });
  await openPage('source.md');
  await page.getByText(BRAIN_NOTE_TEXT, { exact: true }).click();
  const typedInto = typeOnceTheTabShows('other.md', 'b');

  location.hash = '#/other.md';

  expect(await typedInto).toBe('source.md');
  expect(linesOf('source.md')).toEqual([BRAIN_NOTE_TEXT]);
});

test('what is typed for a text file is in it, also when a new page was started before the server answered', async () => {
  const answer = held();
  await openFilesWindow({
    documents: ['source.md'],
    changes: { create: inTurn(answer.answer) },
  });
  await nameNewFile('ideas.py');

  await userEvent.keyboard('{Enter}ab{ControlOrMeta>}n{/ControlOrMeta}cd');
  await eventually(() => linesOf('untitled.md')).toEqual(['cd']);
  answer.release();

  await eventually(() => linesOf('ideas.py')).toEqual(['ab']);
});

test('what is typed for a text file whose answer was lost is in it once it is opened', async () => {
  await openFilesWindow({
    documents: ['source.md'],
    changes: { create: appliedButUnanswered },
  });
  await nameNewFile('ideas.py');
  await userEvent.keyboard('{Enter}ab');
  await expect.element(page.getByText(NETWORK_ERROR)).toBeVisible();

  await row('ideas.py').click();
  await eventually(() => linesOf('ideas.py')).toEqual(['ab']);
});

test('what is typed after renaming the open page waits when the answer is lost, and is in the page once its new place is known', async () => {
  await openFilesWindow({
    documents: ['source.md', 'notes/draft.md'],
    changes: { rename: appliedButUnanswered },
  });
  await nameOpenPage('Ideas.md');
  await userEvent.keyboard('{Enter}be');
  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  await userEvent.keyboard('fore');

  const provider = window.__activeProvider ?? expect.unreachable('no page is connected');
  emitProviderEvent(provider, 'authenticationFailed', { reason: 'rename-redirect:Ideas.md' });

  await eventually(pageWithTheCursor).toBe('Ideas.md');
  await eventually(() => linesOf('Ideas.md')).toEqual([`before${BRAIN_NOTE_TEXT}`]);
  expect(fileSearch().elements()).toEqual([]);
});

test('what is typed after a rename that could not be sent is in the page under its old name', async () => {
  await openFilesWindow({ documents: ['source.md'], changes: { rename: neverSent } });
  await nameOpenPage('Ideas.md');

  await userEvent.keyboard('{Enter}ab');
  await expect.element(page.getByText(NETWORK_ERROR).first()).toBeVisible();
  await page.getByText(BRAIN_NOTE_TEXT).click();

  await eventually(() => linesOf('source.md')).toEqual([`ab${BRAIN_NOTE_TEXT}`]);
});

const LONG_PAGE = `See [[#Details]]\n\n${'Introduction.\n\n'.repeat(30)}## Details\n\n${'Example.\n\n'.repeat(40)}`;

function region(name: string) {
  return page.getByRole('region', { name, exact: true });
}

function headingBelowTop(name: string): number {
  const pane = region(name);
  const heading = pane.getByRole('heading', { name: 'Details', exact: true });
  return heading.element().getBoundingClientRect().top - pane.element().getBoundingClientRect().top;
}

async function expectSpaceScrollsPastTheHeading(name: string): Promise<void> {
  await expect.element(region(name)).toHaveFocus();
  await eventually(() => Math.abs(headingBelowTop(name))).toBeLessThan(150);
  await userEvent.keyboard('{ }');
  await eventually(() => headingBelowTop(name)).toBeLessThan(-150);
  await expect
    .element(page.getByRole('button', { name: 'Wiki link: Details' }))
    .toBeInTheDocument();
}

test('Space after following a heading and renaming the page scrolls past the heading and keeps the link', async () => {
  await openFilesWindow({ documents: ['source.md'], documentText: () => LONG_PAGE });
  await row('source.md').dblClick();
  await page.getByRole('button', { name: 'Wiki link: Details' }).click();
  await expect.element(region('source.md')).toHaveFocus();
  await eventually(() => Math.abs(headingBelowTop('source.md'))).toBeLessThan(150);

  await nameFromTheAppMenu('source.md', 'Summary');
  await userEvent.keyboard('{Enter}');

  await expectSpaceScrollsPastTheHeading('Summary.md');
});

test.each([
  { cursor: 'was never placed', place: async () => {} },
  {
    cursor: 'was left further up',
    place: async () => {
      await page.getByText('Introduction.').first().click();
      await eventually(pageWithTheCursor).toBe('source.md');
    },
  },
])(
  'a letter after renaming a page scrolled away from a cursor that $cursor changes nothing until one clicks into the text',
  async ({ place }) => {
    await openFilesWindow({ documents: ['source.md'], documentText: () => LONG_PAGE });
    await row('source.md').dblClick();
    const heading = page.getByRole('heading', { name: 'Details', exact: true });
    await expect.element(heading).toBeInTheDocument();
    await place();
    heading.element().scrollIntoView({ block: 'start' });
    await eventually(() => Math.abs(headingBelowTop('source.md'))).toBeLessThan(150);
    const lines = linesOf('source.md');

    await nameFromTheAppMenu('source.md', 'Summary');
    await userEvent.keyboard('{Enter}');
    await eventually(shownAddress).toBe('Summary.md');
    await eventually(() =>
      document.activeElement
        ?.closest('[data-ok-activity-host]')
        ?.getAttribute('data-ok-activity-host'),
    ).toBe('Summary.md');
    await userEvent.keyboard('x');

    expect(linesOf('Summary.md')).toEqual(lines);

    await heading.click();
    await userEvent.keyboard('{End}!');
    await expect.element(page.getByRole('heading', { name: 'Details!' })).toBeVisible();
  },
);

test('clicking back into the text while renaming a page being read keeps the caret for typing', async () => {
  const answer = held();
  await openFilesWindow({
    documents: ['source.md'],
    documentText: () => 'See [[#Details]]\n\n## Details\n\nAt noon.',
    changes: { rename: answer.answer },
  });
  await row('source.md').dblClick();
  await page.getByRole('button', { name: 'Wiki link: Details' }).click();
  await expect.element(page.getByRole('region', { name: 'source.md', exact: true })).toHaveFocus();
  await row('source.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await nameField('source.md').fill('Summary');
  await userEvent.keyboard('{Enter}');
  await page.getByText('At noon.').click();
  await userEvent.keyboard('{End} First');
  answer.release();
  await eventually(pageWithTheCursor).toBe('Summary.md');
  await userEvent.keyboard(' second');
  await eventually(() => linesOf('Summary.md')).toContain('At noon. First second');
});

test('following a heading while the rename is on its way keeps Space scrolling and the link', async () => {
  const answer = held();
  await openFilesWindow({
    documents: ['source.md'],
    documentText: () => LONG_PAGE,
    changes: { rename: answer.answer },
  });
  await row('source.md').dblClick();
  await page.getByText('Introduction.').first().click();
  await eventually(pageWithTheCursor).toBe('source.md');
  await row('source.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await nameField('source.md').fill('Summary');
  await userEvent.keyboard('{Enter}');
  await page.getByRole('button', { name: 'Wiki link: Details' }).click();
  await expect.element(region('source.md')).toHaveFocus();
  await eventually(() => Math.abs(headingBelowTop('source.md'))).toBeLessThan(150);
  answer.release();

  await expectSpaceScrollsPastTheHeading('Summary.md');
});

test.each([
  { from: 'source.py', reads: '.cm-scroller', by: 'the app menu', name: nameFromTheAppMenu },
  { from: 'source.md', reads: '.editor-doc-scroll', by: 'the app menu', name: nameFromTheAppMenu },
  { from: 'source.py', reads: '.cm-scroller', by: 'its tab', name: nameInTheTabMenu },
])(
  'Space scrolls the text file that $from becomes by $by while it is being read',
  async ({ from, reads, name }) => {
    const text = Array.from({ length: 200 }, (_, line) => `line ${line}`).join('\n\n');
    await openFilesWindow({ documents: ['other.md', from], documentText: () => text });
    await row(from).dblClick();
    await eventually(shownAddress).toBe(from);
    await row('other.md').dblClick();
    await eventually(shownAddress).toBe('other.md');
    await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
    await page.getByTestId(`command-palette-nav-file-${from}`).click();
    await eventually(() => document.activeElement?.matches(reads)).toBe(true);

    await name(from, 'ideas.py');
    await userEvent.keyboard('{Enter}');

    const scroller = () =>
      document.querySelector(
        '[data-ok-activity-host="ideas.py"] [data-text-doc-editor] .cm-scroller',
      );
    await eventually(() => scroller()?.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(scroller());
    await userEvent.keyboard('{ }');
    await eventually(() => scroller()?.scrollTop).toBeGreaterThan(100);
  },
);
