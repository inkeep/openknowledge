import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { servedDocuments } from '@/cloud-web/desktop-window/brain-document-socket.test-helper';
import { undoOrRedoFileOp } from '@/lib/content-trash';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { emitFileTreeMenuActionDelete } from '@/lib/file-tree-menu-action-events';
import { deepActiveElement } from '@/lib/focus-return';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { SAVING_SLOW_AFTER_MS } from '@/lib/sync-status';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import type { BrainFilesStandIn } from '@/test-utils/brain-files-stand-in.test-helper';
import { browserPoint } from '@/test-utils/chromium-touch.test-helper';
import { assetItem, documentItem, folderItem } from '@/test-utils/file-items.test-helper';
import {
  advanceTime,
  clickAndFlush,
  framesPassed,
  makeTimeSkippable,
  useControlledTime,
} from '../../tests/foundation/controlled-time.test-helper';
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
  nameField,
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
  anotherPersonTrashes,
  eventually,
  HIGHLIGHTED_NAME_COLOR,
  markHighlightedNames,
  nameColor,
} from './file-tree-window.test-helper';
import { openPaneWindow, textBeforeTheCaret } from './pane-window.test-helper';

const NO_NEW_PAGES = 'You cannot add pages to this brain.';
const KEPT_ON_DEVICE =
  'Its text is kept on this device as you type, and offered as a recovery copy if you close the window or leave the brain.';
const undoChord = '{ControlOrMeta>}z{/ControlOrMeta}';

const documents = ['source.md', 'notes/draft.md'];

function treeScroller(): Promise<HTMLElement> {
  return inTree('[data-file-tree-virtualized-scroll]');
}

const STICKY_NOTES = '[data-file-tree-sticky-row="true"][data-file-tree-sticky-path="notes/"]';

async function clickStickyNotesHeader(): Promise<void> {
  const root = await inTree('[data-file-tree-virtualized-root]');
  await expect.poll(() => root.hasAttribute('data-is-scrolling')).toBe(false);
  await userEvent.click(await inTree(STICKY_NOTES));
}

function nextRenderingUpdate(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

function creatingIdeas() {
  return page.getByRole('button', { name: 'Creating Ideas', exact: true });
}

function toolbar(item: 'New file' | 'New folder') {
  return page.getByRole('button', { name: item, exact: true });
}

function editorsOf(documentPath: string): (string | null)[] {
  return Array.from(
    document.querySelectorAll(`[data-ok-activity-host="${documentPath}"] .ProseMirror`),
    (editor) => editor.textContent,
  );
}

const outOfStorage: ChangeAnswer = () => {
  const envelope = publicApiErrorEnvelope('INSUFFICIENT_STORAGE', 'Out of storage', undefined, {
    type: 'urn:openknowledge:error:storage-limit-reached',
    committed: false,
  });
  return new Response(envelope.body, envelope);
};

const nameUsed: ChangeAnswer = () =>
  publicApiError(409, 'DOCUMENT_ALREADY_EXISTS', 'File already exists.');

function takenNotice() {
  return page
    .getByRole('region', { name: 'Notifications', exact: true })
    .getByText(/already exists/)
    .first();
}

async function nameFieldReady(name: string): Promise<void> {
  await expect.element(nameField(name)).toBeVisible();
  await eventually(deepActiveElement).toBe(nameField(name).element());
}

async function typeInSourcePage(): Promise<void> {
  await row('source.md').dblClick();
  await page.getByText(BRAIN_NOTE_TEXT).click({ position: { x: 40, y: 5 } });
  await eventually(focusedEditorPage).toBe('source.md');
  await userEvent.keyboard('1');
  await expect.poll(() => editorsOf('source.md').join()).toContain('1');
}

async function nameNewFile(folder: string, name: string): Promise<void> {
  await chooseFromRowMenu(folder, 'New file');
  await nameField('Untitled.md').fill(name);
  await userEvent.keyboard('{Enter}');
}

async function chooseFromHeadingMenu(item: 'New file' | 'New folder'): Promise<void> {
  const heading = document.querySelector('[data-sidebar-root-context]');
  if (heading === null) throw new Error('Files has no heading');
  await userEvent.click(heading, { button: 'right' });
  await menuItem(item).click();
}

test.for([
  {
    menu: 'a folder',
    choose: (item: 'New file' | 'New folder') => chooseFromRowMenu('notes', item),
    folder: 'notes/',
  },
  { menu: 'the Files heading', choose: chooseFromHeadingMenu, folder: '' },
])(
  'a name typed right after leaving a page for the menu of $menu goes into the name field, also while files arrive',
  async ({ choose, folder }) => {
    const { files, paths } = await openFilesWindow({ documents });
    const anyNameField = page.getByRole('textbox', { name: /^Rename / });

    for (const [item, name, extension] of [
      ['New file', 'Alpha', '.md'],
      ['New folder', 'Beta', ''],
    ] as const) {
      await row('source.md').click();
      await page.getByText(BRAIN_NOTE_TEXT, { exact: true }).click();
      await eventually(focusedEditorPage).toBe('source.md');

      await choose(item);
      await expect.poll(() => treeRoot()?.activeElement?.matches('input')).toBe(true);
      await userEvent.keyboard(name.slice(0, 2));
      files.add(documentItem(`${folder}aaa ${name}/child.md`));
      emitDocumentsChanged(['files']);
      await expect.element(row(`aaa ${name}`)).toBeVisible();
      await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
      await nextRenderingUpdate();
      await expect.element(anyNameField).toHaveValue(`${name.slice(0, 2)}${extension}`);
      await userEvent.keyboard(`${name.slice(2)}{Enter}`);

      await expect.element(anyNameField).not.toBeInTheDocument();
      await expect.element(row(`${name}${extension}`)).toBeVisible();
      await expect.poll(paths).toContain(`${folder}${name}${extension}`);
      await expect.poll(shownAddress).toBe(`${folder}${name}${extension === '' ? '/' : extension}`);
    }
  },
);

const CABINET = {
  documents: ['source.md'],
  items: [
    assetItem('Cabinet/Tile.png'),
    assetItem('Cabinet/Latin.md'),
    documentItem('Cabinet/Note.md', { size: DOCUMENT_OPEN_BYTE_LIMIT + 1 }),
  ],
};
const newFileDialog = () => page.getByRole('dialog', { name: 'New file' });

async function selectInCabinet(name: string): Promise<void> {
  await row(name).click();
  await expect.element(row(name)).toHaveAttribute('aria-selected', 'true');
  await expect.poll(shownAddress).toContain(`Cabinet/${name}`);
}

test.each([
  ['create', 'Prints'],
  ['duplicate', 'Drawings copy'],
  ['rename', 'Sketches'],
])('%s opens the confirmed folder before the next listing arrives', async (action, name) => {
  const { holdListings, listingsAsked } = await openFilesWindow({
    documents,
    items: [folderItem('Drawings')],
  });
  await row('Drawings').click();
  await expect.element(page.getByText('This folder is empty.')).toBeVisible();
  if (action === 'create') {
    await row('source.md').click();
    await expect.element(page.getByText(BRAIN_NOTE_TEXT)).toBeVisible();
  }
  const before = listingsAsked();
  const release = holdListings();

  if (action === 'create') {
    await toolbar('New folder').click();
    await nameField('New Folder').fill(name);
    await userEvent.keyboard('{Enter}');
  } else if (action === 'duplicate') {
    await userEvent.keyboard('{ControlOrMeta>}d{/ControlOrMeta}');
  } else {
    await renameInline('Drawings', name);
  }

  await eventually(shownAddress).toBe(`${name}/`);
  await eventually(listingsAsked).toBeGreaterThan(before);
  await expect.element(page.getByRole('heading', { name, exact: true })).toBeVisible();
  await expect.element(page.getByText('This folder is empty.')).toBeVisible();
  await eventually(deepActiveElement).toBe(row(name).element());
  release();
});

test('a new item from the toolbar or the palette lands beside the selected file, also one no editor opens, or in the folder that is open', async () => {
  const { paths } = await openFilesWindow(CABINET);
  await row('Cabinet').click();

  await selectInCabinet('Tile.png');
  await toolbar('New folder').click();
  await nameField('New Folder').fill('Plans');
  await userEvent.keyboard('{Enter}');
  await expect.poll(shownAddress).toBe('Cabinet/Plans/');
  await toolbar('New file').click();
  await nameField('Untitled.md').fill('first');
  await userEvent.keyboard('{Enter}');
  await expect.poll(shownAddress).toBe('Cabinet/Plans/first.md');

  await selectInCabinet('Latin.md');
  const storedFile = page.getByRole('region', { name: 'Latin.md', exact: true });
  await expect.element(storedFile.getByRole('button', { name: 'Open file' })).toBeVisible();
  expect(editorsOf('Cabinet/Latin.md')).toEqual([]);
  await page
    .getByRole('banner')
    .getByRole('button', { name: /^Search(\s|$)/ })
    .click();
  await page
    .getByRole('option', { name: /^New file/ })
    .first()
    .click();
  await expect.element(newFileDialog().getByText('Create in Cabinet')).toBeVisible();
  await newFileDialog().getByLabelText('File name').fill('memo');
  await userEvent.keyboard('{Enter}');
  await expect.element(newFileDialog()).not.toBeInTheDocument();
  await expect.poll(shownAddress).toBe('Cabinet/memo.md');
  await expect.element(row('memo.md')).toBeVisible();

  await selectInCabinet('Note.md');
  await expect.element(page.getByTestId('read-only-edit-limit-note')).toBeVisible();
  await toolbar('New file').click();
  await nameField('Untitled.md').fill('second');
  await userEvent.keyboard('{Enter}');
  await expect.poll(shownAddress).toBe('Cabinet/second.md');

  await expect
    .poll(paths)
    .toEqual([
      'source.md',
      'Cabinet',
      'Cabinet/Tile.png',
      'Cabinet/Latin.md',
      'Cabinet/Note.md',
      'Cabinet/Plans',
      'Cabinet/Plans/first.md',
      'Cabinet/memo.md',
      'Cabinet/second.md',
    ]);
});

test('the New file shortcut opens an untitled page beside the selected file, numbered past the names in the folder, and asks nothing', async () => {
  const { paths } = await openFilesWindow(CABINET);
  await row('Cabinet').click();

  for (const made of ['untitled.md', 'untitled-2.md']) {
    await selectInCabinet('Note.md');
    await userEvent.keyboard('{ControlOrMeta>}n{/ControlOrMeta}');
    await expect.poll(shownAddress).toBe(`Cabinet/${made}`);
    await eventually(focusedEditorPage).toBe(`Cabinet/${made}`);
    await expect.element(row(made)).toBeVisible();
    await expect.poll(paths).toContain(`Cabinet/${made}`);
    expect(newFileDialog().elements()).toHaveLength(0);
  }
});

test('a new name given up leaves no row, no file and nothing to undo', async () => {
  const { sent, paths } = await openFilesWindow({ documents, trashRetentionDays: 30 });
  const before = paths();

  await chooseFromRowMenu('notes', 'New file');
  await expect.element(nameField('Untitled.md')).toBeVisible();
  for (const composing of [{ isComposing: true }, { keyCode: 229 }])
    nameField('Untitled.md')
      .element()
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true, ...composing }),
      );
  await userEvent.keyboard('dr');
  emitLocalMenuAction('new-doc');
  await expect.element(nameField('Untitled.md')).toHaveValue('dr.md');
  expect(page.getByRole('textbox', { name: /^Rename / }).elements()).toHaveLength(1);
  await userEvent.keyboard('{Escape}');
  await expect.element(row('Untitled.md')).not.toBeInTheDocument();

  await chooseFromRowMenu('notes', 'New file');
  await expect.element(nameField('Untitled.md')).toBeVisible();
  await row('source.md').click();
  await expect.element(row('Untitled.md')).not.toBeInTheDocument();

  await toolbar('New file').click();
  await expect.element(nameField('Untitled.md')).toBeVisible();
  await toolbar('New folder').click();
  await expect.element(nameField('New Folder')).toBeVisible();
  await expect.element(row('Untitled.md')).not.toBeInTheDocument();
  await userEvent.keyboard('{Escape}');
  await expect.element(row('New Folder')).not.toBeInTheDocument();
  expect(tab('New Folder/').elements()).toHaveLength(0);
  expect(tab('Untitled.md').elements()).toHaveLength(0);

  await row('source.md').click();
  await userEvent.keyboard(undoChord);
  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
  await nameNewFile('notes', 'Ideas');
  await expect.poll(paths).toEqual([...before, 'notes/Ideas.md']);
  expect(sent.map(({ change, path }) => [change, path])).toEqual([['create', 'notes/Ideas.md']]);
});

