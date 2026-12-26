import { QueryClientProvider } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { UpdateNoticeToasts } from '@/components/UpdateNoticeToasts';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import type { OkAboutInfo, OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { requestUpdateCheck, takeUpdateCheckRequest } from '@/lib/update-check-request';
import { installUpdateNoticesBridge, resetUpdateNoticesForTests } from '@/lib/update-notices-store';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { AboutUpdatesSection } from './AboutUpdatesSection';

function startApp(
  pausedBrains: () => readonly string[] = () => ['Product Roadmap'],
  status?: () => NonNullable<OkAboutInfo['updateStatus']>,
) {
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
          ...(status ? { updateStatus: status() } : {}),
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
  expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Restart to update' }));
  expect(bridge.requests.relaunchNow).toBe(2);
});

test('a relaunch shows where it is, whichever window or dialog started it, and offers no second one until it fails or hands the install back', async () => {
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

  act(() => bridge.updateEvents.fetchingLatest({ version: '1.5.0' }));
  expect(within(notice).queryByRole('button')).toBeNull();
  act(() => bridge.updateEvents.downloaded({ version: '1.6.0', relaunchEnded: true }));
  expect(within(notice).getByRole('button', { name: 'Relaunch' })).toBeVisible();
  expect(bridge.requests.relaunchNow).toBe(0);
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

test('About shows the background result on open and follows the download without asking for a check', async () => {
  const lastSuccessfulCheckAt = new Date(Date.now() - 8.5 * 60_000).toISOString();
  let outcome: NonNullable<OkAboutInfo['updateStatus']>['outcome'] = { kind: 'none-newer' };
  const bridge = startApp(
    () => [],
    () => ({ lastSuccessfulCheckAt, outcome }),
  );
  const about = window.okDesktop;
  if (!about) throw new Error('The stand-in installed no bridge.');
  renderWithI18n(<Settings about={about} open />);
  expect(await screen.findByText('You’re up to date')).toBeVisible();
  expect(await screen.findByText('Last checked 8 minutes ago')).toBeVisible();
  const button = screen.getByRole('button', { name: 'Check for updates' });
  button.focus();
  outcome = { kind: 'downloading', version: '1.4.0', percent: 64 };
  act(() => bridge.sendAboutChanged());
  expect(await screen.findByText('Downloading version 1.4.0')).toBeVisible();
  expect(screen.getByText('64%')).toBeVisible();
  act(() => bridge.updateEvents.downloadProgress({ version: '1.4.0', percent: 82 }));
  expect(screen.getByText('82%')).toBeVisible();
  expect(button).toHaveAttribute('aria-disabled', 'true');
  outcome = { kind: 'ready', version: '1.4.0' };
  act(() => bridge.sendAboutChanged());
  const restart = await screen.findByRole('button', { name: 'Restart to update' });
  expect(restart).toHaveFocus();
  expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('v1.4.0 is ready to install');
  expect(bridge.requests.checkNow).toBe(0);
  expect(bridge.requests.relaunchNow).toBe(0);
  act(() => bridge.updateEvents.manualCheck({ phase: 'started' }));
  expect(restart).toHaveAttribute('aria-disabled', 'true');
  act(() => restart.click());
  expect(bridge.requests.relaunchNow).toBe(0);
  act(() => bridge.updateEvents.manualCheck({ phase: 'settled' }));
  await userEvent.click(restart);
  expect(bridge.requests.relaunchNowOptions).toEqual([undefined]);
  outcome = { kind: 'waiting-for-agents', version: '1.4.0' };
  act(() => bridge.sendAboutChanged());
  expect(
    await screen.findByText('OpenKnowledge 1.4.0 installs when your agents finish.'),
  ).toBeVisible();
  expect(screen.queryByRole('link', { name: 'Download' })).toBeNull();
  expect(restart).toHaveAttribute('aria-disabled', 'true');
  expect(restart).toHaveAccessibleName('Restart to update');
  outcome = { kind: 'ready', version: '1.4.0' };
  act(() => bridge.sendAboutChanged());
  await waitFor(() => expect(restart).not.toHaveAttribute('aria-disabled'));
  expect(bridge.requests.relaunchNow).toBe(1);
});

test.each([false, true])(
  'the paused notice follows queued installs and recovery with a retained offer: %s',
  async (retained) => {
    let outcome: NonNullable<OkAboutInfo['updateStatus']>['outcome'] = {
      kind: 'waiting-for-agents',
      version: '1.4.0',
    };
    const bridge = startApp(
      () => ['Product Roadmap'],
      () => ({ lastSuccessfulCheckAt: null, outcome }),
    );
    if (retained) bridge.updateEvents.downloaded({ version: '1.4.0' });
    const { notice, step } = await openAbout();
    expect(step).toHaveTextContent('OpenKnowledge 1.4.0 installs when your agents finish.');
    expect(within(notice).queryByRole('button')).toBeNull();
    outcome = { kind: 'stopping-agents' };
    act(() => bridge.sendAboutChanged());
    expect(await within(notice).findByText('Stopping agents…')).toBeVisible();
    expect(within(notice).queryByRole('button')).toBeNull();
    outcome = { kind: 'ready', version: '1.4.0' };
    act(() =>
      bridge.updateEvents.relaunchFailed({
        version: '1.4.0',
        message: 'could not save the update state',
      }),
    );
    expect(await within(notice).findByRole('button', { name: 'Relaunch' })).toBeEnabled();
    expect(bridge.requests.relaunchNow).toBe(0);
  },
);

test('a replayed notification cannot overrule a snapshot without a staged installer', async () => {
  const bridge = startApp(
    () => [],
    () => ({ lastSuccessfulCheckAt: null, outcome: null }),
  );
  const about = window.okDesktop;
  if (!about) throw new Error('The stand-in installed no bridge.');
  bridge.updateEvents.downloaded({ version: '1.4.0' });
  renderWithI18n(<Settings about={about} open />);
  expect(await screen.findByRole('button', { name: 'Check for updates' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Restart to update' })).toBeNull();
});

test('withdrawal discards a restart offered by the snapshot alone', async () => {
  let outcome: NonNullable<OkAboutInfo['updateStatus']>['outcome'] = {
    kind: 'ready',
    version: '1.4.0',
  };
  const bridge = startApp(
    () => [],
    () => ({ lastSuccessfulCheckAt: null, outcome }),
  );
  const about = window.okDesktop;
  if (!about) throw new Error('The stand-in installed no bridge.');
  renderWithI18n(<Settings about={about} open />);
  const restart = await screen.findByRole('button', { name: 'Restart to update' });
  restart.focus();
  outcome = null;
  act(() =>
    bridge.updateEvents.relaunchFailed({
      version: '1.4.0',
      dismissPending: true,
    }),
  );
  const section = within(screen.getByRole('region', { name: 'About & updates' }));
  expect(await section.findByRole('button', { name: 'Check for updates' })).toHaveFocus();
  expect(screen.queryByRole('button', { name: 'Restart to update' })).toBeNull();
});

test('a check from Settings goes from asking to Restart in its row with no toast, and leaving hands the update to one', async () => {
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
  expect(screen.getByRole('status')).toHaveTextContent('v1.4.0 is ready to install');
  expect(screen.getByRole('button', { name: 'Restart to update' })).toHaveFocus();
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
  screen.getByRole('button', { name: 'Restart to update' }).focus();
  act(() => bridge.updateEvents.relaunching({ version: '1.4.0' }));
  expect(screen.queryByRole('button', { name: 'Restart to update' })).toBeNull();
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
