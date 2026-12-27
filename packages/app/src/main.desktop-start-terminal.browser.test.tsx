import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { setupBridge } from '@/cloud-web/desktop-window/first-run-setup.test-helper';
import {
  installStartingDesktopWindow,
  signedInToAWorkspace,
} from '@/cloud-web/desktop-window/starting-desktop-window.test-helper';
import { openMainPage } from '@/test-utils/open-main-page.test-helper';

vi.mock('@/cloud-web/desktop-window/terminal-window-page', () => ({
  TerminalWindowPage: () => 'The terminal',
}));

test('a terminal window never asks for the setup that is owed', async () => {
  const setup = setupBridge();
  const { endpoint } = installStartingDesktopWindow({
    windowKind: 'terminal',
    prepare: signedInToAWorkspace,
    members: { mcpWiring: setup.mcpWiring },
  });
  await openMainPage(endpoint);
  await expect.element(page.getByText('The terminal')).toBeVisible();
  expect(setup.readySignals()).toBe(0);
  expect(document.querySelector('[data-first-run-setup]')).toBeNull();
});
