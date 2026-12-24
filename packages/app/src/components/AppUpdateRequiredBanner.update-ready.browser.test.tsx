import type { OkUpdateRelaunchResult } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { AppUpdateRequiredBanner } from '@/components/AppUpdateRequiredBanner';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import type { ShownSyncStatus } from '@/lib/sync-status';
import { installUpdateNoticesBridge, resetUpdateNoticesForTests } from '@/lib/update-notices-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ConnectingBanner } from './ConnectingBanner';
import {
  BannerToaster,
  closeBannerToasts,
  settleBannerToasts,
} from './header-banner-toast.test-helper';
import { SyncStatusIndicator } from './SyncStatusDot';
import { UpdateNoticeToasts } from './UpdateNoticeToasts';
import { shownNoticeCards } from './ui/base-toast.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    collabUrl: 'wss://ok.example.com/collab',
    collabTerminal: false,
    collabLastError: null,
    retryCollab: () => {},
  }),
  useOpenBlobRunner: () => null,
}));

const CLOUD_ABOUT = {
  productName: 'OpenKnowledge Cloud',
  version: '0.89.7-cloud.14000',
  releaseNotesUrl: 'https://example.test/notes',
  updateChecks: 'available',
  syncPausedForUpdate: [],
} as const;

afterEach(async () => {
  await closeBannerToasts();
  resetUpdateNoticesForTests();
  resetAppUpdateRequiredForTests();
  switchBrainScope({ brainPath: null });
});

test('the required-update notice offers Update until an update is downloaded, then Relaunch, and the ready-to-install toast does not stack on it', async () => {
  const relaunch = Promise.withResolvers<OkUpdateRelaunchResult>();
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: {
      stateQuery: () => ({ channel: 'cloud', schemaIncompatibility: null, about: CLOUD_ABOUT }),
      checkNow: () => {},
      relaunchNow: () => relaunch.promise,
    },
  });
  installUpdateNoticesBridge();
  reportAppUpdateRequired({ source: 'client-outdated', appVersion: CLOUD_ABOUT.version });
  await act(async () => {
    renderWithI18n(
      <>
        <BannerToaster />
        <UpdateNoticeToasts />
        <AppUpdateRequiredBanner />
      </>,
    );
  });

  const banner = await screen.findByTestId('app-update-required-banner');
  expect(
    within(banner).getByText(
      "This version can't save to the cloud anymore. Update to keep working.",
    ),
  ).toBeVisible();
  expect(await within(banner).findByRole('button', { name: 'Update' })).toBeVisible();
  expect(within(banner).queryByRole('link', { name: 'Download' })).toBeNull();
  expect(within(banner).queryByRole('button', { name: 'Check for updates' })).toBeNull();

  await userEvent.click(within(banner).getByRole('button', { name: 'Update' }));
  expect(bridge.requests.checkNowReports).toEqual(['page']);

  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  await settleBannerToasts();

  expect(await within(banner).findByRole('button', { name: 'Relaunch' })).toBeVisible();
  expect(within(banner).queryByRole('button', { name: 'Update' })).toBeNull();
  expect(screen.queryByText('Version 9.9.9 is ready')).toBeNull();

  await userEvent.click(within(banner).getByRole('button', { name: 'Relaunch' }));
  expect(bridge.requests.relaunchNow).toBe(1);
  expect(await screen.findByText('Relaunching to update…')).toBeVisible();
  expect(within(banner).getByRole('button', { name: 'Relaunch' })).toBeVisible();

  act(() => bridge.updateEvents.fetchingLatest({ version: '9.9.9' }));
  expect(await screen.findByText('Getting the latest version…')).toBeVisible();
  expect(within(banner).getByRole('button', { name: 'Relaunch' })).toBeVisible();
  expect(within(banner).queryByRole('button', { name: 'Update' })).toBeNull();

  act(() => bridge.updateEvents.relaunching({ version: '9.9.9' }));
  await act(async () => relaunch.resolve({ ok: true, status: 'installing' }));
  await settleBannerToasts();
  expect(shownNoticeCards().map((card) => card.textContent)).toContainEqual(
    expect.stringContaining('Relaunching to update…'),
  );
  expect(within(banner).getByRole('button', { name: 'Relaunch' })).toBeVisible();
});

test('a window that leaves a Cloud brain for one on this computer drops the required-update notice and offers the downloaded update instead', async () => {
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: {
      stateQuery: () => ({ channel: 'cloud', schemaIncompatibility: null, about: CLOUD_ABOUT }),
    },
  });
  installUpdateNoticesBridge();
  const server = parseCloudServer('https://ok.example.com');
  const cloudBrainId = parseCloudBrainId('12345678-1234-4234-8234-123456789012');
  const deviceBrainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  if (server === undefined || cloudBrainId === undefined || deviceBrainId === undefined)
    throw new Error('a fixture value was refused');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'account-a' },
      workspaceId: 'w',
      brainId: cloudBrainId,
    },
    name: 'Cloud brain',
  });
  reportAppUpdateRequired({ source: 'client-outdated', appVersion: CLOUD_ABOUT.version });
  await act(async () => {
    renderWithI18n(
      <>
        <BannerToaster />
        <UpdateNoticeToasts />
        <ConnectingBanner />
      </>,
    );
  });
  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  const banner = await screen.findByTestId('app-update-required-banner');
  expect(await within(banner).findByRole('button', { name: 'Relaunch' })).toBeVisible();
  await settleBannerToasts();
  expect(screen.queryByText('Version 9.9.9 is ready')).toBeNull();

  act(() =>
    enterBrain({
      brain: { host: 'device', brainId: deviceBrainId },
      server: 'http://127.0.0.1:45123',
    }),
  );

  expect(await screen.findByText('Version 9.9.9 is ready')).toBeVisible();
  await waitFor(() => expect(screen.queryByTestId('app-update-required-banner')).toBeNull());
});

test('an open Cloud brain, whose sync dot shows the required-update notice, offers Relaunch once, and the downloaded update shows again when that notice goes', async () => {
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: {
      stateQuery: () => ({ channel: 'cloud', schemaIncompatibility: null, about: CLOUD_ABOUT }),
    },
  });
  installUpdateNoticesBridge();
  reportAppUpdateRequired({ source: 'client-outdated', appVersion: CLOUD_ABOUT.version });
  const openBrain = (issues: readonly ShownSyncStatus[]) => (
    <>
      <BannerToaster />
      <UpdateNoticeToasts />
      <SyncStatusIndicator issues={issues} brain="cloud" />
    </>
  );
  const view = renderWithI18n(openBrain([{ kind: 'update-required' }]));
  const required = await screen.findByRole('dialog', {
    name: "This version can't save to the cloud anymore",
  });
  act(() => bridge.updateEvents.downloaded({ version: '9.9.9' }));
  expect(await within(required).findByRole('button', { name: 'Relaunch' })).toBeVisible();
  await settleBannerToasts();
  expect(screen.getAllByRole('button', { name: 'Relaunch' })).toHaveLength(1);
  expect(screen.queryByText('Version 9.9.9 is ready')).toBeNull();

  view.rerender(openBrain([]));

  expect(await screen.findByText('Version 9.9.9 is ready')).toBeVisible();
});
