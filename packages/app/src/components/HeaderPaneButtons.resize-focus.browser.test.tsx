import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { requestDockPaneMove } from '@/lib/dock-move-requests';
import { paneVisibilityStore } from '@/lib/pane-visibility-store';
import { settleAnimations } from '../../tests/foundation/theme-contrast.test-helper';
import { openPaneDocument, openPaneWindow, paneButton, paneUnit } from './pane-window.test-helper';

test('a wide layout that brings Terminal back leaves focus in place, and asking for Terminal by button, shortcut or move focuses its input', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  expect(matchMedia('(pointer: fine)').matches).toBe(true);
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  const button = paneButton('Terminal');
  const editor = paneButton('Editor');
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await button.click();
  await expect.element(input).toHaveFocus();

  const widenAndNarrowKeepingFocus = async () => {
    const focused = button.element();
    focused.focus();
    await expect.element(button).toHaveFocus();
    let blurred = false;
    const onBlur = () => {
      blurred = true;
    };
    focused.addEventListener('blur', onBlur);
    await page.viewport(900, 900);
    await expect.element(input).toBeVisible();
    await expect.element(button).toHaveAttribute('aria-pressed', 'true');
    await settleAnimations();
    expect(focused).toHaveFocus();
    await page.viewport(744, 900);
    await expect.element(editor).toHaveAttribute('aria-pressed', 'true');
    await expect.element(button).toHaveAttribute('aria-pressed', 'false');
    expect(focused).toHaveFocus();
    expect(blurred).toBe(false);
    focused.removeEventListener('blur', onBlur);
  };
  const showEditorAlone = async () => {
    await editor.click();
    await expect.element(paneUnit('editor')).toBeVisible();
    await expect.element(button).toHaveAttribute('aria-pressed', 'false');
  };

  await page.viewport(744, 900);
  await showEditorAlone();
  await widenAndNarrowKeepingFocus();
  await userEvent.keyboard('{Enter}');
  await expect.element(input).toBeVisible();
  await expect.element(input).toHaveFocus();

  await showEditorAlone();
  paneVisibilityStore.request('terminal', true, 'user');
  paneVisibilityStore.request('editor', true, 'user');
  await expect.element(paneUnit('editor')).toBeVisible();
  await expect.element(button).toHaveAttribute('aria-pressed', 'false');
  await widenAndNarrowKeepingFocus();
  editor.element().focus();
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard('{Control>}{Backquote}{/Control}');
  await expect.element(input).toBeVisible();
  await expect.element(input).toHaveFocus();

  await showEditorAlone();
  await widenAndNarrowKeepingFocus();
  editor.element().focus();
  await expect.element(editor).toHaveFocus();
  requestDockPaneMove({ pane: 'terminal', side: 'bottom' });
  await expect.element(input).toBeVisible();
  await expect.element(input).toHaveFocus();
});
