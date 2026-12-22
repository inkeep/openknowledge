import { act, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { testUploadClient } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  createCloudUploadQueue,
  hasPendingCloudUploads,
} from '@/editor/image-upload/cloud-upload-queue';
import { brainScopeFromPath, getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import type { SettingsApiBrainSeed } from '@/lib/data/settings-api.test-helper';
import { resetLeaveRequestsForTests } from '@/lib/leave-requests';
import { closeShell, LAUNCH, openShellAt } from './shell-notification-toasts.test-helper';

const SEARCH_NAME = /^Search(\s|$)/;

const PATH = '/acme/launch/';

afterEach(resetLeaveRequestsForTests);

afterEach(async () => {
  try {
    await closeShell();
  } finally {
    act(() => switchBrainScope(getBrainScope()));
  }
});

async function openBrainWhileUploading(moreBrains: readonly SettingsApiBrainSeed[] = []) {
  await page.viewport(1280, 800);
  const runnerUrl = location.href;
  history.replaceState(history.state, '', PATH);
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
  act(() => switchBrainScope(brainScopeFromPath(PATH)));
  const network = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    return url.pathname.endsWith(`/v1/brains/${LAUNCH.brainId}/search`)
      ? Promise.resolve(Response.json({ items: [] }))
      : network(input, init);
  });
  const shell = await openShellAt(PATH, moreBrains);
  await waitFor(() => expect(shell.router.state.status).toBe('idle'));

  const response = Promise.withResolvers<Response>();
  let uploadRequested = false;
  const queue = createCloudUploadQueue({
    client: testUploadClient(() => {
      uploadRequested = true;
      return response.promise;
    }),
  });
  __resetCloudUploadQueueForTests(queue);
  const upload = queue.enqueue(new File(['image'], 'photo.png', { type: 'image/png' }), {
    parentPath: 'notes.md',
  });
  onTestFinished(async () => {
    upload.cancel();
    response.resolve(new Response(null, { status: 503 }));
    await upload.settled;
    __resetCloudUploadQueueForTests();
  });
  await waitFor(() => expect(uploadRequested).toBe(true));
  return { shell, prompt: page.getByTestId('sync-status-leave-request') };
}

async function chooseThemeWhileUploading() {
  const opened = await openBrainWhileUploading();
  const search = page.getByRole('banner').getByRole('button', { name: SEARCH_NAME });
  await expect.element(search).toBeEnabled();
  await search.click();
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await palette.getByRole('combobox').fill('theme');
  await palette.getByRole('option', { name: /Theme.*You › Appearance and editing/ }).click();
  await expect.element(palette).not.toBeInTheDocument();
  return opened;
}

test('choosing a setting outside the brain while an upload runs asks first, and Keep uploading stays in the brain', async () => {
  const { shell, prompt } = await chooseThemeWhileUploading();

  await prompt.getByRole('button', { name: 'Keep uploading' }).click();

  await expect.element(prompt).not.toBeInTheDocument();
  expect(shell.router.state.location.pathname).toBe(PATH);
  expect(hasPendingCloudUploads()).toBe(true);
});

test('choosing a setting outside the brain and stopping the uploads opens its page with the setting', async () => {
  const { shell, prompt } = await chooseThemeWhileUploading();

  await prompt.getByRole('button', { name: 'Switch and stop uploads' }).click();

  await waitFor(() => expect(shell.router.state.location.pathname).toBe('/~/account'));
  expect(hasPendingCloudUploads()).toBe(false);
  expect(await screen.findByRole('radiogroup', { name: 'Theme' })).toBeVisible();
});

test('switching to a guest workspace while an upload runs asks first, then opens it once the uploads stop', async () => {
  const { shell, prompt } = await openBrainWhileUploading([
    {
      brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c64',
      workspaceId: 'ws_review',
      guestWorkspace: { workspaceId: 'ws_review', alias: 'review-crew', name: 'Review Crew' },
      alias: 'plans',
      name: 'Plans',
      role: 'viewer',
    },
  ]);
  await page.getByRole('button', { name: 'Workspace sidebar', expanded: false }).click();
  const pickGuestWorkspace = async () => {
    await page.getByRole('button', { name: /^Workspace: Acme\./ }).click();
    await page.getByRole('menuitem', { name: /Review Crew/ }).click();
  };

  await pickGuestWorkspace();
  await prompt.getByRole('button', { name: 'Keep uploading' }).click();
  await expect.element(prompt).not.toBeInTheDocument();
  expect(shell.router.state.location.pathname).toBe(PATH);
  expect(hasPendingCloudUploads()).toBe(true);

  await pickGuestWorkspace();
  await prompt.getByRole('button', { name: 'Switch and stop uploads' }).click();
  await waitFor(() => expect(shell.router.state.location.pathname).toBe('/review-crew'));
  expect(hasPendingCloudUploads()).toBe(false);
});
