import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import {
  openPaneDocument,
  openPaneWindow,
  paneButton,
  paneUnit,
  runPaneCommand,
} from './pane-window.test-helper';

const NARROW = [720, 800] as const;
const WIDE = [1600, 900] as const;

test('one pane at a time in a narrow window keeps the wide pane choices, its own last pane, the Editor button and focus', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  const editor = paneUnit('editor');
  const agents = paneUnit('agents');
  const dock = paneUnit('terminal');
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  const paneNames = () =>
    page
      .getByRole('group', { name: 'Panels', exact: true })
      .getByRole('button')
      .elements()
      .map((button) => button.getAttribute('aria-label'));
  await expect.element(editor).toBeVisible();
  expect(paneNames()).toEqual(['Terminal', 'Agents']);

  await userEvent.keyboard('{Control>}{Backquote}{/Control}');
  await expect.element(input).toBeVisible();
  await input.click();
  await userEvent.keyboard('{Control>}{Backquote}{/Control}');
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await page.viewport(...NARROW);
  await expect.element(editor).toBeVisible();
  await expect.element(dock).not.toBeVisible();
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'true');
  paneButton('Editor').element().focus();
  await expect.element(paneButton('Editor')).toHaveFocus();

  await page.viewport(...WIDE);
  await expect.element(paneButton('Editor')).not.toBeInTheDocument();
  expect(editor.contains(document.activeElement)).toBe(true);
  await paneButton('Terminal').click();
  await expect.element(input).toBeVisible();
  await paneButton('Terminal').click();
  await page.viewport(...NARROW);
  await expect.element(editor).toBeVisible();
  await expect.element(dock).not.toBeVisible();

  await page.viewport(...WIDE);
  await paneButton('Agents').click();
  await expect.element(agents).toBeVisible();
  await expect.element(editor).toBeVisible();
  expect(paneNames()).toEqual(['Terminal', 'Agents']);
  await page.viewport(...NARROW);
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'false');
  expect(paneNames()).toEqual(['Editor', 'Terminal', 'Agents']);
  await expect.element(agents).toBeVisible();
  await expect.element(editor).not.toBeVisible();
  await paneButton('Terminal').click();
  await expect.element(input).toBeVisible();
  await expect.element(editor).not.toBeVisible();
  await expect.element(agents).not.toBeVisible();
  paneButton('Agents').element().focus();

  await page.viewport(...WIDE);
  await expect.element(editor).toBeVisible();
  await expect.element(agents).toBeVisible();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(dock).not.toBeVisible();
  expect(paneNames()).toEqual(['Terminal', 'Agents']);
  await expect.element(paneButton('Agents')).toHaveFocus();
  await page.viewport(...NARROW);
  await expect.element(input).toBeVisible();
  await runPaneCommand('Hide Terminal', 'toggle-terminal');
  await expect.element(editor).toBeVisible();
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(dock).not.toBeVisible();

  await page.viewport(...WIDE);
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(editor).toBeVisible();
});