test.each([
  { by: 'a click', startNaming: () => chooseFromRowMenu('notes', 'New file') },
  {
    by: 'the keyboard',
    startNaming: async () => {
      await userEvent.keyboard('{ControlOrMeta>}n{/ControlOrMeta}');
      emitLocalMenuAction('new-doc');
    },
  },
  {
    by: 'the app menu while nothing had the keyboard',
    startNaming: async () => {
      deepActiveElement()?.blur();
      emitLocalMenuAction('new-doc');
    },
  },
])(
  'after Escape on a new file name started by $by, the next letter goes to the cursor in the page',
  async ({ startNaming }) => {
    const { sent } = await openFilesWindow({ documents });
    await typeInSourcePage();

    await startNaming();
    await nameFieldReady('Untitled.md');
    await userEvent.keyboard('{Escape}');

    await expect.element(row('Untitled.md')).not.toBeInTheDocument();
    await expect.poll(textBeforeTheCaret).toMatch(/1$/);
    await userEvent.keyboard('2');
    await expect.poll(() => editorsOf('source.md').join()).toContain('12');
    expect(sent).toEqual([]);
  },
);

test('Escape on the name of a new folder the server refused leads back to where it was started', async () => {
  const { sentPaths } = await openFilesWindow({
    documents,
    changes: { 'create folder': nameUsed },
  });
  await typeInSourcePage();
  const sourceTab = page.getByRole('button', { name: /^source(?:\.md)?$/ }).element();
  if (!(sourceTab instanceof HTMLElement)) throw new Error('The tab of source.md is missing');
  sourceTab.focus();

  emitLocalMenuAction('new-folder');
  await nameFieldReady('New Folder');
  await nameField('New Folder').fill('Plans');
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => sentPaths('create folder')).toEqual(['Plans']);
  await nameFieldReady('Plans');
  await userEvent.keyboard('{Escape}');

  await expect.element(row('Plans')).not.toBeInTheDocument();
  await expect.poll(deepActiveElement).toBe(sourceTab);
});

async function clickIntoSourcePage(): Promise<void> {
  await page
    .elementLocator(document.querySelector('[data-ok-activity-host="source.md"]') ?? document.body)
    .click();
}

