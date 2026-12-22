import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { openCornerWindow } from './corner-stack-window.test-helper';

test('Cancel in the waiting notice cancels the relaunch', async () => {
  const opened = await openCornerWindow();
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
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
  const cancel = tray.getByRole('button', { name: 'Cancel', exact: true });
  await expect.element(cancel).toBeVisible();
  await cancel.click();
  expect(opened.bridge.requests.cancelRelaunch).toBe(1);
});
