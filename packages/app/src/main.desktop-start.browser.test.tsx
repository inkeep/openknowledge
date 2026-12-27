import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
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

test('the watch on a start reports an offer to sign in that shows for one change of the page', async () => {
  const watch = watchWhatThePageSays();
  const offer = document.createElement('button');
  offer.textContent = 'Sign in';
  document.body.append(offer);
  await expect.poll(watch.ofAnotherAccount).toEqual(['Sign in']);
  offer.remove();
  expect(watch.ofAnotherAccount()).toEqual(['Sign in']);
});

test("a signed-in person's start says nothing before this computer answers who is signed in, reports no colors to show the window with, and goes from there to their own page", async () => {
  const setup = setupBridge({ offered: false });
  const themeReports = vi.fn();
  const answered = Promise.withResolvers<void>();
  const { endpoint } = installStartingDesktopWindow({
    windowKind: 'main',
    prepare: (standIn) => signedInToAWorkspace(standIn, answered.promise),
    members: { mcpWiring: setup.mcpWiring, signalThemeApplied: themeReports },
  });
  endpoint.serve();
  const watch = watchWhatThePageSays();
  await openMainPage(endpoint);
  await pageWaitsForTheAccount(endpoint);

  expect(watch.said).toEqual([]);
  expect(themeReports).not.toHaveBeenCalled();

  answered.resolve();
  await expect.poll(() => window.location.pathname).toBe(OWN_PAGE);
  await expect.element(page.getByRole('button', { name: 'Account menu for Sam' })).toBeVisible();
  expect(themeReports).toHaveBeenCalled();
  expect(watch.said).not.toEqual([]);
  expect(watch.ofAnotherAccount()).toEqual([]);
});
