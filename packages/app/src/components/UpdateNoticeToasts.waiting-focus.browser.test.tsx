import type { OkUpdateRelaunchResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { getShownBrain } from '@/lib/brain-scope';
import { CORNER_CHAT_THREAD, openCornerWindow } from './corner-stack-window.test-helper';

test('a chat that finishes while its row has keyboard focus hands focus to the next row, then to the card', async () => {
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
  const brain = { kind: 'folder', projectId: shown.brain.brainId } as const;
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  opened.bridge.updateEvents.downloaded({ version: '9.9.9' });
  await tray.getByRole('button', { name: 'Relaunch', exact: true }).click();

  const first = { threadId: CORNER_CHAT_THREAD.threadId, title: 'Corner chat', brain };
  const second = { threadId: 'second-chat', title: 'Second chat', brain };
  opened.bridge.updateEvents.waitingForAgents({
    version: '9.9.9',
    phase: 'waiting',
    chats: [
      { ...first, why: 'working' },
      { ...second, why: 'working' },
    ],
  });
  const card = tray
    .getByRole('dialog')
    .filter({ hasText: 'Update installs when your agents finish' });
  const firstRow = card.getByRole('button', { name: /Corner chat/ });
  const secondRow = card.getByRole('button', { name: /Second chat/ });
  await expect.element(secondRow).toBeVisible();
  firstRow.element().focus();
  await expect.element(firstRow).toHaveFocus();

  opened.bridge.updateEvents.waitingForAgents({
    version: '9.9.9',
    phase: 'waiting',
    chats: [{ ...second, why: 'working' }],
  });
  await expect.element(firstRow).not.toBeInTheDocument();
  await expect.element(secondRow).toHaveFocus();

  opened.bridge.updateEvents.waitingForAgents({
    version: '9.9.9',
    phase: 'waiting',
    chats: [
      {
        threadId: 'elsewhere',
        title: 'Elsewhere',
        why: 'working',
        brain: { kind: 'folder', projectId: 'another-brain' },
      },
    ],
  });
  await expect.element(secondRow).not.toBeInTheDocument();
  await expect.element(card.getByText('Elsewhere', { exact: true })).toBeVisible();
  await expect.element(card).toHaveFocus();
});