test.each([
  {
    earlier: 'File > Rename left with a click',
    before: async () => {
      emitLocalMenuAction('rename');
      await nameFieldReady('source.md');
      await clickIntoSourcePage();
      await expect.element(nameField('source.md')).not.toBeInTheDocument();
    },
  },
  {
    earlier: 'File > Rename chosen twice, then left',
    before: async () => {
      emitLocalMenuAction('rename');
      await nameFieldReady('source.md');
      emitLocalMenuAction('rename');
      await clickIntoSourcePage();
      await expect.element(nameField('source.md')).not.toBeInTheDocument();
    },
  },
  {
    earlier: 'a new file with a used name, then left',
    before: async () => {
      emitLocalMenuAction('new-doc');
      await nameFieldReady('Untitled.md');
      await nameField('Untitled.md').fill('source.md');
      await userEvent.keyboard('{Enter}');
      await expect.element(page.getByText(/already exists/)).toBeVisible();
      await nameFieldReady('Untitled.md');
      await clickIntoSourcePage();
      await expect.element(nameField('Untitled.md')).not.toBeInTheDocument();
    },
  },
  {
    earlier: 'File > Rename while Files was hidden',
    before: async () => {
      await page.getByRole('button', { name: /^Hide Files \(/ }).click();
      await expect.element(page.getByRole('button', { name: /^Show Files \(/ })).toBeVisible();
      emitLocalMenuAction('rename');
      await nameFieldReady('source.md');
    },
  },
  {
    earlier: 'Escape on a new file in a narrow window',
    before: async () => {
      await page.viewport(390, 800);
      await page.getByRole('button', { name: /^Show Files \(/ }).click();
      await chooseFromRowMenu('notes', 'New file');
      await nameFieldReady('Untitled.md');
      await userEvent.keyboard('{Escape}');
      await expect.element(row('Untitled.md')).not.toBeInTheDocument();
      await nextRenderingUpdate();
      await expect
        .element(page.getByRole('button', { name: 'Back to editor', exact: true }))
        .toBeVisible();
    },
  },
])(
  "Escape on a rename from a row's menu stays in the file list after $earlier",
  async ({ before }) => {
    await openFilesWindow({ documents });
    await typeInSourcePage();
    await before();

    await chooseFromRowMenu('notes', 'Rename');
    await nameFieldReady('notes');
    await userEvent.keyboard('{Escape}');
    await expect.element(nameField('notes')).not.toBeInTheDocument();

    await nextRenderingUpdate();
    expect(deepActiveElement()).toBe(row('notes').element());
  },
);

test('each new item is created once under the name typed, with .md added where the name has no file type', async () => {
  const { paths, sent } = await openFilesWindow({ documents: ['source.md'] });

  for (const { suggested, typed, made } of [
    { suggested: 'Untitled.md', typed: 'Untitled.md', made: 'Untitled.md' },
    { suggested: 'Untitled 2.md', typed: 'Untitled 2.md ', made: 'Untitled 2.md' },
    { suggested: 'Untitled 3.md', typed: 'test.py', made: 'test.py' },
    { suggested: 'Untitled 3.md', typed: 'v2.final', made: 'v2.final.md' },
  ]) {
    await toolbar('New file').click();
    await nameField(suggested).fill(typed);
    await userEvent.keyboard('{Enter}');
    await expect.poll(shownAddress).toBe(made);
    await expect.poll(paths).toContain(made);
  }
  await toolbar('New file').click();
  await nameField('Untitled 3.md').fill('Clicked away');
  await row('source.md').click();
  await expect.element(row('Clicked away.md')).toBeVisible();
  await expect.element(nameField('Clicked away.md')).not.toBeInTheDocument();
  await expect.poll(paths).toContain('Clicked away.md');
  await toolbar('New folder').click();
  await nameField('New Folder').fill('Plans');
  await row('source.md').click();
  await expect.element(row('Plans')).toBeVisible();

  await expect
    .poll(paths)
    .toEqual([
      'source.md',
      'Untitled.md',
      'Untitled 2.md',
      'test.py',
      'v2.final.md',
      'Clicked away.md',
      'Plans',
    ]);
  expect(sent).toHaveLength(6);
});

test('Undo takes new items of any type back one by one, and Redo brings the last one back', async () => {
  const { paths } = await openFilesWindow({ documents: ['source.md'], trashRetentionDays: 30 });
  await toolbar('New file').click();
  await nameField('Untitled.md').fill('test.py');
  await userEvent.keyboard('{Enter}');
  await expect.poll(shownAddress).toBe('test.py');
  await toolbar('New folder').click();
  await nameField('New Folder').fill('Plans');
  await userEvent.keyboard('{Enter}');
  await expect.poll(shownAddress).toBe('Plans/');
  await expect.poll(paths).toEqual(['source.md', 'test.py', 'Plans']);
  await row('source.md').click();

  await userEvent.keyboard(undoChord);
  await expect.element(page.getByText('Undid creation of Plans/')).toBeVisible();
  await expect.element(row('Plans')).not.toBeInTheDocument();
  expect(paths()).toEqual(['source.md', 'test.py']);
  await userEvent.keyboard(undoChord);
  await expect.element(page.getByText('Undid creation of test.py')).toBeVisible();
  await expect.element(row('test.py')).not.toBeInTheDocument();
  expect(paths()).toEqual(['source.md']);

  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');
  await expect.element(page.getByText('Redid creation of test.py')).toBeVisible();
  await expect.element(row('test.py')).toBeVisible();
  expect(paths()).toEqual(['source.md', 'test.py']);
});

async function writeNewPage(name: string, text: string): Promise<void> {
  await toolbar('New file').click();
  await nameField('Untitled.md').fill(name);
  await userEvent.keyboard('{Enter}');
  await eventually(focusedEditorPage).toBe(`${name}.md`);
  await userEvent.keyboard(text);
  await expect.element(page.getByText(text, { exact: true })).toBeVisible();
}

test('Undo asks before it takes back a new page whose words are still on their way to the server', async () => {
  const { paths } = await openFilesWindow({
    documents: ['source.md'],
    trashRetentionDays: 30,
    served: { ...servedDocuments(), receivesTyping: false },
  });
  await writeNewPage('Voyage', 'Two weeks by train.');
  await row('source.md').click();

  await userEvent.keyboard(undoChord);

  await answerTrashQuestion('Voyage.md', 'Cancel');
  expect(paths()).toEqual(['source.md', 'Voyage.md']);
});

function answerAsOfTheFirstRequest(endpoint: string) {
  const asked = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  onTestFinished(() => answered.resolve());
  return {
    asked: asked.promise,
    release: () => answered.resolve(),
    answerRequest: (url: URL, init: RequestInit, files: BrainFilesStandIn) => {
      if (!url.pathname.endsWith(endpoint)) return undefined;
      const answer = files.answer(url, init) ?? expect.unreachable(`${url}`);
      asked.resolve();
      return answered.promise.then(() => answer);
    },
  };
}

test.each([
  { words: 'on their way', receivesTyping: false },
  { words: 'already on the server', receivesTyping: true },
])(
  'Undo asks before it takes back a new page that somebody types in while the page is read, with the words $words',
  async ({ receivesTyping }) => {
    const text = 'Two weeks by train.';
    const served = { ...servedDocuments(), receivesTyping };
    const reading = answerAsOfTheFirstRequest('/documents/content');
    const { files } = await openPaneWindow({
      documents: ['source.md'],
      trashRetentionDays: 30,
      served,
      answerRequest: reading.answerRequest,
    });
    await toolbar('New file').click();
    await nameField('Untitled.md').fill('Voyage');
    await userEvent.keyboard('{Enter}');
    await eventually(focusedEditorPage).toBe('Voyage.md');
    void undoOrRedoFileOp('undo');
    await reading.asked;
    await userEvent.keyboard(text);
    await expect.element(page.getByText(text, { exact: true })).toBeVisible();
    const onTheServer = () =>
      served.documents
        .get(files.idAt('Voyage.md') ?? '')
        ?.getXmlFragment('default')
        .toString();
    if (receivesTyping) await eventually(onTheServer).toContain(text);

    reading.release();

    await answerTrashQuestion('Voyage.md', 'Cancel');
    expect(files.listed()).toHaveLength(2);
  },
);

test.each(['open', 'closed'])(
  'Undo asks before it takes back a new %s folder that Files shows a page in, whatever the server answered before',
  async (folder) => {
    const reading = answerAsOfTheFirstRequest('/folders/lookup');
    const { files } = await openPaneWindow({
      documents: ['source.md'],
      trashRetentionDays: 30,
      answerRequest: reading.answerRequest,
    });
    await toolbar('New folder').click();
    await nameField('New Folder').fill('Plans');
    await userEvent.keyboard('{Enter}');
    await eventually(() => files.idAt('Plans')).toBeDefined();
    void undoOrRedoFileOp('undo');
    await reading.asked;
    files.add(documentItem('Plans/Route.md'));
    await addFromOutside(files, 'marker.md');
    if (folder === 'open') {
      await row('Plans').click();
      await expect.element(row('Route.md')).toBeVisible();
    }

    reading.release();

    await answerTrashQuestion('Plans/', 'Cancel');
    expect(files.listed()).toHaveLength(4);
  },
);

test('Undo takes back a new folder without a question once it has taken back the only page in it', async () => {
  const { files } = await openPaneWindow({ documents: ['source.md'], trashRetentionDays: 30 });
  await toolbar('New folder').click();
  await nameField('New Folder').fill('Plans');
  await userEvent.keyboard('{Enter}');
  await eventually(() => files.idAt('Plans')).toBeDefined();
  await chooseFromRowMenu('Plans', 'New file');
  await nameField('Untitled.md').fill('Route');
  await userEvent.keyboard('{Enter}');
  await expect.element(row('Route.md')).toBeVisible();
  await eventually(() => files.idAt('Plans/Route.md')).toBeDefined();
  emitDocumentsChanged(['files'], { dirs: ['Plans'] });
  await undoOrRedoFileOp('undo');
  await expect.element(row('Route.md')).not.toBeInTheDocument();

  void undoOrRedoFileOp('undo');

  const question = trashQuestion('Plans/');
  await eventually(() => question.query() !== null || files.idAt('Plans') === undefined).toBe(true);
  expect(question.query()).toBeNull();
});

test('Undo asks before it takes back a new page that holds text, and Cancel leaves the page and the Undo', async () => {
  const { paths, sentPaths } = await openFilesWindow({
    documents: ['source.md'],
    trashRetentionDays: 30,
  });
  await writeNewPage('Voyage', 'Two weeks by train.');
  await row('source.md').click();

  await userEvent.keyboard(undoChord);
  await answerTrashQuestion('Voyage.md', 'Cancel');
  expect(paths()).toEqual(['source.md', 'Voyage.md']);
  await row('source.md').click();
  await userEvent.keyboard(undoChord);
  await answerTrashQuestion('Voyage.md');

  await expect.element(page.getByText('Undid creation of Voyage.md')).toBeVisible();
  expect(paths()).toEqual(['source.md']);
  expect(sentPaths('delete')).toEqual(['Voyage.md']);
});

test('Undo asks before it takes back a new folder that somebody has put a page into', async () => {
  const { files, paths } = await openFilesWindow({
    documents: ['source.md'],
    trashRetentionDays: 30,
  });
  await toolbar('New folder').click();
  await nameField('New Folder').fill('Plans');
  await userEvent.keyboard('{Enter}');
  await expect.poll(paths).toEqual(['source.md', 'Plans']);
  files.add(documentItem('Plans/Route.md'));
  await row('source.md').click();

  await userEvent.keyboard(undoChord);

  await answerTrashQuestion('Plans/', 'Cancel');
  expect(paths()).toEqual(['source.md', 'Plans', 'Plans/Route.md']);
});

test('Undo asks for a page that Files does not list, also when Files lists nothing', async () => {
  const { files, paths } = await openFilesWindow({
    documents: ['source.md'],
    trashRetentionDays: 30,
  });
  await writeNewPage('.voyage', 'Two weeks by train.');
  await expect.poll(paths).toEqual(['source.md', '.voyage.md']);
  files.answer(new URL(`/v1/brains/local/documents/${files.idAt('source.md')}`, location.origin), {
    method: 'DELETE',
  });
  emitDocumentsChanged(['files']);
  await expect.element(page.getByText('No files yet.', { exact: true })).toBeVisible();

  const undone = undoOrRedoFileOp('undo');

  await answerTrashQuestion('.voyage.md');
  await undone;
  expect(paths()).toEqual([]);
});

test('Undo touches nothing when the page gets another name while the question is open', async () => {
  const { files, paths, sentPaths } = await openFilesWindow({
    documents: ['source.md'],
    trashRetentionDays: 30,
  });
  await writeNewPage('Voyage', 'Two weeks by train.');
  await row('source.md').click();
  await userEvent.keyboard(undoChord);
  await expect.element(trashQuestion('Voyage.md')).toBeVisible();
  await renameFromOutside(files, 'document', 'Voyage.md', 'Trip.md');

  await answerTrashQuestion('Voyage.md');

  await expect
    .element(
      page.getByText(
        "Couldn't undo the change to Voyage.md: This page is no longer at this path.",
        { exact: true },
      ),
    )
    .toBeVisible();
  expect(paths()).toEqual(['source.md', 'Trip.md']);
  expect(sentPaths('delete')).toEqual([]);
});

test('Undo touches nothing when the folder gets another name while the question is open', async () => {
  const { files, paths, sentPaths } = await openFilesWindow({
    documents: ['source.md'],
    trashRetentionDays: 30,
  });
  await toolbar('New folder').click();
  await nameField('New Folder').fill('Plans');
  await userEvent.keyboard('{Enter}');
  await expect.poll(paths).toEqual(['source.md', 'Plans']);
  files.add(documentItem('Plans/Route.md'));
  await row('source.md').click();
  await userEvent.keyboard(undoChord);
  await expect.element(trashQuestion('Plans/')).toBeVisible();
  await renameFromOutside(files, 'folder', 'Plans', 'Trips');

  await answerTrashQuestion('Plans/');

  await expect
    .element(
      page.getByText("Couldn't undo the change to Plans/: The folder is missing.", { exact: true }),
    )
    .toBeVisible();
  expect(paths()).toEqual(['source.md', 'Trips', 'Trips/Route.md']);
  expect(sentPaths('delete')).toEqual([]);
});

test('a Delete asked for while the Undo question is open takes its place, and the next Undo asks again', async () => {
  const { paths } = await openFilesWindow({ documents: ['source.md'], trashRetentionDays: 30 });
  await writeNewPage('Voyage', 'Two weeks by train.');
  await row('source.md').click();
  await userEvent.keyboard(undoChord);
  await expect.element(trashQuestion('Voyage.md')).toBeVisible();

  emitFileTreeMenuActionDelete({ kind: 'doc', target: 'source.md', documentPath: 'source.md' });
  await answerTrashQuestion('source.md', 'Cancel');
  await row('source.md').click();
  await userEvent.keyboard(undoChord);

  await answerTrashQuestion('Voyage.md', 'Cancel');
  expect(paths()).toEqual(['source.md', 'Voyage.md']);
});

test('the Undo question never takes the place of an open Delete, and the next Undo asks', async () => {
  const reading = Promise.withResolvers<void>();
  const { files } = await openPaneWindow({
    documents: ['source.md', 'other.md'],
    trashRetentionDays: 30,
    answerRequest: (url, init, files) =>
      url.pathname.endsWith('/documents/content')
        ? reading.promise.then(() => files.answer(url, init) ?? expect.unreachable(`${url}`))
        : undefined,
  });
  onTestFinished(() => reading.resolve());
  await chooseFromRowMenu('source.md', 'Duplicate');
  await expect.element(row('source copy.md')).toBeVisible();
  let undone = false;
  void undoOrRedoFileOp('undo').then(() => {
    undone = true;
  });
  emitFileTreeMenuActionDelete({ kind: 'doc', target: 'other.md', documentPath: 'other.md' });
  await expect.element(trashQuestion('other.md')).toBeVisible();

  reading.resolve();

  await expect.poll(() => undone).toBe(true);
  await answerTrashQuestion('other.md', 'Cancel');
  void undoOrRedoFileOp('undo');
  await answerTrashQuestion('source copy.md', 'Cancel');
  expect(files.listed()).toHaveLength(3);
});

test('Redo pressed while Undo still moves the copy to the Trash brings the copy back', async () => {
  const slow = Promise.withResolvers<void>();
  onTestFinished(() => slow.resolve());
  let hasAnswered = false;
  const { files } = await openPaneWindow({
    documents: ['source.md'],
    trashRetentionDays: 30,
    answerRequest: (url, init, files) =>
      hasAnswered && (init.method === 'DELETE' || url.pathname.endsWith('/documents/content'))
        ? slow.promise.then(() => files.answer(url, init) ?? expect.unreachable(`${url}`))
        : undefined,
  });
  await chooseFromRowMenu('source.md', 'Duplicate');
  await expect.element(row('source copy.md')).toBeVisible();
  const copy = files.idAt('source copy.md');
  const undone = undoOrRedoFileOp('undo');
  await expect.element(trashQuestion('source copy.md')).toBeVisible();
  hasAnswered = true;
  await answerTrashQuestion('source copy.md');

  const redone = undoOrRedoFileOp('redo');
  slow.resolve();
  await undone;
  await redone;

  expect(copy).toBeDefined();
  expect(files.idAt('source copy.md')).toBe(copy);
});

test('Redo asks before it moves a page to the Trash again that Undo has brought back', async () => {
  const { paths, sentPaths } = await openFilesWindow({
    documents: ['source.md', 'other.md'],
    trashRetentionDays: 30,
  });
  await chooseFromRowMenu('other.md', 'Move to Trash');
  await answerTrashQuestion('other.md');
  await expect.poll(paths).toEqual(['source.md']);
  await row('source.md').click();
  await userEvent.keyboard(undoChord);
  await expect.element(row('other.md')).toBeVisible();

  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');

  await answerTrashQuestion('other.md', 'Cancel');
  expect(paths()).toEqual(['source.md', 'other.md']);
  expect(sentPaths('delete')).toEqual(['other.md']);
});

test('a new page opens empty in the editor before the server answers, its keyed create then confirms it, and each page keeps its own text', async () => {
  makeTimeSkippable();
  const creating = held();
  const { sent, paths } = await openFilesWindow({
    documents,
    changes: { create: creating.answer },
  });
  await row('source.md').click();
  await expect.poll(() => editorsOf('source.md')).toEqual([BRAIN_NOTE_TEXT]);
  await row('notes').click();
  await row('draft.md').click();
  await expect.poll(() => editorsOf('notes/draft.md')).toEqual([BRAIN_NOTE_TEXT]);

  await chooseFromRowMenu('notes', 'New file');
  await expect.element(nameField('Untitled.md')).toBeVisible();
  expect(sent).toEqual([]);
  await nameField('Untitled.md').fill('Ideas');
  await userEvent.keyboard('{Enter}');

  await eventually(focusedEditorPage).toBe('notes/Ideas.md');
  expect(shownAddress()).toBe('notes/Ideas.md');
  expect(editorsOf('notes/Ideas.md')).toEqual(['']);
  expect(
    Array.from(document.querySelectorAll('[data-testid="editor-scroll-container"]')).filter(
      (pane) => pane.checkVisibility(),
    ),
  ).toHaveLength(1);
  expect(nameField('Ideas.md').elements()).toHaveLength(0);
  await expect.element(tab('notes/Ideas.md')).toBeVisible();
  await expect.element(row('Ideas.md')).toBeVisible();
  await expect
    .poll(async () => {
      await advanceTime(SAVING_SLOW_AFTER_MS);
      return creatingIdeas().query();
    })
    .toBeVisible();
  await userEvent.keyboard('Written while the create is out');
  await expect.poll(() => editorsOf('notes/Ideas.md')).toEqual(['Written while the create is out']);

  await tab('Close notes/Ideas.md').click();
  await expect.element(tab('notes/Ideas.md')).not.toBeInTheDocument();
  await row('Ideas.md').click();
  await expect
    .element(page.getByText('Written while the create is out', { exact: true }))
    .toBeVisible();

  creating.release();

  await expect.element(creatingIdeas()).not.toBeInTheDocument();
  await expect.element(row('Ideas.md')).toBeVisible();
  expect(shownAddress()).toBe('notes/Ideas.md');
  expect(editorsOf('notes/Ideas.md')).toEqual(['Written while the create is out']);
  expect(sent).toEqual([{ change: 'create', path: 'notes/Ideas.md', key: expect.any(String) }]);
  expect(paths()).toContain('notes/Ideas.md');

  for (const [name, path, text] of [
    ['source.md', 'source.md', BRAIN_NOTE_TEXT],
    ['Ideas.md', 'notes/Ideas.md', 'Written while the create is out'],
    ['draft.md', 'notes/draft.md', BRAIN_NOTE_TEXT],
  ] as const) {
    await row(name).click();
    await expect.poll(shownAddress).toBe(path);
    await expect.poll(() => editorsOf(path)).toEqual([text]);
  }
});

test.each([
  { view: 'page', name: 'Page content' },
  { view: 'Markdown', name: 'Markdown source' },
])(
  'typing goes into the $view view of a page one names in Files where an address had led to no page',
  async ({ view, name }) => {
    onTestFinished(() => {
      localStorage.removeItem('ok-editor-mode-v1');
      Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
    });
    const creating = held();
    const { sentPaths } = await openFilesWindow({
      documents,
      changes: { create: creating.answer },
    });
    location.hash = '#/notes/Ideas.md';
    await eventually(() => window.__providerPool?.getActivePath()).toBe('notes/Ideas.md');
    if (view === 'Markdown')
      await page.getByRole('button', { name: 'Markdown editor', exact: true }).click();
    await chooseFromRowMenu('notes', 'New file');
    await nameField('Untitled.md').fill('Ideas');
    await userEvent.keyboard('{Enter}');
    const editor = page.getByRole('textbox', { name });
    await expect.element(editor).toHaveFocus();
    await userEvent.keyboard('My first');
    creating.release();
    await expect.poll(() => sentPaths('create')).toEqual(['notes/Ideas.md']);
    await userEvent.keyboard(' line.');
    await expect.element(editor).toHaveTextContent('My first line.');
  },
);

test('a new page whose name someone took meanwhile moves, open and with its text, to the next free name', async () => {
  const creating = held();
  const { files, sentPaths, paths } = await openFilesWindow({
    documents,
    changes: { create: inTurn(creating.answer) },
  });
  await nameNewFile('notes', 'Ideas');
  await eventually(focusedEditorPage).toBe('notes/Ideas.md');
  await userEvent.keyboard('Kept under');
  files.add(documentItem('notes/Ideas.md'));

  creating.release();

  await eventually(focusedEditorPage).toBe('notes/Ideas-2.md');
  await userEvent.keyboard(' the free name');
  await expect.poll(() => editorsOf('notes/Ideas-2.md')).toEqual(['Kept under the free name']);
  expect(shownAddress()).toBe('notes/Ideas-2.md');
  await expect.poll(paths).toContain('notes/Ideas-2.md');
  await expect.element(row('Ideas-2.md')).toBeVisible();
  expect(sentPaths('create')).toEqual(['notes/Ideas.md', 'notes/Ideas-2.md']);
});

test('a new page the server refuses keeps its tab and text, takes its row away and offers Try again', async () => {
  const creating = held();
  const { sentPaths } = await openFilesWindow({ documents, changes: { create: creating.answer } });

  await nameNewFile('notes', 'Ideas');
  await eventually(focusedEditorPage).toBe('notes/Ideas.md');
  await userEvent.keyboard('Not lost to a refusal');
  creating.release(refused(NO_NEW_PAGES));

  await expect.element(page.getByText(NO_NEW_PAGES, { exact: true }).first()).toBeVisible();
  await expect.element(page.getByText(KEPT_ON_DEVICE, { exact: true }).first()).toBeVisible();
  await expect
    .element(page.getByRole('button', { name: 'Try again', exact: true }).first())
    .toBeVisible();
  await expect.element(row('Ideas.md')).not.toBeInTheDocument();
  await expect.element(tab('notes/Ideas.md')).toBeVisible();
  expect(shownAddress()).toBe('notes/Ideas.md');
  expect(editorsOf('notes/Ideas.md')).toEqual(['Not lost to a refusal']);
  expect(nameField('Ideas.md').elements()).toHaveLength(0);
  expect(sentPaths('create')).toEqual(['notes/Ideas.md']);
});

test('naming the same page in Files again after its create was refused for storage opens the held page, and only its Try again creates it', async () => {
  const { sentPaths, paths } = await openFilesWindow({
    documents,
    changes: { create: inTurn(outOfStorage) },
  });
  await nameNewFile('notes', 'Ideas');
  await eventually(focusedEditorPage).toBe('notes/Ideas.md');
  await userEvent.keyboard('Kept for a second try');
  const tryAgain = page.getByRole('button', { name: 'Try again', exact: true }).first();
  await expect.element(tryAgain).toBeVisible();
  await expect.element(row('Ideas.md')).not.toBeInTheDocument();
  await row('source.md').click();
  await expect.poll(shownAddress).toBe('source.md');

  await nameNewFile('notes', 'Ideas');

  await expect.poll(shownAddress).toBe('notes/Ideas.md');
  await expect.element(nameField('Ideas.md')).not.toBeInTheDocument();
  await expect.poll(() => editorsOf('notes/Ideas.md')).toEqual(['Kept for a second try']);
  expect(sentPaths('create')).toEqual(['notes/Ideas.md']);

  await tryAgain.click();
  await expect.poll(paths, { timeout: 10_000 }).toContain('notes/Ideas.md');
  await expect.element(row('Ideas.md')).toBeVisible();
});

test('a taken name never moves a new page onto a name a rename in Files is still taking', async () => {
  const { files, sentPaths } = await openFilesWindow({
    documents: ['source.md', 'other.md'],
    changes: { rename: held().answer },
  });
  await renameInline('other.md', 'Ideas-2.md');
  await expect.poll(() => sentPaths('rename')).toHaveLength(1);
  files.add(documentItem('Ideas.md'));

  await toolbar('New file').click();
  await nameField('Untitled.md').fill('Ideas');
  await userEvent.keyboard('{Enter}');

  await expect.poll(shownAddress, { timeout: 10_000 }).toBe('Ideas-3.md');
  await expect.poll(() => sentPaths('create')).toEqual(['Ideas.md', 'Ideas-3.md']);
});

const SKIPPED_ONE = '1 item is still being created and was not deleted.';

async function deleteSourceAnd(name: string): Promise<void> {
  await row('source.md').click();
  await row(name).click({ modifiers: ['ControlOrMeta'] });
  await expect.element(row('source.md')).toHaveAttribute('aria-selected', 'true');
  await expect.element(row(name)).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Delete}');

  await expect.element(page.getByText(SKIPPED_ONE, { exact: true })).toBeVisible();
  const dialog = page.getByRole('alertdialog', { name: 'Move source.md to the Trash' });
  await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
}

test('Select all and Move to Trash right after leaving a new folder unnamed trashes every file and folder, closes their tabs and makes no folder', async () => {
  const { paths, sentPaths } = await openFilesWindow({
    documents,
    items: [folderItem('empty')],
    trashRetentionDays: 30,
  });
  const listed = ['source.md', 'notes', 'empty'];
  await row('source.md').dblClick();
  await expect.element(tab('source.md')).toBeVisible();
  await row('empty').dblClick();
  await expect.element(tab('empty/')).toBeVisible();

  await toolbar('New folder').click();
  await expect.element(nameField('New Folder')).toBeVisible();
  await row('source.md').click();
  await expect.element(row('New Folder')).not.toBeInTheDocument();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  for (const name of listed)
    await expect.element(row(name)).toHaveAttribute('aria-selected', 'true');
  await row('source.md').click({ button: 'right' });
  await menuItem('Move 3 items to the Trash').click();
  await page
    .getByRole('alertdialog', { name: 'Move selected items to the Trash' })
    .getByRole('button', { name: 'Move to Trash', exact: true })
    .click();

  for (const name of [...listed, 'New Folder'])
    await expect.element(row(name)).not.toBeInTheDocument();
  await expect.element(tab('source.md')).not.toBeInTheDocument();
  await expect.element(tab('empty/')).not.toBeInTheDocument();
  await expect.poll(paths).toEqual([]);
  expect(sentPaths('delete').sort()).toEqual([...listed].sort());
  expect(sentPaths('create folder')).toEqual([]);
});

test('Delete on a selection that includes a page from Files still being created moves the rest to the Trash and says what it left', async () => {
  const { sentPaths, paths } = await openFilesWindow({
    documents,
    changes: { create: held().answer },
  });
  await nameNewFile('notes', 'Ideas');
  await eventually(focusedEditorPage).toBe('notes/Ideas.md');

  await deleteSourceAnd('Ideas.md');

  await expect.poll(paths).not.toContain('source.md');
  expect(sentPaths('delete')).toEqual(['source.md']);
  await expect.element(row('Ideas.md')).toBeVisible();
});

test('Delete on a selection with a page from Files that is listed before its create answers still moves the rest to the Trash', async () => {
  const { files, sentPaths, paths } = await openFilesWindow({
    documents,
    changes: { create: held().answer },
  });
  await nameNewFile('notes', 'Ideas');
  await eventually(focusedEditorPage).toBe('notes/Ideas.md');
  files.add(documentItem('notes/Ideas.md'));
  await addFromOutside(files, 'arrived.md');

  await deleteSourceAnd('Ideas.md');

  await expect.poll(paths).not.toContain('source.md');
  expect(sentPaths('delete')).toEqual(['source.md']);
});

test('starting another item in Files before a new page has loaded keeps the new name field focused', async () => {
  const { sentPaths } = await openFilesWindow({ documents });
  await toolbar('New file').click();
  const firstField = nameField('Untitled.md');
  await expect.element(firstField).toBeVisible();
  await expect.poll(() => treeRoot()?.activeElement).toBe(firstField.element());

  firstField.element().dispatchEvent(
    new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
      composed: true,
    }),
  );
  const newFileButton = toolbar('New file').element();
  if (!(newFileButton instanceof HTMLElement)) throw new Error('New file is not a button');
  newFileButton.click();

  const secondField = nameField('Untitled 2.md');
  await expect.element(secondField).toBeVisible();
  await expect.poll(() => sentPaths('create')).toEqual(['Untitled.md']);
  await expect.poll(() => editorsOf('Untitled.md')).toEqual(['']);
  await nextRenderingUpdate();
  await nextRenderingUpdate();
  expect(treeRoot()?.activeElement).toBe(secondField.element());
  expect(focusedEditorPage()).toBeNull();
});

