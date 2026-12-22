import type { OkUpdateRelaunchResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { enterBrain, getShownBrain } from '@/lib/brain-scope';
import { CORNER_CHAT_THREAD, openCornerWindow } from './corner-stack-window.test-helper';

test("a held relaunch's chat rows follow the brain the window shows after an in-place switch", async () => {
  const opened = await openCornerWindow({
    thread: CORNER_CHAT_THREAD,
    answers: {
      relaunchNow: async (): Promise<OkUpdateRelaunchResult> => ({
        ok: true,
        status: 'waiting-for-agents',
      }),
    },
  });
  const shownAtStart = getShownBrain();
  if (shownAtStart?.kind !== 'local') throw new Error('The window should show a local brain');
  const otherBrainId = parseDeviceBrainId('another-brain');
  if (otherBrainId === undefined) throw new Error('The other brain needs an id');
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  opened.bridge.updateEvents.downloaded({ version: '9.9.9' });
  await tray.getByRole('button', { name: 'Relaunch', exact: true }).click();
  opened.bridge.updateEvents.waitingForAgents({
    version: '9.9.9',
    phase: 'waiting',
    chats: [
      {
        threadId: CORNER_CHAT_THREAD.threadId,
        title: 'Corner chat',
        why: 'working',
        brain: { kind: 'folder', projectId: shownAtStart.brain.brainId },
      },
      {
        threadId: 'other-1',
        title: 'Needs an answer',
        why: 'needs-you',
        brain: { kind: 'folder', projectId: otherBrainId },
      },
    ],
  });
  const card = tray
    .getByRole('dialog')
    .filter({ hasText: 'Update installs when your agents finish' });
  await expect.element(card.getByRole('button', { name: /Corner chat/ })).toBeVisible();
  await expect
    .element(card.getByRole('button', { name: /Needs an answer/ }))
    .not.toBeInTheDocument();

  enterBrain({
    brain: { ...shownAtStart.brain, brainId: otherBrainId },
    server: shownAtStart.server,
  });

  await expect.element(card.getByRole('button', { name: /Needs an answer/ })).toBeVisible();
  await expect.element(card.getByText('Corner chat', { exact: true })).toBeVisible();
  await expect.element(card.getByRole('button', { name: /Corner chat/ })).not.toBeInTheDocument();

  enterBrain({ brain: shownAtStart.brain, server: shownAtStart.server });

  await expect.element(card.getByRole('button', { name: /Corner chat/ })).toBeVisible();
  await expect
    .element(card.getByRole('button', { name: /Needs an answer/ }))
    .not.toBeInTheDocument();
});
