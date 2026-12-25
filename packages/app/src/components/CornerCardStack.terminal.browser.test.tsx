import type { OkUpdateRelaunchResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { act } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getShownBrain } from '@/lib/brain-scope';
import { CORNER_CHAT_THREAD, openCornerWindow } from './corner-stack-window.test-helper';
import { paneButton, paneUnit } from './pane-window.test-helper';

test('the corner card and an update toast stay in place and usable while the terminal moves and a chat opens, and the terminal has its corner back once the card is closed', async () => {
  const relaunch = Promise.withResolvers<OkUpdateRelaunchResult>();
  const { bridge, sendMenuAction } = await openCornerWindow({
    feedback: true,
    terminal: true,
    thread: CORNER_CHAT_THREAD,
    answers: { relaunchNow: () => relaunch.promise },
  });
  const shown = getShownBrain();
  if (shown?.kind !== 'local') throw new Error('The window should show a local brain');
  const card = page.getByRole('region', { name: 'Share feedback', exact: true });
  await paneButton('Terminal').click();
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(input).toBeVisible();
  await input.click();
  await expect.element(input).toHaveFocus();

  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  const ready = tray.getByRole('dialog').filter({ hasText: 'Version 9.9.9 is ready' });
  await expect.element(ready).toBeVisible();
  await expect.element(input).toHaveFocus();
  await ready.getByRole('button', { name: 'Relaunch', exact: true }).click();
  const relaunching = tray.getByRole('dialog').filter({ hasText: 'Relaunching to update…' });
  await expect.element(relaunching).toBeVisible();
  const cardAtFirst = card.element();
  const toastAtFirst = relaunching.element();
  expect(toastAtFirst.getBoundingClientRect().left).toBeGreaterThanOrEqual(
    cardAtFirst.getBoundingClientRect().right,
  );

  let clicked: Node | null = null;
  const record = (event: MouseEvent) => {
    if (event.isTrusted && event.target instanceof Node) clicked = event.target;
  };
  document.addEventListener('click', record, true);
  onTestFinished(() => document.removeEventListener('click', record, true));
  const clickAt = async (x: number, y: number) => {
    clicked = null;
    await userEvent.pointer({ keys: '[MouseLeft]', coords: { x, y } });
    return clicked;
  };

  const terminal = paneUnit('terminal');
  const editor = paneUnit('editor');
  const terminalCorner = () => {
    const { left, bottom } = terminal.getBoundingClientRect();
    return [Math.ceil(left) + 16, Math.floor(bottom) - 16] as const;
  };
  await expect
    .poll(() => terminal.getBoundingClientRect().top >= editor.getBoundingClientRect().bottom)
    .toBe(true);
  expect(
    card.element().contains(await clickAt(...terminalCorner())),
    'the card over the terminal',
  ).toBe(true);
  const { top, left } = card.element().getBoundingClientRect();
  const above = await clickAt(left + 60, top - 8);
  expect(above).not.toBeNull();
  expect(
    page.getByRole('region', { name: 'Updates and feedback' }).element().contains(above),
    'the space above the card',
  ).toBe(false);

  sendMenuAction('move-terminal');
  await expect
    .poll(() => terminal.getBoundingClientRect().left >= editor.getBoundingClientRect().right)
    .toBe(true);
  await card.getByRole('radio', { name: 'Good', exact: true }).click();
  sendMenuAction('move-terminal');
  await expect
    .poll(() => terminal.getBoundingClientRect().top >= editor.getBoundingClientRect().bottom)
    .toBe(true);
  expect(card.element()).toBe(cardAtFirst);
  expect(relaunching.element()).toBe(toastAtFirst);

  await act(async () => relaunch.resolve({ ok: true, status: 'waiting-for-agents' }));
  act(() =>
    bridge.updateEvents.waitingForAgents({
      version: '9.9.9',
      phase: 'waiting',
      chats: [
        {
          threadId: CORNER_CHAT_THREAD.threadId,
          title: 'Corner chat',
          why: 'working',
          brain: { kind: 'folder', projectId: shown.brain.brainId },
        },
      ],
    }),
  );
  await tray.getByRole('button', { name: /Corner chat/ }).click();
  await expect
    .element(page.getByRole('textbox', { name: 'Message Codex', exact: true }))
    .toBeVisible();
  await expect
    .element(
      tray.getByRole('dialog').filter({ hasText: 'Update installs when your agents finish' }),
    )
    .toBeVisible();

  await page.viewport(700, 900);
  await expect
    .poll(() => {
      const chat = paneUnit('agents').getBoundingClientRect();
      const { left, bottom } = card.element().getBoundingClientRect();
      return chat.left <= left + 60 && chat.bottom >= bottom;
    })
    .toBe(true);
  await card.getByRole('radio', { name: 'Not great', exact: true }).click();
  await expect.element(card.getByRole('radio', { name: 'Not great', exact: true })).toBeChecked();
  await paneButton('Terminal').click();
  await expect.element(input).toBeVisible();
  await card.getByRole('button', { name: 'Close', exact: true }).click();
  await expect.element(card).not.toBeInTheDocument();
  expect(
    terminal.contains(await clickAt(...terminalCorner())),
    'the terminal under the closed card',
  ).toBe(true);
});