test('a server that stores the new file under another name moves the open page and its row to that name', async () => {
  const stored = documentItem('notes/Ideas 2.md');
  const { files, sentPaths } = await openFilesWindow({
    documents,
    changes: {
      create: () => {
        files.add(stored);
        return Response.json({ document: stored }, { status: 201 });
      },
    },
  });

  await nameNewFile('notes', 'Ideas');

  await expect.element(row('Ideas 2.md')).toBeVisible();
  await expect.element(row('Ideas.md')).not.toBeInTheDocument();
  await expect.element(tab('notes/Ideas 2.md')).toBeVisible();
  expect(shownAddress()).toBe('notes/Ideas 2.md');
  expect(tab('notes/Ideas.md').elements()).toHaveLength(0);
  expect(sentPaths('create')).toEqual(['notes/Ideas.md']);
});

test('a new folder can be named by clicking into its field, and opens once the server has made it', async () => {
  const creating = held();
  const { sentPaths, paths } = await openFilesWindow({
    documents,
    changes: { 'create folder': creating.answer },
  });

  await toolbar('New folder').click();
  const field = nameField('New Folder');
  await field.click();
  await expect.element(field).toHaveValue('New Folder');
  expect(tab('New Folder/').elements()).toHaveLength(0);
  expect(sentPaths('create folder')).toEqual([]);
  await field.fill('Plans');
  await userEvent.keyboard('{Enter}');

  await expect.element(row('Plans')).toBeVisible();
  await expect.poll(() => sentPaths('create folder')).toEqual(['Plans']);
  creating.release();

  await expect.element(tab('Plans/')).toBeVisible();
  await expect.poll(shownAddress).toBe('Plans/');
  await expect.element(row('Plans')).toBeVisible();
  expect(paths()).toEqual(['source.md', 'notes', 'notes/draft.md', 'Plans']);
});

