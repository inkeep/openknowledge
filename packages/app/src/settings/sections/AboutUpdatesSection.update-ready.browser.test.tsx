import { QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { UpdateNoticeToasts } from '@/components/UpdateNoticeToasts';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { requestUpdateCheck, takeUpdateCheckRequest } from '@/lib/update-check-request';
import { installUpdateNoticesBridge, resetUpdateNoticesForTests } from '@/lib/update-notices-store';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AboutUpdatesSection } from './AboutUpdatesSection';

function startApp(pausedBrains: () => readonly string[] = () => ['Product Roadmap']) {
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    answers: {
      stateQuery: () => ({
        schemaIncompatibility: null,
        about: {
          productName: 'OpenKnowledge',
          version: '1.3.0',
          releasesUrl: 'https://example.test/releases',
          releaseNotesUrl: 'https://example.test/notes',
          updateChecks: 'available',
          syncPausedForUpdate: pausedBrains(),
        },
      }),
      checkNow: () => {},
      relaunchNow: () => ({ ok: true, status: 'installing' }),
    },
    otherMembers: { platform: 'darwin', cliCommandName: 'openknowledge', appVersion: '1.3.0' },
  });
  installUpdateNoticesBridge();
  onTestFinished(() => {
    resetUpdateNoticesForTests();
    takeUpdateCheckRequest();
  });
  return bridge;
}

async function openAbout() {
  const about = window.okDesktop;
  if (about === undefined) throw new Error('The stand-in installed no bridge.');
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <UpdateNoticeToasts />
      <AboutUpdatesSection bridge={about} open={() => {}} />
    </QueryClientProvider>,
  );
  const notice = await screen.findByRole('group', { name: 'Sync paused for Product Roadmap' });
  return { notice, step: within(notice).getByRole('status') };
}

test('a downloaded update waits for the person to choose Relaunch, and stays offered until then', async () => {
  let pausedBrains = ['Product Roadmap'];
  const bridge = startApp(() => pausedBrains);
  const { notice, step } = await openAbout();
  act(() => {
    bridge.updateEvents.manualCheck({ phase: 'started' });
    bridge.updateEvents.manualCheck({
      phase: 'settled',
      outcome: { kind: 'downloading', version: '1.4.0' },
    });
  });
  expect(step).toHaveTextContent('Downloading version 1.4.0');
  act(() => bridge.updateEvents.downloadProgress({ version: '1.4.0', percent: 63 }));
  expect(within(notice).getByRole('progressbar', { name: 'Download progress' })).toHaveAttribute(
    'aria-valuenow',
    '63',
  );
  expect(within(notice).queryByRole('button')).toBeNull();

  act(() => bridge.updateEvents.downloaded({ version: '1.4.0' }));
  expect(step).toHaveTextContent('Version 1.4.0 is ready');
  expect(within(notice).getByRole('button')).toHaveTextContent('Relaunch');
  expect(within(notice).queryByRole('progressbar')).toBeNull();

  act(() => requestUpdateCheck());
  expect(bridge.requests.relaunchNow).toBe(0);

  act(() => bridge.updateEvents.downloaded({ version: null }));
  expect(step).toBeEmptyDOMElement();
  expect(bridge.requests.checkNow).toBe(0);
  await userEvent.click(within(notice).getByRole('button', { name: 'Update' }));
  expect(bridge.requests.checkNowReports).toEqual(['page']);

  act(() => bridge.updateEvents.downloaded({ version: '1.4.0' }));
  expect(bridge.requests.relaunchNow).toBe(0);
  await userEvent.click(within(notice).getByRole('button', { name: 'Relaunch' }));
  expect(bridge.requests.relaunchNow).toBe(1);
  act(() => {
    bridge.updateEvents.fetchingLatest({ version: '1.4.0' });
    bridge.updateEvents.relaunching({ version: '1.4.0' });
  });
  expect(step).toHaveTextContent('Relaunching to update… This can take a minute or two.');
  expect(within(notice).queryByRole('button')).toBeNull();
  act(() => bridge.updateEvents.relaunchFailed({ version: '1.4.0', message: 'timed out' }));
  expect(step).toHaveTextContent('Version 1.4.0 is ready');
  expect(within(notice).getByRole('button')).toHaveTextContent('Relaunch');

  act(() => {
    bridge.updateEvents.manualCheck({ phase: 'started' });
    bridge.updateEvents.manualCheck({
      phase: 'settled',
      outcome: { kind: 'failed', reason: 'offline' },
    });
  });
  expect(step).toHaveTextContent('Version 1.4.0 is ready');
  act(() => bridge.updateEvents.downloaded({ version: null }));
  expect(step).toHaveTextContent("Couldn't check for updates because this device is offline.");
  expect(within(notice).getByRole('link', { name: 'Download' })).toBeVisible();
  await userEvent.click(within(notice).getByRole('button', { name: 'Check again' }));
  expect(bridge.requests.checkNowReports).toEqual(['page', 'page']);

  act(() => bridge.updateEvents.downloaded({ version: '1.4.0' }));
  expect(step).toHaveTextContent('Version 1.4.0 is ready');
  act(() => bridge.updateEvents.downloaded({ version: null }));
  expect(step).toBeEmptyDOMElement();

  act(() => bridge.updateEvents.downloaded({ version: '1.4.0' }));
  act(() => {
    bridge.updateEvents.manualCheck({ phase: 'started' });
    bridge.updateEvents.manualCheck({
      phase: 'settled',
      outcome: { kind: 'ready', version: '1.4.0' },
    });
  });
  expect(step).toHaveTextContent('Version 1.4.0 is ready');
  act(() => bridge.updateEvents.downloaded({ version: null }));
  expect(step).toBeEmptyDOMElement();

  pausedBrains = [];
  act(() => bridge.updateEvents.downloaded({ version: '1.4.0' }));
  act(() => {
    window.dispatchEvent(new Event('focus'));
  });
  await waitFor(() => expect(screen.queryByText(/Sync paused/)).toBeNull());
  const updates = screen.getByRole('button', { name: 'Check for updates' }).parentElement;
  if (updates === null) throw new Error('The Updates row has no actions.');
  await userEvent.click(within(updates).getByRole('button', { name: 'Relaunch' }));
  expect(bridge.requests.relaunchNow).toBe(2);
});

