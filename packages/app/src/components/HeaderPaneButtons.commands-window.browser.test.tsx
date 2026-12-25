import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import {
  openPaneDocument,
  openPaneWindow,
  paneButton,
  paneUnit,
  runPaneCommand,
} from './pane-window.test-helper';

test('palette commands show, hide, add, move and kill terminals and show and hide Agents beside them, and both buttons follow', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  const dock = paneUnit('terminal');
  const editor = paneUnit('editor');
  const agents = paneUnit('agents');
  const tabs = page.getByRole('tablist', { name: 'Terminal sessions' }).getByRole('tab');

  await runPaneCommand('Show Terminal', 'toggle-terminal');
  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
  await runPaneCommand('Hide Terminal', 'toggle-terminal');
  await expect.element(dock).not.toBeVisible();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await runPaneCommand('New Terminal', 'new-terminal');
  await expect.element(dock).toBeVisible();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => tabs.elements().length).toBe(2);

  await runPaneCommand('Move Terminal to right', 'move-terminal');
  await expect
    .poll(() => dock.getBoundingClientRect().left >= editor.getBoundingClientRect().right)
    .toBe(true);
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
  await runPaneCommand('Move Terminal to bottom', 'move-terminal');
  await expect
    .poll(() => dock.getBoundingClientRect().top >= editor.getBoundingClientRect().bottom)
    .toBe(true);
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');

  await runPaneCommand('Show Agents', 'toggle-agent-panel');
  await expect.element(agents).toBeVisible();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  await paneButton('Agents').click();
  await expect.element(agents).not.toBeVisible();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'false');
  await runPaneCommand('Show Agents', 'toggle-agent-panel');
  await expect.element(agents).toBeVisible();
  await runPaneCommand('Hide Agents', 'toggle-agent-panel');
  await expect.element(agents).not.toBeVisible();
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');

  for (const count of [1, 0]) {
    await runPaneCommand('Kill Terminal', 'kill-terminal');
    await expect.poll(() => tabs.elements().length).toBe(count);
    await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', String(count > 0));
  }
});