test('clicking a new folder before the server answers opens no tab, and a refused create leaves none', async ({
  signal,
}) => {
  const creating = held();
  const { sentPaths } = await openFilesWindow({
    documents,
    changes: { 'create folder': creating.answer },
  });
  await row('source.md').dblClick();
  await expect.element(tab('source.md')).toBeVisible();

  await toolbar('New folder').click();
  await expect.element(nameField('New Folder')).toBeVisible();
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => sentPaths('create folder')).toEqual(['New Folder']);
  await row('New Folder').click();
  await framesPassed(signal);
  expect(shownAddress()).toBe('source.md');
  expect(tab('New Folder/').elements()).toHaveLength(0);

  creating.release(nameUsed);

  await expect.element(nameField('New Folder')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(row('New Folder')).not.toBeInTheDocument();
  expect(shownAddress()).toBe('source.md');
});

const FOLDER_MAY_EXIST = 'Your folder may already be created. Check Files before trying again.';

test('a new folder whose answer does not say it was made is asked for once, closes its name field, and the files read again decide', async () => {
  const storageFailed: ChangeAnswer = (apply) => {
    apply();
    return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Storage failed', {
      reason: 'storage_error',
      committed: true,
    });
  };
  const { files, sentPaths } = await openFilesWindow({
    documents,
    changes: { 'create folder': inTurn(storageFailed, () => Response.json({})) },
  });
  await row('source.md').click();
  await expect.poll(shownAddress).toBe('source.md');

  for (const [name, arrived] of [
    ['Plans', 'with-plans.md'],
    ['Drafts', 'with-drafts.md'],
  ] as const) {
    files.add(documentItem(arrived));
    await toolbar('New folder').click();
    await nameField('New Folder').fill(name);
    await userEvent.keyboard('{Enter}');

    const warning = page.getByRole('dialog', { name: FOLDER_MAY_EXIST });
    await expect.element(warning).toBeVisible();
    await expect.element(row(arrived)).toBeVisible();
    await warning.getByRole('button', { name: 'Close toast' }).click();
    await expect.element(warning).not.toBeInTheDocument();
    expect(nameField(name).elements()).toHaveLength(0);
  }

  await expect.element(row('Plans')).toBeVisible();
  await expect.element(row('Drafts')).not.toBeInTheDocument();
  expect(shownAddress()).toBe('source.md');
  expect(page.getByText('Storage failed', { exact: true }).elements()).toEqual([]);
  expect(sentPaths('create folder')).toEqual(['Plans', 'Drafts']);
});