test('a relaunch shows where it is, whichever window or dialog started it, and offers no second one until it fails', async () => {
  const bridge = startApp();
  const { notice, step } = await openAbout();
  const progress = () => within(notice).queryByRole('progressbar', { name: 'Download progress' });
  act(() => bridge.updateEvents.downloaded({ version: '1.4.0' }));
  expect(within(notice).getByRole('button', { name: 'Relaunch' })).toBeVisible();

  act(() => bridge.updateEvents.fetchingLatest({ version: '1.4.0' }));
  expect(step).toHaveTextContent('Getting the latest version…');
  expect(within(notice).queryByRole('button')).toBeNull();

  act(() => bridge.updateEvents.downloadProgress({ version: '1.5.0', percent: 40 }));
  expect(step).toHaveTextContent('Downloading version 1.5.0');
  expect(progress()).toHaveAttribute('aria-valuenow', '40');

  act(() => {
    bridge.updateEvents.downloaded({ version: '1.4.0' });
    bridge.updateEvents.downloaded({ version: '1.5.0' });
  });
  expect(within(notice).queryByRole('button')).toBeNull();

  act(() => bridge.updateEvents.relaunching({ version: '1.5.0' }));
  expect(step).toHaveTextContent('Relaunching to update… This can take a minute or two.');
  expect(progress()).toBeNull();

  act(() => bridge.updateEvents.relaunchFailed({ version: '1.5.0', message: 'timed out' }));
  expect(step).toHaveTextContent('Version 1.5.0 is ready');
  expect(within(notice).getByRole('button', { name: 'Relaunch' })).toBeVisible();
  expect(bridge.requests.relaunchNow).toBe(0);
});

