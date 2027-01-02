import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { playAnimationsAtTheirOwnSpeed } from '../../tests/foundation/animation-speed';
import {
  focusedEditorPage,
  held,
  inTurn,
  openFilesWindow,
  row,
} from './file-tree-changes.test-helper';
import { eventually, findInTree } from './file-tree-window.test-helper';
import { runPaneCommand, textBeforeTheCaret } from './pane-window.test-helper';

test('typing after Enter in New file goes into the new page, including while creation is pending', async () => {
  const create = held();
  const { sentPaths } = await openFilesWindow({ changes: { create: create.answer } });
  await runPaneCommand('New file', 'new-file');
  await page.getByRole('textbox', { name: 'File name' }).fill('Journal');
  await userEvent.keyboard('{Enter}My first');
  await expect.poll(() => sentPaths('create')).toEqual(['Journal.md']);
  create.release();
  await eventually(focusedEditorPage).toBe('Journal.md');
  await userEvent.keyboard(' line.');
  expect(textBeforeTheCaret()).toBe('My first line.');
});

test.each([
  { view: 'page', name: 'Page content' },
  { view: 'Markdown', name: 'Markdown source' },
])(
  'typing goes on in the $view view of a page one makes with New file where an address had led to no page',
  async ({ view, name }) => {
    onTestFinished(() => {
      localStorage.removeItem('ok-editor-mode-v1');
      Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
    });
    const create = held();
    await openFilesWindow({ documents: ['plan.md'], changes: { create: create.answer } });
    location.hash = '#/Journal.md';
    await eventually(() => window.__providerPool?.getActivePath()).toBe('Journal.md');
    if (view === 'Markdown')
      await page.getByRole('button', { name: 'Markdown editor', exact: true }).click();
    await runPaneCommand('New file', 'new-file');
    await page.getByRole('textbox', { name: 'File name' }).fill('Journal');
    await userEvent.keyboard('{Enter}My first');
    create.release();
    const editor = page.getByRole('textbox', { name });
    await expect.element(editor).toHaveFocus();
    await userEvent.keyboard(' line.');
    await expect.element(editor).toHaveTextContent('My first line.');
  },
);

test.each(['Escape', 'Cancel'])(
  '%s dismisses a pending creation without putting its typing in the page',
  async (action) => {
    const create = held();
    await openFilesWindow({ changes: { create: create.answer } });
    await runPaneCommand('New file', 'new-file');
    const dialog = page.getByRole('dialog', { name: 'New file' });
    await dialog.getByRole('textbox').fill('Garden');
    await userEvent.keyboard('{Enter}Unsent');
    if (action === 'Escape') await userEvent.keyboard('{Escape}');
    else await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    await runPaneCommand('New file', 'new-file');
    await dialog.getByRole('textbox').fill('Kitchen');
    create.release();
    await eventually(() => findInTree('[data-item-path="Garden.md"]')).not.toBeNull();
    await expect.element(dialog.getByRole('textbox')).toHaveFocus();
    await userEvent.keyboard('{Enter}Ready');
    await eventually(focusedEditorPage).toBe('Kitchen.md');
    expect(textBeforeTheCaret()).toBe('Ready');
    await row('Garden.md').click();
    await eventually(
      () => document.querySelector('[data-ok-activity-host="Garden.md"] .ProseMirror')?.textContent,
    ).toBe('');
  },
);

test('Create in a folder gives the new page the keyboard', async () => {
  await openFilesWindow();
  await row('notes').click();
  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('textbox', { name: 'File name' }).fill('Budget');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await userEvent.keyboard('Totals');
  await eventually(focusedEditorPage).toBe('notes/Budget.md');
  expect(textBeforeTheCaret()).toBe('Totals');
});

test.each(['todo.txt', 'data.csv'])(
  'keys sent while creating %s enter its text editor',
  async (name) => {
    playAnimationsAtTheirOwnSpeed();
    const create = held();
    await openFilesWindow({ changes: { create: create.answer } });
    await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
    await page.getByRole('combobox').fill('New file');
    await page.getByTestId('command-palette-new-file').click();
    await page.getByRole('textbox', { name: 'File name' }).fill(name);
    await userEvent.keyboard('{Enter}Row');
    create.release();
    await expect
      .element(page.getByRole('textbox', { name: `${name} — text editor` }))
      .toHaveFocus();
    await userEvent.keyboard(' two');
    expect(document.activeElement?.textContent).toBe('Row two');
  },
);