async function nameFolderThatGetsNoAnswer(name: string) {
  const opened = await openFilesWindow({ documents, changes: { 'create folder': lost } });
  await toolbar('New folder').click();
  await nameField('New Folder').fill(name);
  const listingsBefore = opened.listingsAsked();
  const releaseListings = opened.holdListings();
  await userEvent.keyboard('{Enter}');
  await expect.poll(opened.listingsAsked).toBeGreaterThan(listingsBefore);
  await expect.element(row(name)).toBeVisible();
  return { ...opened, releaseListings };
}

test('a new folder that got no answer keeps a row no action can touch until the files are read again, then goes', async () => {
  const { sentPaths, releaseListings } = await nameFolderThatGetsNoAnswer('Ideas');

  await row('Ideas').click({ button: 'right' });
  await expect.element(menuItem('Move to Trash')).toHaveAttribute('aria-disabled', 'true');
  await userEvent.keyboard('{Escape}');
  await row('Ideas').click();
  await expect.element(row('Ideas')).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Delete}');
  await expect.element(page.getByText(SKIPPED_ONE, { exact: true })).toBeVisible();
  expect(page.getByRole('alertdialog').elements()).toHaveLength(0);
  await userEvent.keyboard('{F2}');
  await userEvent.keyboard('Renamed{Enter}{Escape}');
  await row('notes').click();
  await userEvent.keyboard('{F2}');
  await expect.element(nameField('notes')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(row('Ideas')).toBeVisible();

  releaseListings();

  await expect.element(row('Ideas')).not.toBeInTheDocument();
  await expect.element(page.getByText('Network error — please try again')).toBeVisible();
  expect(sentPaths('delete')).toEqual([]);
  expect(sentPaths('rename')).toEqual([]);
});

test('deleting a selection that includes a row whose create got no answer deletes the rest and says what it left', async () => {
  const { sentPaths, paths } = await nameFolderThatGetsNoAnswer('Ideas');

  await deleteSourceAnd('Ideas');

  await expect.poll(paths).not.toContain('source.md');
  expect(sentPaths('delete')).toEqual(['source.md']);
  await expect.element(row('Ideas')).toBeVisible();
});

test.for(['mouse', 'pen'] as const)(
  'a %s press in the name field keeps its explanation open',
  async (pointerType) => {
    await openFilesWindow({ documents });
    await chooseFromRowMenu('notes', 'New file');
    const field = nameField('Untitled.md');
    await field.fill('Untitled.');
    const { left, top, width, height } = field.element().getBoundingClientRect();
    const at = browserPoint(left + width / 2, top + height / 2);
    const pointer = (type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', point = at) =>
      cdp().send('Input.dispatchMouseEvent', {
        type,
        pointerType,
        ...(type === 'mouseMoved' ? {} : { button: 'left', clickCount: 1 }),
        ...point,
      });
    const click = new Promise((resolve) => {
      field.element().addEventListener('click', resolve, { once: true });
    });
    const popup = page.getByRole('tooltip');
    await pointer('mouseMoved');
    await expect.element(popup).toHaveAttribute('data-open');
    await pointer('mousePressed');
    await pointer('mouseReleased');
    expect(await click).toHaveProperty('pointerType', pointerType);
    await nextRenderingUpdate();
    expect(popup.element().hasAttribute('data-open')).toBe(true);
    if (pointerType === 'pen') {
      field.element().dispatchEvent(new PointerEvent('pointerleave', { pointerType }));
      await nextRenderingUpdate();
      expect(popup.element().hasAttribute('data-open')).toBe(true);
    }
    const other = row('notes').element().getBoundingClientRect();
    await pointer('mouseMoved', browserPoint(other.left + 20, other.top + other.height / 2));
    await expect.element(popup).not.toBeInTheDocument();
  },
);

test('inline filename feedback stays with the field without shifting the file list', async () => {
  const { sentPaths } = await openFilesWindow({ documents });
  await chooseFromRowMenu('notes', 'New file');
  const field = nameField('Untitled.md');
  await expect.element(field).toBeVisible();
  const top = field.element().getBoundingClientRect().top;
  await row('source.md').hover();
  await field.fill('Untitled.');
  await expect.element(field).toHaveAttribute('aria-invalid', 'true');
  expect(field.element().closest('[title]')?.getAttribute('title')).toBeFalsy();
  await expect
    .element(page.getByText(/Remove surrounding spaces or the final dot/))
    .toBeInTheDocument();
  expect(field.element().getBoundingClientRect().top).toBe(top);
  expect(page.getByRole('tooltip').query()).toBeNull();

  await field.hover();
  await expect
    .element(page.getByRole('tooltip'))
    .toHaveTextContent('Can’t end with a dot or space.');
  const popup = page.getByRole('tooltip');
  await expect.element(popup).toHaveAttribute('data-open');
  await Promise.all(
    popup
      .element()
      .getAnimations()
      .map((animation) => animation.finished),
  );
  const inputBox = field.element().getBoundingClientRect();
  const popupBox = popup.element().getBoundingClientRect();
  const gap = browserPoint(inputBox.right - 8, (inputBox.bottom + popupBox.top) / 2);
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...gap });
  await nextRenderingUpdate();
  expect(popup.element().hasAttribute('data-open')).toBe(true);
  await popup.hover();
  await nextRenderingUpdate();
  expect(popup.element().hasAttribute('data-open')).toBe(true);
  expect(field.element().getBoundingClientRect().top).toBe(top);
  await row('notes').hover();
  await expect.element(popup).not.toBeInTheDocument();
  await field.fill('Plan');
  await inTree('[data-rename-feedback="info"]');
  expect(popup.query()).toBeNull();
  await userEvent.keyboard(' ');
  await expect.element(field).toHaveAccessibleDescription(/Save as .*Plan.md/);
  await expect.element(page.getByRole('tooltip')).toHaveTextContent('Save as “notes/Plan.md”');
  await userEvent.keyboard('{Escape}');
  await expect.element(popup).not.toBeInTheDocument();
  expect(treeRoot()?.activeElement).toBe(field.element());
  await expect.element(field).toHaveValue('Plan ');
  await field.fill('Plan.md');
  expect(field.element().getBoundingClientRect().top).toBe(top);
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => sentPaths('create')).toEqual(['notes/Plan.md']);
});

test('a reserved name keeps the field open, and a hidden one is allowed after its warning', async () => {
  const { sentPaths } = await openFilesWindow({ documents });
  await chooseFromRowMenu('notes', 'New file');
  const field = nameField('Untitled.md');
  await field.fill('CON.md');
  await userEvent.keyboard('{Enter}');
  await expect
    .element(page.getByRole('tooltip'))
    .toHaveTextContent('Windows reserves “CON.md”. Choose another name.');
  await expect.element(field).toHaveValue('CON.md');
  await expect.element(field).toHaveAttribute('aria-invalid', 'true');
  expect(sentPaths('create')).toEqual([]);

  await field.fill(' .private ');
  await expect.element(field).toHaveAccessibleDescription(/hidden by default.*Show hidden files/);
  await field.hover();
  await expect
    .element(page.getByRole('tooltip'))
    .toHaveTextContent('Will be hidden from this list.');
  await expect.element(field).not.toHaveAttribute('aria-invalid', 'true');
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => sentPaths('create')).toEqual(['notes/.private.md']);
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
});

test('a new name that is refused under the pointer takes the text color of a plain row', async () => {
  markHighlightedNames();
  await openFilesWindow({ documents });
  await chooseFromRowMenu('notes', 'New file');
  const field = nameField('Untitled.md');
  const fieldColor = () => getComputedStyle(field.element()).color;
  await field.hover();
  await eventually(fieldColor).toBe(HIGHLIGHTED_NAME_COLOR);

  await field.fill('Untitled.');
  await inTree('[data-rename-feedback="error"]');

  expect(fieldColor()).toBe(nameColor(row('source.md').element()));
});

test('a rename types over the whole name after select all, and canceling it clears its hint and keeps the old name', async () => {
  const { sentPaths } = await openFilesWindow({
    documents,
    items: [documentItem('notes/what?.md')],
  });
  await row('notes').click();
  const legacy = row('what?.md');
  await expect.element(legacy).toHaveAttribute('title', 'notes/what?.md');
  await chooseFromRowMenu('what?.md', 'Rename');
  const field = nameField('what?.md');
  await expect.element(field).toHaveValue('what?.md');
  await userEvent.keyboard('{End}{ControlOrMeta>}a{/ControlOrMeta}CON.md');
  await expect.element(field).toHaveValue('CON.md');
  expect(row('source.md').element().getAttribute('aria-selected')).not.toBe('true');
  await expect.element(field).toHaveAccessibleDescription(/Windows reserves/);
  await field.hover();
  await expect
    .element(page.getByRole('tooltip'))
    .toHaveTextContent('Windows reserves “CON.md”. Choose another name.');
  await userEvent.keyboard('{Escape}');
  await expect.element(page.getByRole('tooltip')).not.toBeInTheDocument();
  expect(treeRoot()?.activeElement).toBe(field.element());
  await expect.element(field).toHaveValue('CON.md');
  await userEvent.keyboard('{Escape}');
  await expect.element(field).not.toBeInTheDocument();
  await expect.element(page.getByText(/Windows reserves/)).not.toBeInTheDocument();
  await expect.element(legacy).toHaveAttribute('title', 'notes/what?.md');
  expect(sentPaths('rename')).toEqual([]);
});

test.for([
  {
    item: 'New file',
    suggested: 'Untitled.md',
    typed: 'source',
    taken: 'source.md',
    next: 'Plan.md',
  },
  { item: 'New folder', suggested: 'New Folder', typed: 'v1.2', taken: 'v1.2', next: 'Plan' },
] as const)(
  'after $item, a taken name stays selected and marked as taken for the next attempt',
  async ({ item, suggested, typed, taken, next }) => {
    const { sentPaths } = await openFilesWindow({ documents: [...documents, 'v1.2/draft.md'] });
    await toolbar(item).click();
    await nameFieldReady(suggested);
    await userEvent.keyboard(`${typed}{Enter}`);
    await expect.element(takenNotice()).toBeVisible();
    const field = nameField(suggested);
    expect(field.element()).toHaveValue(taken);
    await expect
      .element(field)
      .toHaveAccessibleDescription('Something with that name already exists.');
    await expect.element(field).toHaveAttribute('aria-invalid', 'true');
    await userEvent.keyboard('{Enter}Plan');
    expect(field.element()).toHaveValue(next);
    await expect.element(field).toHaveAttribute('aria-invalid', 'false');
    await userEvent.keyboard('{Enter}');
    await expect
      .poll(() => sentPaths(item === 'New file' ? 'create' : 'create folder'))
      .toEqual([next]);
  },
);

