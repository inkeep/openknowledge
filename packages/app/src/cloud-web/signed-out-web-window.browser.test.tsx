import {
  broadcastAccountSignOut,
  broadcastAccountSignOutSettled,
} from '@inkeep/openknowledge-core/cloud-constants';
import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { registerBrainSessionRecovery } from '@/lib/brain-session-ended';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import {
  endShellAccountSession,
  recheckShellAccountSession,
  watchSamePersonReturn,
  watchShellAccountSignOut,
} from './shell-data';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanupCloudWeb();
  startPageSessionAfresh();
});

test('a window on a brain that is not available signs out when another window does', async () => {
  const { fake } = renderCloudWebAt('/acme/gone/', { workspaces: [ACME], brains: [] });
  onTestFinished(watchShellAccountSignOut());
  await screen.findByRole('heading', { name: "This brain isn't available" });
  fake.account = null;

  act(() => {
    broadcastAccountSignOut();
    broadcastAccountSignOutSettled(true);
  });

  expect(await screen.findByText("You're signed out")).toBeVisible();
});

test('a window loads again when its person comes back to it signed in, only once it was signed out and not for somebody else', async () => {
  const navigations = catchPageNavigations();
  onTestFinished(watchSamePersonReturn());
  const { fake, shownAt } = renderCloudWebAt('/acme', { workspaces: [ACME], brains: [] });
  await shownAt('/acme');
  await expect.poll(recheckShellAccountSession).toBe('alive');
  window.dispatchEvent(new Event('focus'));
  await expect.poll(recheckShellAccountSession).toBe('alive');
  act(() => endShellAccountSession());
  await screen.findByText("You're signed out");
  const save = vi.fn(async () => {});
  onTestFinished(registerBrainSessionRecovery({ save, resume: () => {} }));

  fake.account = { ...SETTINGS_API_ACCOUNT, id: 'usr_grace' };
  window.dispatchEvent(new Event('focus'));
  expect(await recheckShellAccountSession()).toBe('unknown');
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(save).not.toHaveBeenCalled();
  expect(navigations).toEqual([]);

  fake.account = SETTINGS_API_ACCOUNT;
  window.dispatchEvent(new Event('focus'));
  await expect.poll(() => navigations.map((to) => to.navigationType)).toEqual(['reload']);
});

test('a signed-out window that never learned whose it is stays signed out whoever signs in', async () => {
  const navigations = catchPageNavigations();
  const { fake } = renderCloudWebAt('/acme', { account: null, workspaces: [ACME], brains: [] });
  await screen.findByText("You're signed out");
  const save = vi.fn(async () => {});
  onTestFinished(registerBrainSessionRecovery({ save, resume: () => {} }));
  onTestFinished(watchSamePersonReturn());

  fake.account = SETTINGS_API_ACCOUNT;
  window.dispatchEvent(new Event('focus'));
  await configuredClients().session.read(new AbortController().signal);
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(save).not.toHaveBeenCalled();
  expect(navigations).toEqual([]);
  expect(screen.getByText("You're signed out")).toBeVisible();
});