test('typing goes into the code file that a taken page name is corrected to', async () => {
  const create = held();
  const { sentPaths } = await openFilesWindow({
    documents: ['Tool.md'],
    changes: { create: inTurn((apply) => apply(), create.answer) },
  });
  await runPaneCommand('New file', 'new-file');
  const name = page.getByRole('textbox', { name: 'File name' });
  await name.fill('Tool');
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('alert')).toHaveTextContent('File already exists.');
  await expect.element(name).toHaveFocus();
  await name.fill('Tool.py');
  await userEvent.keyboard('{Enter}Row');
  await expect.poll(() => sentPaths('create')).toEqual(['Tool.md', 'Tool.py']);
  create.release();
  await expect.element(page.getByRole('textbox', { name: 'Tool.py — text editor' })).toHaveFocus();
  await userEvent.keyboard(' two');
  expect(document.activeElement?.textContent).toBe('Row two');
});

test('a new folder accepts typing in its first page', async () => {
  await openFilesWindow();
  await runPaneCommand('New folder', 'new-folder');
  await page.getByRole('textbox', { name: 'Folder name' }).fill('Gardens');
  await userEvent.keyboard('{Enter}{Enter}Roses');
  await eventually(focusedEditorPage).toBe('Gardens/index.md');
  expect(textBeforeTheCaret()).toBe('Roses');
});

test('dismissing a create with the name of an open text file leaves that file untouched', async () => {
  const create = held();
  await openFilesWindow({
    documents: ['plan.txt'],
    documentText: () => 'Original',
    changes: { create: create.answer },
  });
  await row('plan.txt').click();
  const line = page.getByText('Original', { exact: true });
  await line.click();
  await runPaneCommand('New file', 'new-file');
  await page.getByRole('textbox', { name: 'File name' }).fill('plan.txt');
  await userEvent.keyboard('{Enter}Other{Escape}');
  await expect.element(page.getByRole('dialog', { name: 'New file' })).not.toBeInTheDocument();
  await expect.element(page.getByText(/Kept unsent edits to/)).toBeVisible();
  create.release();
  await line.click();
  await userEvent.keyboard('{End}!');
  await expect
    .element(page.getByRole('textbox', { name: 'plan.txt — text editor' }))
    .toHaveTextContent('Original!');
});

test('a long draft opens in its text file where the typing goes on', async () => {
  const create = held();
  await openFilesWindow({ changes: { create: create.answer } });
  await runPaneCommand('New file', 'new-file');
  await page.getByRole('textbox', { name: 'File name' }).fill('long.csv');
  await userEvent.keyboard('{Enter}');
  const rows = Array.from({ length: 200 }, (_, index) => `row ${index + 1}`);
  await page.getByRole('textbox', { name: 'Draft body' }).fill(rows.join('\n'));
  create.release();
  await expect.element(page.getByRole('textbox', { name: 'long.csv — text editor' })).toHaveFocus();
  const lastRow = page.getByText('row 200', { exact: true });
  await expect
    .poll(() => lastRow.element().getBoundingClientRect().bottom)
    .toBeLessThanOrEqual(window.innerHeight);
});

test('typing through two refused names reaches only the corrected text file', async () => {
  const create = held();
  const { sentPaths } = await openFilesWindow({
    documents: ['first.csv', 'second.csv'],
    changes: { create: create.answer },
  });
  await runPaneCommand('New file', 'new-file');
  const name = page.getByRole('textbox', { name: 'File name' });
  await name.fill('first.csv');
  await userEvent.keyboard('{Enter}city');
  create.release();
  await expect.element(page.getByRole('alert')).toHaveTextContent('File already exists.');
  await userEvent.keyboard(',rank{Enter}Oslo,1');
  await expect.element(name).toHaveValue('first.csv');

  await name.click();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}second.csv');
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('alert')).toHaveTextContent('File already exists.');
  await userEvent.keyboard('{Enter}Lima,2');
  await name.click();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}final.csv');
  await userEvent.keyboard('{Enter}');
  const editor = page.getByRole('textbox', { name: 'final.csv — text editor' });
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard('0');
  expect(Array.from(editor.element().children, (line) => line.textContent)).toEqual([
    'city,rank',
    'Oslo,1',
    'Lima,20',
  ]);
  expect(sentPaths('create')).toEqual(['first.csv', 'second.csv', 'final.csv']);
});
