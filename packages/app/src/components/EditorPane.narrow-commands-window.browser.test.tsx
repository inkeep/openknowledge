import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { deepActiveElement } from '@/lib/focus-return';
import { BRAIN_NOTE_TEXT } from './brain-window.test-helper';
import {
  openPaneDocument,
  openPaneWindow,
  paneButton,
  paneUnit,
  runPaneCommand,
  textBeforeTheCaret,
} from './pane-window.test-helper';

test('in a narrow window showing another pane, a palette command that acts on the page or its files shows the editor and does it', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  const editor = paneUnit('editor');
  await expect.element(editor).toBeVisible();
  await page.viewport(700, 900);
  await paneButton('Terminal').click();
  await expect.element(editor).not.toBeVisible();

  await runPaneCommand('Rename', 'rename');
  const filename = page.getByRole('textbox', { name: /^rename note\.md$/i });
  await expect.element(filename).toBeVisible();
  await expect.poll(() => deepActiveElement()).toBe(filename.element());
  await expect.element(editor).toBeVisible();
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'true');
  await userEvent.keyboard('{Escape}');

  await paneButton('Agents').click();
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'false');
  await runPaneCommand('Show hidden files', 'toggle-show-hidden-files');
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'true');
  await page.viewport(1600, 900);
  await page.getByRole('button', { name: 'Tree view options' }).click();
  await expect.element(page.getByTestId('tree-options-show-hidden-files')).toBeChecked();
});

const noteRow = () => page.getByRole('treeitem', { name: 'note.md', exact: true }).element();

test.each([
  {
    place: 'the cursor in the page',
    goThere: () => {},
    cameBack: () => expect.poll(textBeforeTheCaret).toMatch(/1$/),
  },
  {
    place: 'the row in the file list',
    goThere: () => {
      const row = noteRow();
      if (row instanceof HTMLElement) row.focus();
    },
    cameBack: () => expect.poll(deepActiveElement).toBe(noteRow()),
  },
])(
  'Escape on a name started from the palette by keyboard leads back to $place',
  async ({ goThere, cameBack }) => {
    await openPaneWindow();
    await page.getByRole('treeitem', { name: 'note.md', exact: true }).dblClick();
    await page.getByText(BRAIN_NOTE_TEXT, { exact: true }).click({ position: { x: 40, y: 5 } });
    await userEvent.keyboard('1');
    await expect.poll(textBeforeTheCaret).toMatch(/1$/);
    goThere();

    await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
    const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
    await expect.element(palette.getByRole('combobox')).toHaveFocus();
    await userEvent.keyboard('Rename');
    await expect
      .element(page.getByTestId('command-palette-rename'))
      .toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{Enter}');
    const filename = page.getByRole('textbox', { name: 'Rename note.md', exact: true });
    await expect.element(filename).toBeVisible();
    await expect.poll(deepActiveElement).toBe(filename.element());
    await expect.element(palette).not.toBeInTheDocument();
    await userEvent.keyboard('{Escape}');

    await cameBack();
  },
);
