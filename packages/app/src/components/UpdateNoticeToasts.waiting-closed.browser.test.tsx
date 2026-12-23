import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { hostPageUpdateOffer } from '@/lib/page-update-offer';
import { openCornerWindow } from './corner-stack-window.test-helper';

test('after the waiting notice is closed, the card left behind says the update will install and cancels it, also while About offers the update', async () => {
  const opened = await openCornerWindow();
  const leaveAbout = hostPageUpdateOffer();
  onTestFinished(leaveAbout);
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  opened.bridge.updateEvents.downloaded({ version: '9.9.9' });
  opened.bridge.updateEvents.waitingForAgents({
    version: '9.9.9',
    phase: 'waiting',
    chats: [
      {
        threadId: 'x',
        title: 'Some chat',
        why: 'working',
        brain: { kind: 'folder', projectId: 'elsewhere' },
      },
    ],
  });
  const waiting = tray
    .getByRole('dialog')
    .filter({ hasText: 'Update installs when your agents finish' });
  await waiting.getByRole('button', { name: 'Close toast', exact: true }).click();

  await expect
    .element(tray.getByText('Installs when your agents finish.', { exact: true }))
    .toBeVisible();
  await tray.getByRole('button', { name: 'Cancel update', exact: true }).click();
  expect(opened.bridge.requests.cancelRelaunch).toBe(1);
  expect(opened.bridge.requests.dismissDownloaded).toEqual([]);

  leaveAbout();
  opened.bridge.updateEvents.waitingForAgents({ version: '9.9.9', phase: 'ended', chats: [] });
  await expect.element(tray.getByText('Relaunch to finish.', { exact: true })).toBeVisible();
  await expect
    .element(tray.getByRole('button', { name: 'Cancel update', exact: true }))
    .not.toBeInTheDocument();
});
