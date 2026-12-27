import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { setupBridge } from '@/cloud-web/desktop-window/first-run-setup.test-helper';
import {
  installStartingDesktopWindow,
  OWN_PAGE,
  pageWaitsForTheAccount,
  signedInToAWorkspace,
  watchWhatThePageSays,
} from '@/cloud-web/desktop-window/starting-desktop-window.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { openMainPage } from '@/test-utils/open-main-page.test-helper';

beforeEach(() => page.viewport(1280, 800));

afterEach(() => queryClient.clear());

test('a signed-in person who owes setup sets up before this computer answers who is signed in, and Finish waits for their own page without a word about another account', async () => {
  const setup = setupBridge();
  const themeReports = vi.fn();
  const answered = Promise.withResolvers<void>();
  const { endpoint } = installStartingDesktopWindow({
    windowKind: 'main',
    prepare: (standIn) => signedInToAWorkspace(standIn, answered.promise),
    members: { mcpWiring: setup.mcpWiring, signalThemeApplied: themeReports },
  });
  endpoint.serve();
  const watch = watchWhatThePageSays();
  const root = await openMainPage(endpoint);
  const dialog = page.getByRole('alertdialog');
  await expect.element(dialog).toBeVisible();
  await expect.poll(() => themeReports.mock.calls.length).toBeGreaterThan(0);

  await userEvent.click(page.getByRole('button', { name: 'Finish setup' }));
  await expect.poll(() => setup.recorded).toEqual(['finish']);
  await expect.element(page.getByRole('button', { name: 'Working' })).toBeVisible();
  await pageWaitsForTheAccount(endpoint);
  expect(root.innerText).toBe('');
  expect(watch.said).toEqual([]);

  answered.resolve();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.poll(() => window.location.pathname).toBe(OWN_PAGE);
  await expect.element(page.getByRole('button', { name: 'Account menu for Sam' })).toBeVisible();
  expect(watch.said).not.toEqual([]);
  expect(watch.ofAnotherAccount()).toEqual([]);
});