test('a full file name typed over a taken one replaces its extension too', async () => {
  const { sentPaths } = await openFilesWindow({
    documents,
    items: [assetItem('data.csv')],
  });
  await toolbar('New file').click();
  await nameFieldReady('Untitled.md');
  await userEvent.keyboard('data.csv{Enter}');
  await expect.element(takenNotice()).toBeVisible();
  const field = nameField('Untitled.md');
  await userEvent.keyboard('other.csv');
  expect(field.element()).toHaveValue('other.csv');
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => sentPaths('create')).toEqual(['other.csv']);
});

test.for([
  { outcome: 'leaving the field gives the new page up', enter: false, created: ['Plan.md'] },
  { outcome: 'Enter creates the page', enter: true, created: ['source.md', 'Plan.md'] },
])('once a taken name is free again, $outcome', async ({ enter, created }) => {
  const { files, sentPaths } = await openFilesWindow({ documents });
  await toolbar('New file').click();
  await nameFieldReady('Untitled.md');
  await userEvent.keyboard('source{Enter}');
  await expect.element(takenNotice()).toBeVisible();
  const field = nameField('Untitled.md');
  anotherPersonTrashes(files, 'source.md');
  await expect.element(row('source.md')).not.toBeInTheDocument();
  await expect.element(field).toHaveValue('source.md');

  if (enter) await userEvent.keyboard('{Enter}');
  else await row('notes').click();
  await expect.element(field).not.toBeInTheDocument();
  if (!enter) await expect.element(row('source.md')).not.toBeInTheDocument();

  await toolbar('New file').click();
  await nameFieldReady('Untitled.md');
  await nameField('Untitled.md').fill('Plan');
  await userEvent.keyboard('{Enter}');
  await expect
    .poll(() => sentPaths('create').map((path) => path.replace('notes/', '')))
    .toEqual(created);
});

test('a name already used in the folder keeps the name field open, says so and sends nothing, on a click on the folder and on Enter', async () => {
  const { sentPaths } = await openFilesWindow({ documents });
  await chooseFromRowMenu('notes', 'New file');
  await nameField('Untitled.md').fill('draft.md');

  for (const leave of [() => row('notes').click(), () => userEvent.keyboard('{Enter}')]) {
    await leave();
    await expect.element(takenNotice()).toBeVisible();
    await expect.element(nameField('Untitled.md')).toBeVisible();
    await expect.element(row('notes')).toHaveAttribute('aria-expanded', 'true');
    await nameField('Untitled.md').fill('draft.md');
  }
  expect(sentPaths('create')).toEqual([]);
});

const TALL_NOTES = Array.from({ length: 40 }, (_, index) =>
  documentItem(`notes/a-${String(index).padStart(2, '0')}.md`),
);

const TALL_NOTES_WINDOW = {
  viewport: { width: 1600, height: 480 },
  documents: ['source.md'],
  items: TALL_NOTES,
};

function nameFieldShown(name: string, scroller: HTMLElement): boolean {
  const field = treeRoot()?.querySelector<HTMLElement>(
    `[data-item-rename-input][aria-label="Rename ${name}"]`,
  );
  if (field == null || field.closest('[inert], [data-item-parked]') !== null) return false;
  const box = field.getBoundingClientRect();
  const pane = scroller.getBoundingClientRect();
  return box.top >= pane.top && box.bottom <= pane.bottom;
}

async function settledScrollTop(scroller: HTMLElement): Promise<number> {
  const root = await inTree('[data-file-tree-virtualized-root]');
  await expect.poll(() => root.hasAttribute('data-is-scrolling')).toBe(false);
  await nextRenderingUpdate();
  await nextRenderingUpdate();
  return scroller.scrollTop;
}

test('a wheel over the Files tree while a new file is being named scrolls the tree, keeps the name, and the next key brings the name field back into view', async () => {
  const { sentPaths } = await openFilesWindow(TALL_NOTES_WINDOW);

  await chooseFromRowMenu('notes', 'New file');
  await expect.element(nameField('Untitled.md')).toBeInViewport();
  const scroller = await treeScroller();
  const before = await settledScrollTop(scroller);
  expect(before).toBeGreaterThan(0);

  await userEvent.wheel(scroller, { delta: { y: -2000 } });
  const scrolledAway = await settledScrollTop(scroller);
  expect(scrolledAway).toBeLessThan(before);
  expect(nameFieldShown('Untitled.md', scroller)).toBe(false);
  expect(sentPaths('create')).toEqual([]);

  await userEvent.keyboard('Ideas');
  await expect.poll(() => nameFieldShown('Untitled.md', scroller)).toBe(true);
  await expect.element(nameField('Untitled.md')).toHaveValue('Ideas.md');
  await userEvent.keyboard('{Enter}');
  await expect.poll(() => sentPaths('create')).toEqual(['notes/Ideas.md']);
});