test('a relaunch that hands the install back to the person offers Relaunch again, also for a newer build', async () => {
  const bridge = startApp();
  const { notice } = await openAbout();
  act(() => bridge.updateEvents.downloaded({ version: '1.4.0' }));
  act(() => bridge.updateEvents.fetchingLatest({ version: '1.4.0' }));
  expect(within(notice).queryByRole('button')).toBeNull();
  act(() => bridge.updateEvents.downloaded({ version: '1.5.0', relaunchEnded: true }));
  expect(within(notice).getByRole('button', { name: 'Relaunch' })).toBeVisible();
});

test('a failed check still explains itself when the update on offer turns out not to be installable', async () => {
  const bridge = startApp();
  const { notice, step } = await openAbout();
  act(() => bridge.updateEvents.downloaded({ version: '1.4.0' }));
  act(() => {
    bridge.updateEvents.manualCheck({ phase: 'started' });
    bridge.updateEvents.manualCheck({
      phase: 'settled',
      outcome: { kind: 'failed', reason: 'offline' },
    });
  });
  await userEvent.click(within(notice).getByRole('button', { name: 'Relaunch' }));
  act(() => {
    bridge.updateEvents.fetchingLatest({ version: '1.4.0' });
    bridge.updateEvents.relaunchFailed({
      version: '1.4.0',
      message: 'the update stopped being available',
      dismissPending: true,
    });
  });
  expect(step).toHaveTextContent("Couldn't check for updates because this device is offline.");
  expect(within(notice).getByRole('link', { name: 'Download' })).toBeVisible();
});

test('About opened partway through a download shows how far it is', async () => {
  const bridge = startApp();
  bridge.updateEvents.manualCheck({ phase: 'started' });
  bridge.updateEvents.manualCheck({
    phase: 'settled',
    outcome: { kind: 'downloading', version: '1.4.0' },
  });
  bridge.updateEvents.downloadProgress({ version: '1.4.0', percent: 63 });
  const { notice, step } = await openAbout();
  expect(step).toHaveTextContent('Downloading version 1.4.0');
  expect(within(notice).getByRole('progressbar', { name: 'Download progress' })).toHaveAttribute(
    'aria-valuenow',
    '63',
  );
  expect(within(notice).queryByRole('button')).toBeNull();
});

test('a download claims no percentage until it reports one of its own, and keeps it when another check joins', async () => {
  const bridge = startApp();
  const { notice } = await openAbout();
  const progress = () => within(notice).getByRole('progressbar', { name: 'Download progress' });
  const download = () =>
    act(() => {
      bridge.updateEvents.manualCheck({ phase: 'started' });
      bridge.updateEvents.manualCheck({
        phase: 'settled',
        outcome: { kind: 'downloading', version: '1.4.0' },
      });
    });
  download();
  expect(progress()).not.toHaveAttribute('aria-valuenow');
  expect(within(notice).queryByText('0%')).toBeNull();
  act(() => bridge.updateEvents.downloadProgress({ version: '1.4.0', percent: 63 }));
  expect(within(notice).getByText('63%')).toBeVisible();

  act(() => {
    bridge.updateEvents.manualCheck({ phase: 'started' });
    bridge.updateEvents.manualCheck({
      phase: 'settled',
      outcome: { kind: 'downloading', version: '1.4.0', percent: 63 },
    });
  });
  expect(progress()).toHaveAttribute('aria-valuenow', '63');

  act(() =>
    bridge.updateEvents.manualCheck({
      phase: 'settled',
      outcome: { kind: 'failed', reason: 'download-failed' },
    }),
  );
  download();
  expect(progress()).not.toHaveAttribute('aria-valuenow');
  expect(within(notice).queryByText('63%')).toBeNull();
});

const toasts = () => shownNoticeCards().map((card) => card.textContent);

function Settings({ about, open }: { about: OkDesktopBridge; open: boolean }) {
  return (
    <QueryClientProvider client={queryClient}>
      <BaseToaster />
      <UpdateNoticeToasts />
      {open ? <AboutUpdatesSection bridge={about} open={() => {}} /> : null}
    </QueryClientProvider>
  );
}

