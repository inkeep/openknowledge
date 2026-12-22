import type { OkUpdateRelaunchResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getShownBrain } from '@/lib/brain-scope';
import { CORNER_CHAT_THREAD, openCornerWindow, tabStops } from './corner-stack-window.test-helper';

test('a held relaunch lists the working chats, opens one, relaunches now from the keyboard and ends back at the ready card', async () => {
  const opened = await openCornerWindow({
    thread: CORNER_CHAT_THREAD,
    answers: {
      relaunchNow: async (): Promise<OkUpdateRelaunchResult> => ({
        ok: true,
        status: 'waiting-for-agents',
      }),
    },
  });
  const shown = getShownBrain();
  if (shown?.kind !== 'local') throw new Error('The window should show a local brain');
  const BRAIN_ID = shown.brain.brainId;
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  opened.bridge.updateEvents.downloaded({ version: '9.9.9' });
  await expect.element(tray.getByText('Version 9.9.9 is ready')).toBeVisible();
  await tray.getByRole('button', { name: 'Relaunch', exact: true }).click();
  expect(opened.bridge.requests.relaunchNowOptions).toEqual([undefined]);

  opened.bridge.updateEvents.waitingForAgents({
    version: '9.9.9',
    phase: 'waiting',
    chats: [
      {
        threadId: CORNER_CHAT_THREAD.threadId,
        title: 'Corner chat',
        why: 'working',
        brain: { kind: 'folder', projectId: BRAIN_ID },
      },
      {
        threadId: 'other-1',
        title: 'Needs an answer',
        why: 'needs-you',
        brain: { kind: 'folder', projectId: 'another-brain' },
      },
      {
        threadId: 'other-2',
        title: 'Test run',
        why: 'background-command',
        brain: { kind: 'folder', projectId: 'another-brain' },
      },
    ],
  });
  const card = tray
    .getByRole('dialog')
    .filter({ hasText: 'Update installs when your agents finish' });
  await expect.element(card).toBeVisible();
  expect(opened.bridge.requests.relaunchNow).toBe(1);
  await expect.element(tray.getByText("Couldn't", { exact: false })).not.toBeInTheDocument();
  await expect.element(card.getByText('Working', { exact: true })).toBeVisible();
  await expect.element(card.getByText('Waiting on you', { exact: true })).toBeVisible();
  await expect
    .element(card.getByText('Running a background command', { exact: true }))
    .toBeVisible();
  await expect.element(card.getByRole('button', { name: /Corner chat/ })).toBeVisible();
  await expect
    .element(card.getByRole('button', { name: /Needs an answer/ }))
    .not.toBeInTheDocument();
  await page.screenshot({ path: 'test-results/update-waiting-notice.png' });

  opened.bridge.updateEvents.waitingForAgents({
    version: '9.9.9',
    phase: 'waiting',
    chats: [
      {
        threadId: CORNER_CHAT_THREAD.threadId,
        title: 'Corner chat',
        why: 'working',
        brain: { kind: 'folder', projectId: BRAIN_ID },
      },
      {
        threadId: 'other-1',
        title: 'Needs an answer',
        why: 'needs-you',
        brain: { kind: 'folder', projectId: 'another-brain' },
      },
    ],
  });
  await expect
    .element(card.getByText('Running a background command', { exact: true }))
    .not.toBeInTheDocument();
  await expect.element(card.getByText('Waiting on you', { exact: true })).toBeVisible();
  await expect.element(card.getByRole('button', { name: /Corner chat/ })).toBeVisible();

  await card.getByRole('button', { name: /Corner chat/ }).click();
  await expect
    .element(page.getByRole('textbox', { name: 'Message Codex', exact: true }))
    .toBeVisible();

  const relaunchNow = card.getByRole('button', { name: 'Relaunch now', exact: true });
  const cancel = card.getByRole('button', { name: 'Cancel', exact: true });
  await expect.element(cancel).toBeVisible();
  const reached = new Set<string>();
  for (
    let i = 0;
    i <= 2 * tabStops().length && !(reached.has('Relaunch now') && reached.has('Cancel'));
    i += 1
  ) {
    await userEvent.tab();
    const active = document.activeElement;
    if (active !== null && card.element().contains(active)) reached.add(active.textContent ?? '');
  }
  expect(reached).toContain('Relaunch now');
  expect(reached).toContain('Cancel');
  relaunchNow.element().focus();
  await userEvent.keyboard('{Enter}');
  expect(opened.bridge.requests.relaunchNowOptions.at(-1)).toEqual({ agents: 'stop' });

  opened.bridge.updateEvents.waitingForAgents({ version: '9.9.9', phase: 'stopping', chats: [] });
  const stopping = tray.getByRole('dialog').filter({ hasText: 'Stopping agents…' });
  await expect.element(stopping).toBeVisible();
  await expect.element(card).not.toBeInTheDocument();
  expect(
    stopping
      .getByRole('button')
      .elements()
      .map((el) => el.getAttribute('aria-label') ?? el.textContent),
  ).not.toContain('Relaunch now');

  opened.bridge.updateEvents.waitingForAgents({ version: '9.9.9', phase: 'ended', chats: [] });
  await expect.element(stopping).not.toBeInTheDocument();
  await expect.element(tray.getByText('Version 9.9.9 is ready')).toBeVisible();
});
