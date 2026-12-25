import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { act } from '@testing-library/react';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openTwoBrainsAndHome } from './two-brains-and-home.test-helper';

const NO_CHATS = { p: { threads: [] }, q: { threads: [] }, home: { threads: [] } };

test("the menu's Report a bug, Send feedback and New brain open their dialogs while the window cannot reach its Cloud brain", async () => {
  const window = await openTwoBrainsAndHome(NO_CHATS, { start: 'q', pInCloud: true });
  const { endpoint, sendMenuAction } = window.desktop;
  endpoint.answerCloud('brains.server.get', () => endpoint.stateAnswer('cloud_unreachable'));
  Object.assign(globalThis.window.okDesktop ?? {}, {
    fs: { defaultProjectsRoot: async () => '/Users/ada/Documents' },
    integrations: {
      status: async () => ({
        available: true,
        editors: [],
        path: { shellDetected: false, rcFilesToTouch: [], state: 'not-installed' },
        detectedEditorIds: [],
      }),
    },
    project: { recordCreateNewBannerShown: async () => undefined },
  } as unknown as Partial<OkDesktopBridge>);
  await window.navigate('p');
  const retrying = page.getByRole('dialog', {
    name: "Can't reach the cloud. Retrying automatically.",
  });
  await expect.element(retrying).toBeVisible();

  for (const { action, name } of [
    { action: 'report-bug', name: 'Report a bug' },
    { action: 'send-feedback', name: 'How do you like OpenKnowledge?' },
    { action: 'new-project', name: 'Create new brain' },
  ] as const) {
    act(() => sendMenuAction(action));
    const dialog = page.getByRole('dialog', { name, exact: true });
    await expect.element(dialog).toBeVisible();
    await expect.element(retrying).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.element(dialog).not.toBeInTheDocument();
  }
});