test('a check from Settings goes from asking to Relaunch in its row with no toast, and leaving hands the update to one', async () => {
  const bridge = startApp(() => []);
  const about = window.okDesktop;
  if (about === undefined) throw new Error('The stand-in installed no bridge.');
  const { rerender } = renderWithI18n(<Settings about={about} open />);
  const check = await screen.findByRole('button', { name: 'Check for updates' });
  await userEvent.click(check);
  expect(bridge.requests.checkNowReports).toEqual(['page']);
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  expect(check).toHaveAccessibleName('Checking for updates');

  act(() =>
    bridge.updateEvents.manualCheck({
      phase: 'settled',
      outcome: { kind: 'downloading', version: '1.4.0' },
    }),
  );
  act(() => bridge.updateEvents.downloadProgress({ version: '1.4.0', percent: 63 }));
  expect(screen.getByRole('status')).toHaveTextContent('Downloading version 1.4.0');
  expect(screen.getByRole('progressbar', { name: 'Download progress' })).toHaveAttribute(
    'aria-valuenow',
    '63',
  );
  expect(screen.getByText('63%')).toBeVisible();

  act(() => {
    bridge.updateEvents.manualCheck({
      phase: 'settled',
      outcome: { kind: 'ready', version: '1.4.0' },
    });
    bridge.updateEvents.downloaded({ version: '1.4.0' });
  });
  expect(screen.getByRole('status')).toHaveTextContent('Version 1.4.0 is ready');
  expect(screen.getByRole('button', { name: 'Relaunch' })).toBeVisible();
  await act(async () => {});
  expect(toasts()).toEqual([]);

  rerender(<Settings about={about} open={false} />);
  await vi.waitFor(() => expect(toasts()).toEqual([expect.stringContaining('1.4.0 is ready')]));
});

test('Settings alone says a check failed, and Relaunch hands the focus on when another window starts it', async () => {
  const bridge = startApp(() => []);
  const about = window.okDesktop;
  if (about === undefined) throw new Error('The stand-in installed no bridge.');
  renderWithI18n(<Settings about={about} open />);
  const check = await screen.findByRole('button', { name: 'Check for updates' });
  await userEvent.click(check);
  act(() => {
    bridge.updateEvents.manualCheck({ phase: 'started' });
    bridge.updateEvents.manualCheck({
      phase: 'settled',
      outcome: { kind: 'failed', reason: 'offline' },
    });
  });
  expect(screen.getByRole('status')).toHaveTextContent(
    "Couldn't check for updates because this device is offline.",
  );
  await act(async () => {});
  expect(toasts()).toEqual([]);

  act(() => bridge.updateEvents.downloaded({ version: '1.4.0' }));
  screen.getByRole('button', { name: 'Relaunch' }).focus();
  act(() => bridge.updateEvents.relaunching({ version: '1.4.0' }));
  expect(screen.queryByRole('button', { name: 'Relaunch' })).toBeNull();
  expect(check).toHaveFocus();
  await vi.waitFor(() => expect(toasts()).toEqual([expect.stringContaining('Relaunching')]));
});

test('leaving Settings while its check or download runs brings the rest to a toast', async () => {
  const bridge = startApp(() => []);
  const about = window.okDesktop;
  if (about === undefined) throw new Error('The stand-in installed no bridge.');
  const { rerender } = renderWithI18n(<Settings about={about} open />);
  await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }));
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  rerender(<Settings about={about} open={false} />);
  await vi.waitFor(() => expect(toasts()).toEqual([expect.stringContaining('Checking')]));
  act(() => bridge.updateEvents.manualCheck({ phase: 'settled', outcome: { kind: 'none-newer' } }));
  await vi.waitFor(() =>
    expect(toasts()).toEqual([expect.stringContaining('No newer version was found.')]),
  );

  rerender(<Settings about={about} open />);
  await userEvent.click(await screen.findByRole('button', { name: 'Check for updates' }));
  act(() => {
    bridge.updateEvents.manualCheck({ phase: 'started' });
    bridge.updateEvents.manualCheck({
      phase: 'settled',
      outcome: { kind: 'downloading', version: '1.4.0' },
    });
  });
  await vi.waitFor(() => expect(toasts()).toEqual([]));
  rerender(<Settings about={about} open={false} />);
  await vi.waitFor(() =>
    expect(toasts()).toEqual([expect.stringContaining('Downloading version 1.4.0')]),
  );
});