test('a wheel over the Files tree while a file is being renamed scrolls its row under the sticky folder, and the next key brings the name field back with the typed text', async () => {
  const { sentPaths } = await openFilesWindow(TALL_NOTES_WINDOW);

  await row('notes').click();
  await row('a-05.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await expect.element(nameField('a-05.md')).toBeInViewport();
  const scroller = await treeScroller();

  await userEvent.wheel(scroller, { delta: { y: 2000 } });
  const scrolledAway = await settledScrollTop(scroller);
  expect(scrolledAway).toBeGreaterThan(0);
  expect(nameFieldShown('a-05.md', scroller)).toBe(false);

  await userEvent.keyboard('b');
  await expect.poll(() => nameFieldShown('a-05.md', scroller)).toBe(true);
  await expect.element(nameField('a-05.md')).toHaveValue('b.md');
  await userEvent.keyboard('{Escape}');
  await expect.element(nameField('a-05.md')).not.toBeInTheDocument();
  expect(sentPaths('rename')).toEqual([]);
});

const TALL_ROOT = Array.from({ length: 40 }, (_, index) =>
  documentItem(`z-${String(index).padStart(2, '0')}.md`),
);

test('Rename from the app menu on the open document, while the Files tree is scrolled away from its focused row and focus is outside the tree, shows the name field before any key', async () => {
  const { sentPaths } = await openFilesWindow({
    viewport: TALL_NOTES_WINDOW.viewport,
    documents,
    items: TALL_ROOT,
  });

  await row('source.md').dblClick();
  const sourceTab = page.getByRole('button', { name: /^source(?:\.md)?$/ });
  await expect.element(sourceTab).toBeVisible();
  await sourceTab.click();
  await expect.poll(() => treeRoot()?.activeElement ?? null).toBeNull();
  const scroller = await treeScroller();
  await userEvent.wheel(scroller, { delta: { y: 2000 } });
  expect(await settledScrollTop(scroller)).toBeGreaterThan(0);
  expect(
    treeRoot()?.querySelector(
      '[data-type="item"][data-item-path="source.md"]:not([data-item-parked])',
    ),
  ).toBeNull();

  emitLocalMenuAction('rename');

  await expect.poll(() => nameFieldShown('source.md', scroller)).toBe(true);
  await expect.element(nameField('source.md')).toHaveValue('source.md');
  await userEvent.keyboard('{Escape}');
  await expect.element(nameField('source.md')).not.toBeInTheDocument();
  await eventually(focusedEditorPage).toBe('source.md');

  await userEvent.keyboard('{Shift}');
  row('notes').element().focus();
  emitLocalMenuAction('rename');
  await nameFieldReady('source.md');
  emitLocalMenuAction('rename');
  await userEvent.keyboard('{Escape}');
  await expect.poll(deepActiveElement).toBe(row('notes').element());
  expect(sentPaths('rename')).toEqual([]);
});

test('Enter on a new file name already used, while its field is scrolled out of view, says so and brings the reopened field back into view', async () => {
  const { sentPaths } = await openFilesWindow({
    ...TALL_NOTES_WINDOW,
    items: [documentItem('notes/plan.md'), ...TALL_NOTES],
  });

  await chooseFromRowMenu('notes', 'New file');
  await nameField('Untitled.md').fill('plan.md');
  const scroller = await treeScroller();
  const before = await settledScrollTop(scroller);
  await userEvent.wheel(scroller, { delta: { y: -2000 } });
  expect(await settledScrollTop(scroller)).toBeLessThan(before);
  expect(nameFieldShown('Untitled.md', scroller)).toBe(false);

  await userEvent.keyboard('{Enter}');

  await expect.element(takenNotice()).toBeVisible();
  await expect.poll(() => nameFieldShown('Untitled.md', scroller)).toBe(true);
  expect(sentPaths('create')).toEqual([]);
});

test('clicking the sticky folder header while a new file below it keeps its suggested name leaves the focused name field where it is and opens nothing', async () => {
  const { sentPaths } = await openFilesWindow(TALL_NOTES_WINDOW);

  await chooseFromRowMenu('notes', 'New file');
  await expect.element(nameField('Untitled.md')).toBeInViewport();
  const scroller = await treeScroller();
  const before = scroller.scrollTop;
  const routeBefore = window.location.hash;
  await clickStickyNotesHeader();
  await nextRenderingUpdate();
  await nextRenderingUpdate();

  await expect.element(nameField('Untitled.md')).toBeInViewport();
  expect(scroller.scrollTop).toBe(before);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(window.location.hash).toBe(routeBefore);
  await expect
    .poll(() => treeRoot()?.activeElement?.matches('[data-item-rename-input]') ?? false)
    .toBe(true);
  expect(sentPaths('create')).toEqual([]);
});

test.for([
  { scenario: 'in a tall folder', items: TALL_NOTES, moveCaret: false },
  {
    scenario: 'with the row just below the viewport',
    items: TALL_NOTES.slice(0, 16),
    moveCaret: false,
  },
  { scenario: 'after moving the caret', items: TALL_NOTES, moveCaret: true },
])(
  'a click on the sticky folder header during the new file reveal keeps the name field open $scenario',
  async ({ items, moveCaret }, { signal }) => {
    const { sentPaths } = await openFilesWindow({ ...TALL_NOTES_WINDOW, items });
    await row('notes').click({ button: 'right' });
    const newFile = page.getByRole('menuitem', { name: 'New file', exact: true });
    await expect.element(newFile).toBeVisible();
    const menuItem = newFile.element();
    if (!(menuItem instanceof HTMLElement))
      throw new Error('New file menu item is not interactive');

    const scroller = await treeScroller();
    const root = await inTree('[data-file-tree-virtualized-root]');
    let revealed = false;
    scroller.addEventListener(
      'scroll',
      () => {
        revealed = true;
      },
      { once: true, signal },
    );
    useControlledTime();
    try {
      await clickAndFlush(menuItem);
      await framesPassed(signal);
      expect(revealed, 'New file should scroll the name field into view').toBe(true);

      const header = treeRoot()?.querySelector<HTMLElement>(STICKY_NOTES);
      if (header == null) throw new Error('The folder has no sticky header');
      const field = nameField('Untitled.md').element();
      expect(header.checkVisibility({ visibilityProperty: true })).toBe(true);
      expect(nameFieldShown('Untitled.md', scroller)).toBe(true);
      expect(root.hasAttribute('data-is-scrolling')).toBe(true);
      if (moveCaret) {
        await userEvent.keyboard('{ArrowRight}');
      }
      const routeBefore = window.location.hash;
      const frame = window.frameElement;
      if (frame === null) throw new Error('Missing browser test iframe');
      const frameBox = frame.getBoundingClientRect();
      const scale = frameBox.width / window.innerWidth;
      const box = header.getBoundingClientRect();
      const x = frameBox.left + scale * (box.left + box.width / 2);
      const y = frameBox.top + scale * (box.top + box.height / 2);

      const clicks: Array<{ trusted: boolean; scrolling: boolean; reachedHeader: boolean }> = [];
      scroller.addEventListener(
        'click',
        (event) => {
          clicks.push({
            trusted: event.isTrusted,
            scrolling: root.hasAttribute('data-is-scrolling'),
            reachedHeader: event.composedPath().includes(header),
          });
        },
        { capture: true, once: true, signal },
      );
      for (const type of ['mousePressed', 'mouseReleased'] as const) {
        await cdp().send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
      }
      expect.soft(clicks).toEqual([{ trusted: true, scrolling: true, reachedHeader: true }]);

      vi.runOnlyPendingTimers();
      await framesPassed(signal);
      expect.soft(treeRoot()?.activeElement).toBe(field);
      expect.soft(nameFieldShown('Untitled.md', scroller)).toBe(true);
      expect(window.location.hash).toBe(routeBefore);
      expect(sentPaths('create')).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  },
);

test('clicking the sticky folder header while a new file below it has a name already used keeps the folder open and the name field reachable', async () => {
  const { sentPaths } = await openFilesWindow({
    ...TALL_NOTES_WINDOW,
    items: [documentItem('notes/plan.md'), ...TALL_NOTES],
  });

  await chooseFromRowMenu('notes', 'New file');
  await nameField('Untitled.md').fill('plan.md');
  await clickStickyNotesHeader();

  await expect.element(takenNotice()).toBeVisible();
  await expect.element(nameField('Untitled.md')).toBeVisible();
  await expect.element(row('plan.md')).toBeVisible();
  expect(sentPaths('create')).toEqual([]);
});

test('the first file of an empty sidebar opens in the editor with its row before the server answers', async () => {
  const creating = held();
  const { sentPaths, paths } = await openFilesWindow({
    documents: ['source.md'],
    changes: { create: creating.answer },
  });
  await chooseFromRowMenu('source.md', 'Move to Trash');
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Move to Trash', exact: true })
    .click();

  await page.getByRole('button', { name: 'Create your first file', exact: true }).click();
  const field = nameField('Untitled.md');
  await expect.element(field).toBeVisible();
  const namedRow = field.element().closest('[data-item-path]');
  if (namedRow === null) throw new Error('The name field is not in a row');
  expect(
    namedRow.getBoundingClientRect().right - field.element().getBoundingClientRect().right,
    'the room the name field leaves at the end of its row',
  ).toBeLessThan(16);
  await field.fill('Ideas');
  await userEvent.keyboard('{Enter}');

  await eventually(focusedEditorPage).toBe('Ideas.md');
  await expect.element(row('Ideas.md')).toBeVisible();
  await expect.poll(() => sentPaths('create')).toEqual(['Ideas.md']);
  creating.release();
  await expect.poll(paths).toEqual(['Ideas.md']);
  await expect.element(row('Ideas.md')).toBeVisible();
});

test('Undo pressed while a page from Files is still being created waits for it, then undoes that page', async () => {
  const beta = held();
  const { sentPaths, paths } = await openFilesWindow({
    documents,
    trashRetentionDays: 30,
    changes: { create: inTurn((apply) => apply(), beta.answer) },
  });
  await nameNewFile('notes', 'Alpha');
  await expect.poll(paths).toContain('notes/Alpha.md');
  await nameNewFile('notes', 'Beta');
  await expect.poll(() => sentPaths('create')).toEqual(['notes/Alpha.md', 'notes/Beta.md']);
  await row('notes').click();
  await userEvent.keyboard(undoChord);

  beta.release();

  await expect.poll(() => sentPaths('delete')).toEqual(['notes/Beta.md']);
  expect(paths()).toEqual(['source.md', 'notes', 'notes/draft.md', 'notes/Alpha.md']);
});

test('a page from Files the server confirmed can be changed and undone while the files are still being read again', async () => {
  const { sentPaths, paths, holdListings } = await openFilesWindow({
    documents,
    trashRetentionDays: 30,
  });
  await chooseFromRowMenu('notes', 'New file');
  await nameField('Untitled.md').fill('Ideas');
  holdListings();
  await userEvent.keyboard('{Enter}');
  await expect.poll(paths).toContain('notes/Ideas.md');

  await row('Ideas.md').click({ button: 'right' });
  await expect.element(menuItem('Move to Trash')).not.toHaveAttribute('aria-disabled', 'true');
  await userEvent.keyboard('{Escape}');
  await row('Ideas.md').click();
  await expect.element(row('Ideas.md')).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard(undoChord);

  await expect.poll(() => sentPaths('delete')).toEqual(['notes/Ideas.md']);
  expect(paths()).not.toContain('notes/Ideas.md');
});

test('Undo pressed while Try again is creating a refused page from Files waits for it, then undoes that page', async () => {
  const retry = held();
  const { sentPaths, paths } = await openFilesWindow({
    documents,
    trashRetentionDays: 30,
    changes: { create: inTurn((apply) => apply(), refused(NO_NEW_PAGES), retry.answer) },
  });
  await nameNewFile('notes', 'Alpha');
  await expect.poll(paths).toContain('notes/Alpha.md');
  await nameNewFile('notes', 'Beta');
  await page.getByRole('button', { name: 'Try again', exact: true }).first().click();
  await expect.poll(() => sentPaths('create'), { timeout: 10_000 }).toHaveLength(3);
  await row('notes').click();
  await userEvent.keyboard(undoChord);

  retry.release();

  await expect.poll(() => sentPaths('delete')).toEqual(['notes/Beta.md']);
  expect(paths()).toContain('notes/Alpha.md');
});

test('Undo after renaming a folder and naming a page in it waits for the page, then undoes the page, not the rename', async () => {
  const creating = held();
  const { sentPaths, paths } = await openFilesWindow({
    documents,
    trashRetentionDays: 30,
    changes: { create: creating.answer },
  });
  await renameInline('notes', 'plans');
  await expect.poll(paths).toContain('plans');
  await expect.element(row('plans')).not.toHaveAttribute('aria-busy', 'true');
  await nameNewFile('plans', 'Ideas');
  await expect.poll(() => sentPaths('create')).toEqual(['plans/Ideas.md']);
  await row('plans').click();
  await userEvent.keyboard(undoChord);

  creating.release();

  await expect.poll(() => sentPaths('delete')).toEqual(['plans/Ideas.md']);
  expect(paths()).toEqual(['source.md', 'plans', 'plans/draft.md']);
});

test('a file extension typed over the selected part of Untitled.md replaces the suggested extension', async () => {
  const { paths } = await openFilesWindow({ documents: ['source.md'] });
  for (const name of ['README.md', 'data.csv', 'Node.js.md', 'Makefile']) {
    await toolbar('New file').click();
    await nameFieldReady('Untitled.md');
    await userEvent.keyboard(name);
    expect(nameField('Untitled.md').element()).toHaveValue(name);
    await userEvent.keyboard('{Enter}');
    await expect.poll(paths).toContain(name);
    await expect.poll(shownAddress).toBe(name);
  }

  await toolbar('New file').click();
  await nameFieldReady('Untitled.md');
  await userEvent.keyboard('source.md{Enter}');
  await expect.element(takenNotice()).toBeVisible();
  await nameFieldReady('Untitled.md');
});

test('Undo while a new file is being named brings the suggested extension back', async () => {
  await openFilesWindow({ documents: ['source.md'] });
  await toolbar('New file').click();
  await nameFieldReady('Untitled.md');
  await userEvent.keyboard('Makefile');
  await expect.element(nameField('Untitled.md')).toHaveValue('Makefile');

  await userEvent.keyboard(undoChord);

  await expect.element(nameField('Untitled.md')).toHaveValue('Makefil.md');
});

test('a file extension entered with an IME replaces the suggested extension', async () => {
  const { paths } = await openFilesWindow({ documents: ['source.md'] });
  const compose = async (text: string) => {
    await cdp().send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
    await cdp().send('Input.insertText', { text });
  };
  await toolbar('New file').click();
  await nameFieldReady('Untitled.md');
  await compose('Notes');
  await userEvent.keyboard('.');
  await compose('md');
  await userEvent.keyboard('{Enter}');
  await expect.poll(paths).toContain('Notes.md');
});
